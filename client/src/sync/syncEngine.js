import { computeJobProjection } from '../db/projectionReplay.js';
import { bootstrapSnapshotsIntoDb } from '../services/localEditService.js';
import { processPendingAttachments } from './attachmentSyncManager.js';
import {
  AuthRequiredError,
  PermanentSyncError,
  RetryableSyncError,
} from './httpSyncTransport.js';
import { toWireEnvelope } from './operationFactory.js';
import {
  ACTIVE_UNACKNOWLEDGED_STATES,
  QUEUE_STATES,
  createQueueRepository,
} from './queueRepo.js';
import { computeBackoffDelayMs } from './queueRunner.js';
import { acquireAndRunWithTabLock, createTabId } from './tabLock.js';

/**
 * Applies a pull page (UPSERT snapshots, TOMBSTONE/ACCESS_REVOKED removals,
 * and nextCursor) inside a single Dexie rw transaction while preserving and
 * replaying all active unacknowledged operations on top of canonicalJobs.
 */
export async function applyPullPageAtomically(db, page) {
  const now = new Date().toISOString();

  await db.transaction(
    'rw',
    db.canonicalJobs,
    db.jobProjections,
    db.operations,
    db.metadata,
    async () => {
      const activeOps = await db.operations
        .orderBy('localSeq')
        .filter((op) => ACTIVE_UNACKNOWLEDGED_STATES.has(op.syncStatus))
        .toArray();

      const activeByJob = new Map();
      for (const op of activeOps) {
        if (!activeByJob.has(op.jobId)) {
          activeByJob.set(op.jobId, []);
        }
        activeByJob.get(op.jobId).push(op);
      }

      const touchedJobIds = new Set();

      // Propagate supervisor conflict resolutions returned in this pull response
      const resolvedMap = new Map(
        (page.resolvedOperations || []).map((item) => [item.operationId, item])
      );
      if (resolvedMap.size > 0) {
        const newlyResolvedIds = new Set();
        for (const op of activeOps) {
          const resInfo = resolvedMap.get(op.operationId);
          if (resInfo && op.syncStatus === QUEUE_STATES.CONFLICT) {
            await db.operations.update(op.operationId, {
              syncStatus: QUEUE_STATES.ACKNOWLEDGED,
              acknowledgedAt: resInfo.resolvedAt || now,
              resolutionAction: resInfo.resolutionAction || null,
              lastError: null,
              conflictDetails: null,
            });
            newlyResolvedIds.add(op.operationId);
            touchedJobIds.add(op.jobId);

            const jobList = activeByJob.get(op.jobId);
            if (jobList) {
              activeByJob.set(
                op.jobId,
                jobList.filter((item) => item.operationId !== op.operationId)
              );
            }
          }
        }

        // Explicitly keep dependent BLOCKED operations in BLOCKED for worker review
        if (newlyResolvedIds.size > 0) {
          for (const op of activeOps) {
            if (
              op.syncStatus === QUEUE_STATES.BLOCKED &&
              (newlyResolvedIds.has(op.predecessorOperationId) ||
                newlyResolvedIds.has(op.blockedByOperationId))
            ) {
              const parentRes =
                resolvedMap.get(op.predecessorOperationId) ||
                resolvedMap.get(op.blockedByOperationId);
              const reviewMessage = `Parent conflict resolved via ${parentRes?.resolutionAction || 'SUPERVISOR'}; review against latest server state and Retry or Discard.`;
              await db.operations.update(op.operationId, {
                lastError: reviewMessage,
              });
              touchedJobIds.add(op.jobId);

              const jobList = activeByJob.get(op.jobId);
              if (jobList) {
                activeByJob.set(
                  op.jobId,
                  jobList.map((item) =>
                    item.operationId === op.operationId
                      ? { ...item, lastError: reviewMessage }
                      : item
                  )
                );
              }
            }
          }
        }
      }

      // Apply UPSERT snapshots
      const snapshots = page.snapshots || {};
      for (const [jobId, snapshot] of Object.entries(snapshots)) {
        const canonical = { ...snapshot, serverTombstone: false, accessRevoked: false };
        await db.canonicalJobs.put(canonical);
        touchedJobIds.add(jobId);
      }

      // Apply TOMBSTONE and ACCESS_REVOKED removals without erasing pending local work
      for (const change of page.changes || []) {
        if (
          change.changeType === 'ACCESS_REVOKED' ||
          (change.changeType === 'TOMBSTONE' && change.entityType === 'job')
        ) {
          const jobId = change.jobId || change.entityId;
          const jobOps = activeByJob.get(jobId) || [];
          if (jobOps.length === 0) {
            await db.canonicalJobs.delete(jobId);
            await db.jobProjections.delete(jobId);
            touchedJobIds.delete(jobId);
          } else {
            const existing = await db.canonicalJobs.get(jobId);
            if (existing) {
              await db.canonicalJobs.put({
                ...existing,
                serverTombstone: change.changeType === 'TOMBSTONE' ? true : existing.serverTombstone,
                accessRevoked: change.changeType === 'ACCESS_REVOKED' ? true : existing.accessRevoked,
              });
              touchedJobIds.add(jobId);
            }
          }
        }
      }

      for (const jobId of touchedJobIds) {
        const canonical = await db.canonicalJobs.get(jobId);
        if (canonical) {
          const jobOps = activeByJob.get(jobId) || [];
          await db.jobProjections.put(computeJobProjection(canonical, jobOps));
        }
      }

      if (typeof page.nextCursor === 'number') {
        await db.metadata.put({ key: 'syncCursor', value: page.nextCursor });
      }
      await db.metadata.put({ key: 'lastSyncAt', value: now });
    }
  );
}

