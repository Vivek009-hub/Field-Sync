import { toWireEnvelope } from './operationFactory.js';
import { createQueueRepository } from './queueRepo.js';
import { acquireAndRunWithTabLock, createTabId } from './tabLock.js';

export function computeBackoffDelayMs(
  attemptCount,
  { baseDelayMs = 1000, maxDelayMs = 60000, jitterFn = Math.random } = {}
) {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attemptCount - 1));
  const jitter = Math.floor(exp * 0.25 * jitterFn());
  return Math.min(maxDelayMs, exp + jitter);
}

/**
 * Test/simulation transport interface for Phase 4 queue verification (not real HTTP sync).
 */
export function createFakeTransport(handler) {
  return {
    async sendBatch(wireEnvelopes, context) {
      return handler(wireEnvelopes, context);
    },
  };
}

export function createQueueRunner({
  db,
  userId,
  tabId = createTabId(),
  transport = null,
  lockMode = 'auto',
  leaseTtlMs = 15000,
  nowFn = Date.now,
  backoffOptions = {},
}) {
  const queueRepo = createQueueRepository(db);

  return {
    tabId,
    queueRepo,

    async trigger(reason = 'manual') {
      if (!transport) {
        return {
          status: 'SYNC_DEFERRED_PHASE_5',
          reason,
          message: 'Local queue active; network sync transport is deferred to Phase 5.',
        };
      }

      const lockOutcome = await acquireAndRunWithTabLock(
        { db, userId, tabId, leaseTtlMs, mode: lockMode, nowFn },
        async ({ mechanism, fencingToken }) => {
          const recoveredIds = await queueRepo.recoverInterruptedInFlight();
          const readyBatch = await queueRepo.getDispatchableHeadOperations(nowFn());

          if (readyBatch.length === 0) {
            return {
              status: 'IDLE',
              reason,
              mechanism,
              fencingToken,
              recoveredIds,
              outcomes: [],
            };
          }

          const nowMs = nowFn();
          const inFlightOps = await queueRepo.markInFlight(
            readyBatch.map((o) => o.operationId),
            new Date(nowMs).toISOString()
          );
          const wireBatch = inFlightOps.map(toWireEnvelope);

          let response;
          try {
            response = await transport.sendBatch(wireBatch, { reason, fencingToken, tabId });
          } catch (err) {
            const errTimeMs = nowFn();
            for (const op of inFlightOps) {
              const delayMs = computeBackoffDelayMs(op.attemptCount, backoffOptions);
              await queueRepo.markRetryWait(op.operationId, {
                errorMessage: err?.message || 'Transport failure',
                nextAttemptAt: new Date(errTimeMs + delayMs).toISOString(),
              });
            }
            return {
              status: 'TRANSPORT_ERROR',
              reason,
              mechanism,
              fencingToken,
              recoveredIds,
              error: err?.message || 'Transport failure',
              outcomes: [],
            };
          }

          const resultMap = new Map(
            (response?.results || []).map((r) => [r.operationId, r])
          );
          const outcomes = [];

          for (const op of inFlightOps) {
            const res = resultMap.get(op.operationId);
            if (!res) {
              const delayMs = computeBackoffDelayMs(op.attemptCount, backoffOptions);
              await queueRepo.markRetryWait(op.operationId, {
                errorMessage: 'Missing server result for operation in batch response.',
                nextAttemptAt: new Date(nowFn() + delayMs).toISOString(),
              });
              outcomes.push({ operationId: op.operationId, outcome: 'RETRY_WAIT' });
              continue;
            }

            if (res.outcome === 'ACKNOWLEDGED') {
              await queueRepo.markAcknowledged(op.operationId, {
                resultVersion: res.resultVersion,
                acknowledgedAt: res.processedAt || new Date(nowFn()).toISOString(),
              });
              outcomes.push({ operationId: op.operationId, outcome: 'ACKNOWLEDGED', resultVersion: res.resultVersion });
            } else if (res.outcome === 'RETRYABLE_ERROR') {
              const delayMs = computeBackoffDelayMs(op.attemptCount, backoffOptions);
              await queueRepo.markRetryWait(op.operationId, {
                errorMessage: res.message || 'Temporary error',
                nextAttemptAt: new Date(nowFn() + delayMs).toISOString(),
              });
              outcomes.push({ operationId: op.operationId, outcome: 'RETRY_WAIT' });
            } else if (res.outcome === 'CONFLICT') {
              await queueRepo.markConflict(op.operationId, {
                errorMessage: res.message || 'Conflict detected',
                conflictDetails: res.conflictDetails || null,
              });
              outcomes.push({ operationId: op.operationId, outcome: 'CONFLICT' });
            } else {
              await queueRepo.markFailed(op.operationId, {
                errorMessage: res.message || 'Permanent validation/authorization failure',
              });
              outcomes.push({ operationId: op.operationId, outcome: 'FAILED' });
            }
          }

          return {
            status: 'PROCESSED',
            reason,
            mechanism,
            fencingToken,
            recoveredIds,
            outcomes,
          };
        }
      );

      if (!lockOutcome.acquired) {
        return {
          status: 'LOCK_BUSY',
          reason,
          mechanism: lockOutcome.mechanism,
        };
      }

      return lockOutcome.result;
    },
  };
}
