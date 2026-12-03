import { RetryableSyncError } from '../../src/sync/httpSyncTransport.js';

/**
 * Deterministic Mulberry32 PRNG for reproducible reliability & chaos simulations.
 */
export function createSeededRng(seed = 20261203) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computePercentiles(samples = []) {
  if (!samples.length) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pick = (pct) => sorted[Math.min(sorted.length - 1, Math.floor(pct * (sorted.length - 1)))];
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: Number(pick(0.5).toFixed(2)),
    p95Ms: Number(pick(0.95).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    meanMs: Number((sum / sorted.length).toFixed(2)),
  };
}

/**
 * Wraps a mock or real sync transport with seeded deterministic failures
 * (503, 429 Retry-After, timeout, post-commit response drop, and attachment upload aborts).
 */
export function createFaultInjectingTransport(
  baseTransport,
  {
    seed = 20261203,
    pushPreFailRate = 0.25,
    pushDropAfterCommitRate = 0.2,
    pullFailRate = 0.15,
    attachmentAbortRate = 0.3,
  } = {}
) {
  const rng = createSeededRng(seed);
  const stats = {
    push503Count: 0,
    push429Count: 0,
    pushTimeoutCount: 0,
    pushDropAfterCommitCount: 0,
    pullFailCount: 0,
    attachmentAbortCount: 0,
    successfulPushBatches: 0,
    successfulPulls: 0,
  };

  async function maybeInjectTransient(kind) {
    const roll = rng();
    if (kind === 'pull') {
      if (roll < pullFailRate) {
        stats.pullFailCount += 1;
        throw new RetryableSyncError('Injected 503 during pullChanges', { status: 503 });
      }
      return;
    }

    if (roll < pushPreFailRate) {
      const subtype = rng();
      if (subtype < 0.4) {
        stats.push503Count += 1;
        throw new RetryableSyncError('Injected 503 Service Unavailable', { status: 503 });
      }
      if (subtype < 0.75) {
        stats.push429Count += 1;
        throw new RetryableSyncError('Injected 429 Rate Limit', { status: 429, retryAfterMs: 100 });
      }
      stats.pushTimeoutCount += 1;
      throw new RetryableSyncError('Injected 408 Request Timeout', { status: 408 });
    }
  }

  return {
    stats,

    async bootstrap() {
      return baseTransport.bootstrap();
    },

    async pullChanges(cursor, limit) {
      await maybeInjectTransient('pull');
      const res = await baseTransport.pullChanges(cursor, limit);
      stats.successfulPulls += 1;
      return res;
    },

    async pushBatch(operations, clientSyncId) {
      await maybeInjectTransient('push');
      const res = await baseTransport.pushBatch(operations, clientSyncId);
      if (rng() < pushDropAfterCommitRate) {
        stats.pushDropAfterCommitCount += 1;
        throw new RetryableSyncError('Injected HTTP connection drop AFTER server commit', {
          status: 0,
        });
      }
      stats.successfulPushBatches += 1;
      return res;
    },

    async getAttachmentStatus(attachmentId) {
      return baseTransport.getAttachmentStatus(attachmentId);
    },

    async initiateAttachment(payload) {
      return baseTransport.initiateAttachment(payload);
    },

    async uploadAttachmentBinary(attachmentId, blob, opts) {
      if (rng() < attachmentAbortRate) {
        stats.attachmentAbortCount += 1;
        throw new RetryableSyncError('Injected network drop mid-attachment upload', { status: 0 });
      }
      return baseTransport.uploadAttachmentBinary(attachmentId, blob, opts);
    },

    async finalizeAttachment(attachmentId, payload) {
      if (rng() < pushDropAfterCommitRate) {
        await baseTransport.finalizeAttachment(attachmentId, payload);
        stats.pushDropAfterCommitCount += 1;
        throw new RetryableSyncError('Injected response drop AFTER attachment finalize commit', {
          status: 0,
        });
      }
      return baseTransport.finalizeAttachment(attachmentId, payload);
    },
  };
}