export function createSyncEngine({
  db,
  userId,
  transport,
  tabId = createTabId(),
  lockMode = 'auto',
  leaseTtlMs = 15000,
  batchSize = 25,
  pullLimit = 50,
  maxPullPages = 20,
  maxPushBatches = 10,
  nowFn = Date.now,
  backoffOptions = {},
  onAuthRequired = null,
  onSyncComplete = null,
}) {
  const queueRepo = createQueueRepository(db);
  let authPaused = false;

  async function pullUntilCaughtUp() {
    let cursorRow = await db.metadata.get('syncCursor');
    let cursor = typeof cursorRow?.value === 'number' ? cursorRow.value : 0;
    let totalChanges = 0;
    let rebootstrapped = false;

    for (let pageIdx = 0; pageIdx < maxPullPages; pageIdx += 1) {
      const page = await transport.pullChanges(cursor, pullLimit);
      if (!page || typeof page.nextCursor !== 'number') {
        throw new RetryableSyncError('Malformed pull response from server.');
      }

      if (page.requiresRebootstrap) {
        const boot = await transport.bootstrap();
        await bootstrapSnapshotsIntoDb(db, boot.jobs || [], boot.syncCursor ?? 0);
        rebootstrapped = true;
        break;
      }

      await applyPullPageAtomically(db, page);
      totalChanges += (page.changes || []).length;
      cursor = page.nextCursor;

      if (!page.hasMore) {
        break;
      }
    }

    return { cursor, totalChanges, rebootstrapped };
  }

  async function resetInFlightToPending(inFlightOps) {
    await db.transaction('rw', db.operations, async () => {
      for (const op of inFlightOps) {
        const current = await db.operations.get(op.operationId);
        if (current && current.syncStatus === QUEUE_STATES.IN_FLIGHT) {
          await db.operations.update(op.operationId, { syncStatus: QUEUE_STATES.PENDING });
        }
      }
    });
  }

  async function pushUntilBounded() {
    const outcomes = [];

    for (let round = 0; round < maxPushBatches; round += 1) {
      const ready = await queueRepo.getDispatchableHeadOperations(nowFn());
      if (ready.length === 0) break;

      const batch = ready.slice(0, batchSize);
      const inFlightOps = await queueRepo.markInFlight(
        batch.map((o) => o.operationId),
        new Date(nowFn()).toISOString()
      );
      const wireBatch = inFlightOps.map(toWireEnvelope);

      let response;
      try {
        response = await transport.pushBatch(wireBatch);
      } catch (err) {
        if (err instanceof AuthRequiredError) {
          await resetInFlightToPending(inFlightOps);
          throw err;
        }
        if (err instanceof PermanentSyncError) {
          for (const op of inFlightOps) {
            await queueRepo.markFailed(op.operationId, { errorMessage: err.message });
            outcomes.push({ operationId: op.operationId, outcome: 'REJECTED_PERMANENT' });
          }
          continue;
        }
        // Retryable network / 429 / 5xx error
        const errNow = nowFn();
        for (const op of inFlightOps) {
          const computed = computeBackoffDelayMs(op.attemptCount, backoffOptions);
          const delayMs =
            err instanceof RetryableSyncError && err.retryAfterMs !== null
              ? Math.max(err.retryAfterMs, computed)
              : computed;
          await queueRepo.markRetryWait(op.operationId, {
            errorMessage: err?.message || 'Network or server error',
            nextAttemptAt: new Date(errNow + delayMs).toISOString(),
          });
          outcomes.push({ operationId: op.operationId, outcome: 'RETRY_WAIT' });
        }
        break;
      }

      if (!response || !Array.isArray(response.results)) {
        const errNow = nowFn();
        for (const op of inFlightOps) {
          const delayMs = computeBackoffDelayMs(op.attemptCount, backoffOptions);
          await queueRepo.markRetryWait(op.operationId, {
            errorMessage: 'Malformed push response from server.',
            nextAttemptAt: new Date(errNow + delayMs).toISOString(),
          });
          outcomes.push({ operationId: op.operationId, outcome: 'RETRY_WAIT' });
        }
        break;
      }

      const resultMap = new Map(response.results.map((r) => [r?.operationId, r]));
      let batchProgressed = false;

      for (const op of inFlightOps) {
        const res = resultMap.get(op.operationId);
        if (!res) {
          // Missing acknowledgement -> keep retrying with same operationId
          const delayMs = computeBackoffDelayMs(op.attemptCount, backoffOptions);
          await queueRepo.markRetryWait(op.operationId, {
            errorMessage: 'Missing acknowledgement in batch response.',
            nextAttemptAt: new Date(nowFn() + delayMs).toISOString(),
          });
          outcomes.push({ operationId: op.operationId, outcome: 'RETRY_WAIT' });
          continue;
        }

        if (res.outcome === 'APPLIED' && typeof res.resultVersion === 'number') {
          await queueRepo.markAcknowledged(op.operationId, {
            resultVersion: res.resultVersion,
            acknowledgedAt: res.processedAt || new Date(nowFn()).toISOString(),
          });
          batchProgressed = true;
          outcomes.push({
            operationId: op.operationId,
            outcome: 'APPLIED',
            duplicate: Boolean(res.duplicate),
            resultVersion: res.resultVersion,
          });
        } else if (res.outcome === 'CONFLICT') {
          await queueRepo.markConflict(op.operationId, {
            errorMessage: res.reason || 'Server detected a conflict.',
            conflictDetails: {
              conflictId: res.conflictId ?? null,
              conflictType: res.conflictType ?? 'STALE_BASE_VERSION',
              serverVersion: res.serverVersion ?? null,
              serverData: res.serverData ?? null,
            },
          });
          outcomes.push({ operationId: op.operationId, outcome: 'CONFLICT' });
        } else if (res.outcome === 'REJECTED_PERMANENT') {
          await queueRepo.markFailed(op.operationId, {
            errorMessage: res.message || res.code || 'Rejected permanently by server.',
          });
          outcomes.push({ operationId: op.operationId, outcome: 'REJECTED_PERMANENT' });
        } else {
          // Malformed or unknown per-op outcome -> safe retry
          const delayMs = computeBackoffDelayMs(op.attemptCount, backoffOptions);
          await queueRepo.markRetryWait(op.operationId, {
            errorMessage: 'Unrecognized operation outcome in server response.',
            nextAttemptAt: new Date(nowFn() + delayMs).toISOString(),
          });
          outcomes.push({ operationId: op.operationId, outcome: 'RETRY_WAIT' });
        }
      }

      if (!batchProgressed && ready.length <= batchSize) {
        break;
      }
    }

    return outcomes;
  }

  return {
    tabId,
    queueRepo,

    isAuthPaused() {
      return authPaused;
    },

    resumeAfterAuth() {
      authPaused = false;
    },

    async syncNow(reason = 'manual') {
      if (authPaused) {
        return { status: 'AUTH_PAUSED', reason };
      }

      const lockOutcome = await acquireAndRunWithTabLock(
        { db, userId, tabId, leaseTtlMs, mode: lockMode, nowFn },
        async ({ mechanism }) => {
          try {
            const recoveredIds = await queueRepo.recoverInterruptedInFlight();
            const initialPull = await pullUntilCaughtUp();
            const pushOutcomes = await pushUntilBounded();

            let attachmentOutcomes = [];
            if (typeof transport.initiateAttachment === 'function') {
              attachmentOutcomes = await processPendingAttachments({
                db,
                transport,
                nowFn,
                backoffOptions,
              });
            }

            let finalPull = null;
            if (
              pushOutcomes.some((o) => o.outcome === 'APPLIED' || o.outcome === 'CONFLICT') ||
              attachmentOutcomes.some((a) => a.status === 'UPLOADED')
            ) {
              finalPull = await pullUntilCaughtUp();
            }

            const summary = {
              status: 'SYNC_COMPLETE',
              reason,
              mechanism,
              recoveredIds,
              initialPull,
              pushOutcomes,
              attachmentOutcomes,
              finalPull,
            };
            if (onSyncComplete) {
              onSyncComplete(summary);
            }
            return summary;
          } catch (err) {
            if (err instanceof AuthRequiredError) {
              authPaused = true;
              if (onAuthRequired) onAuthRequired(err);
              return { status: 'AUTH_PAUSED', reason, error: err.message };
            }
            if (err instanceof RetryableSyncError) {
              return { status: 'RETRYABLE_ERROR', reason, error: err.message };
            }
            throw err;
          }
        }
      );

      if (!lockOutcome.acquired) {
        return { status: 'LOCK_BUSY', reason, mechanism: lockOutcome.mechanism };
      }

      return lockOutcome.result;
    },
  };
}
