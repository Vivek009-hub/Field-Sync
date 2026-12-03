import { applyOperationToSnapshot, computeJobProjection } from '../db/projectionReplay.js';

export const QUEUE_STATES = Object.freeze({
  PENDING: 'PENDING',
  IN_FLIGHT: 'IN_FLIGHT',
  RETRY_WAIT: 'RETRY_WAIT',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
  CONFLICT: 'CONFLICT',
  FAILED: 'FAILED',
  BLOCKED: 'BLOCKED',
});

export const ACTIVE_UNACKNOWLEDGED_STATES = new Set([
  QUEUE_STATES.PENDING,
  QUEUE_STATES.IN_FLIGHT,
  QUEUE_STATES.RETRY_WAIT,
  QUEUE_STATES.CONFLICT,
  QUEUE_STATES.FAILED,
  QUEUE_STATES.BLOCKED,
]);

const ALLOWED_TRANSITIONS = {
  [QUEUE_STATES.PENDING]: new Set([QUEUE_STATES.IN_FLIGHT, QUEUE_STATES.BLOCKED]),
  [QUEUE_STATES.IN_FLIGHT]: new Set([
    QUEUE_STATES.PENDING, // crash/restart recovery
    QUEUE_STATES.RETRY_WAIT,
    QUEUE_STATES.ACKNOWLEDGED,
    QUEUE_STATES.CONFLICT,
    QUEUE_STATES.FAILED,
  ]),
  [QUEUE_STATES.RETRY_WAIT]: new Set([QUEUE_STATES.IN_FLIGHT, QUEUE_STATES.PENDING, QUEUE_STATES.BLOCKED]),
  [QUEUE_STATES.CONFLICT]: new Set([QUEUE_STATES.PENDING, QUEUE_STATES.ACKNOWLEDGED]),
  [QUEUE_STATES.FAILED]: new Set([QUEUE_STATES.PENDING]),
  [QUEUE_STATES.BLOCKED]: new Set([QUEUE_STATES.PENDING]),
  [QUEUE_STATES.ACKNOWLEDGED]: new Set([]),
};

export class ImmutableOperationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ImmutableOperationError';
  }
}

export class InvalidQueueTransitionError extends Error {
  constructor(fromState, toState) {
    super(`Invalid queue operation transition: ${fromState} -> ${toState}`);
    this.name = 'InvalidQueueTransitionError';
  }
}

function assertTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState];
  if (!allowed || !allowed.has(toState)) {
    throw new InvalidQueueTransitionError(fromState, toState);
  }
}

function getEntityKey(op) {
  return `${op.entityType}:${op.entityId}`;
}

async function recomputeProjectionForJobTx(db, jobId) {
  const canonical = await db.canonicalJobs.get(jobId);
  if (!canonical) return null;

  const activeOps = await db.operations
    .where('jobId')
    .equals(jobId)
    .and((op) => ACTIVE_UNACKNOWLEDGED_STATES.has(op.syncStatus))
    .sortBy('localSeq');

  const projection = computeJobProjection(canonical, activeOps);
  await db.jobProjections.put(projection);
  return projection;
}

async function cascadeBlockDependentsTx(db, rootOpId, blockerRootId) {
  const directChildren = await db.operations
    .where('predecessorOperationId')
    .equals(rootOpId)
    .toArray();

  for (const child of directChildren) {
    if (
      child.syncStatus === QUEUE_STATES.PENDING ||
      child.syncStatus === QUEUE_STATES.RETRY_WAIT
    ) {
      assertTransition(child.syncStatus, QUEUE_STATES.BLOCKED);
      await db.operations.update(child.operationId, {
        syncStatus: QUEUE_STATES.BLOCKED,
        blockedByOperationId: blockerRootId,
        lastError: `Blocked by predecessor operation ${blockerRootId}.`,
      });
    }
    await cascadeBlockDependentsTx(db, child.operationId, blockerRootId);
  }
}

async function cascadeUnblockDependentsTx(db, rootOpId) {
  const directChildren = await db.operations
    .where('predecessorOperationId')
    .equals(rootOpId)
    .toArray();

  for (const child of directChildren) {
    if (child.syncStatus === QUEUE_STATES.BLOCKED) {
      assertTransition(child.syncStatus, QUEUE_STATES.PENDING);
      await db.operations.update(child.operationId, {
        syncStatus: QUEUE_STATES.PENDING,
        blockedByOperationId: null,
        lastError: null,
      });
    }
    await cascadeUnblockDependentsTx(db, child.operationId);
  }
}

export function createQueueRepository(db) {
  return {
    async listAll() {
      return db.operations.orderBy('localSeq').toArray();
    },

    async listActiveForJob(jobId) {
      return db.operations
        .where('jobId')
        .equals(jobId)
        .and((op) => ACTIVE_UNACKNOWLEDGED_STATES.has(op.syncStatus))
        .sortBy('localSeq');
    },

    async getById(operationId) {
      return db.operations.get(operationId);
    },

    /**
     * Guards immutability once an operation has been sent at least once.
     */
    async updateImmutableFields(operationId, patch) {
      return db.transaction('rw', db.operations, async () => {
        const op = await db.operations.get(operationId);
        if (!op) {
          throw new Error(`Operation ${operationId} not found.`);
        }
        const protectedFields = ['operationId', 'operationType', 'entityType', 'entityId', 'payload', 'baseVersion'];
        if (op.payloadLocked && protectedFields.some((f) => patch[f] !== undefined)) {
          throw new ImmutableOperationError(
            `Operation ${operationId} payload/envelope is locked after first transmission and cannot be mutated.`
          );
        }
        await db.operations.update(operationId, patch);
        return db.operations.get(operationId);
      });
    },

    /**
     * Startup / lock-holder recovery: resets interrupted IN_FLIGHT operations
     * back to PENDING while preserving operationId, payload, baseVersion, and attemptCount.
     */
    async recoverInterruptedInFlight() {
      return db.transaction('rw', db.operations, db.canonicalJobs, db.jobProjections, async () => {
        const inFlight = await db.operations
          .where('syncStatus')
          .equals(QUEUE_STATES.IN_FLIGHT)
          .sortBy('localSeq');

        const touchedJobs = new Set();
        for (const op of inFlight) {
          assertTransition(op.syncStatus, QUEUE_STATES.PENDING);
          await db.operations.update(op.operationId, {
            syncStatus: QUEUE_STATES.PENDING,
          });
          touchedJobs.add(op.jobId);
        }

        for (const jobId of touchedJobs) {
          await recomputeProjectionForJobTx(db, jobId);
        }

        return inFlight.map((o) => o.operationId);
      });
    },

    /**
     * Selects head-of-line ready operations preserving strict FIFO per entity.
     * Independent entities proceed concurrently; operations chained behind
     * unacknowledged predecessors wait until predecessor ack materializes baseVersion.
     */
    async getDispatchableHeadOperations(nowMs = Date.now()) {
      const allOps = await db.operations.orderBy('localSeq').toArray();
      const byId = new Map(allOps.map((o) => [o.operationId, o]));
      const seenEntityHead = new Set();
      const ready = [];

      for (const op of allOps) {
        if (op.syncStatus === QUEUE_STATES.ACKNOWLEDGED) {
          continue;
        }

        const entityKey = getEntityKey(op);
        if (seenEntityHead.has(entityKey)) {
          // Strict FIFO per entity: later operations wait behind earlier non-ack ops
          continue;
        }
        seenEntityHead.add(entityKey);

        const isDueStatus =
          op.syncStatus === QUEUE_STATES.PENDING ||
          (op.syncStatus === QUEUE_STATES.RETRY_WAIT &&
            (!op.nextAttemptAt || Date.parse(op.nextAttemptAt) <= nowMs));

        if (!isDueStatus) {
          continue;
        }

        if (op.predecessorOperationId) {
          const pred = byId.get(op.predecessorOperationId);
          if (!pred || pred.syncStatus !== QUEUE_STATES.ACKNOWLEDGED) {
            continue;
          }
        }

        if (op.baseVersion === null || op.baseVersion === undefined) {
          continue;
        }

        ready.push(op);
      }

      return ready;
    },

    async markInFlight(operationIds, nowIso = new Date().toISOString()) {
      return db.transaction('rw', db.operations, db.canonicalJobs, db.jobProjections, async () => {
        const updatedOps = [];
        const touchedJobs = new Set();

        for (const operationId of operationIds) {
          const op = await db.operations.get(operationId);
          if (!op) continue;
          assertTransition(op.syncStatus, QUEUE_STATES.IN_FLIGHT);

          await db.operations.update(operationId, {
            syncStatus: QUEUE_STATES.IN_FLIGHT,
            attemptCount: (op.attemptCount ?? 0) + 1,
            lastAttemptAt: nowIso,
            nextAttemptAt: null,
            payloadLocked: true,
            firstSentAt: op.firstSentAt || nowIso,
          });
          updatedOps.push(await db.operations.get(operationId));
          touchedJobs.add(op.jobId);
        }

        for (const jobId of touchedJobs) {
          await recomputeProjectionForJobTx(db, jobId);
        }

        return updatedOps;
      });
    },

    /**
     * Marks operation ACKNOWLEDGED, updates canonical snapshot, materializes
     * the direct un-sent successor's baseVersion using the acknowledged resultVersion,
     * and recomputes the job projection.
     */
    async markAcknowledged(operationId, { resultVersion, acknowledgedAt = new Date().toISOString() }) {
      return db.transaction('rw', db.operations, db.canonicalJobs, db.jobProjections, async () => {
        const op = await db.operations.get(operationId);
        if (!op) throw new Error(`Operation ${operationId} not found.`);
        assertTransition(op.syncStatus, QUEUE_STATES.ACKNOWLEDGED);

        await db.operations.update(operationId, {
          syncStatus: QUEUE_STATES.ACKNOWLEDGED,
          acknowledgedVersion: resultVersion,
          acknowledgedAt,
          lastError: null,
          conflictDetails: null,
        });

        // Update canonical snapshot with the acknowledged server state & version
        const canonical = await db.canonicalJobs.get(op.jobId);
        if (canonical) {
          const nextCanonical = applyOperationToSnapshot(canonical, op, resultVersion);
          await db.canonicalJobs.put(nextCanonical);
        }

        // Materialize successor baseVersion ONLY if it has never been transmitted yet
        const dependents = await db.operations
          .where('predecessorOperationId')
          .equals(operationId)
          .toArray();

        for (const child of dependents) {
          if (!child.payloadLocked && (child.baseVersion === null || child.baseVersion === undefined)) {
            await db.operations.update(child.operationId, {
              baseVersion: resultVersion,
              ...(child.syncStatus === QUEUE_STATES.BLOCKED
                ? { syncStatus: QUEUE_STATES.PENDING, blockedByOperationId: null, lastError: null }
                : {}),
            });
          }
        }

        await recomputeProjectionForJobTx(db, op.jobId);
        return db.operations.get(operationId);
      });
    },

    async markRetryWait(operationId, { errorMessage, nextAttemptAt }) {
      return db.transaction('rw', db.operations, db.canonicalJobs, db.jobProjections, async () => {
        const op = await db.operations.get(operationId);
        if (!op) throw new Error(`Operation ${operationId} not found.`);
        assertTransition(op.syncStatus, QUEUE_STATES.RETRY_WAIT);

        await db.operations.update(operationId, {
          syncStatus: QUEUE_STATES.RETRY_WAIT,
          lastError: errorMessage,
          nextAttemptAt,
        });

        await recomputeProjectionForJobTx(db, op.jobId);
        return db.operations.get(operationId);
      });
    },

    async markConflict(operationId, { errorMessage, conflictDetails = null }) {
      return db.transaction('rw', db.operations, db.canonicalJobs, db.jobProjections, async () => {
        const op = await db.operations.get(operationId);
        if (!op) throw new Error(`Operation ${operationId} not found.`);
        assertTransition(op.syncStatus, QUEUE_STATES.CONFLICT);

        await db.operations.update(operationId, {
          syncStatus: QUEUE_STATES.CONFLICT,
          lastError: errorMessage,
          conflictDetails,
        });

        await cascadeBlockDependentsTx(db, operationId, operationId);
        await recomputeProjectionForJobTx(db, op.jobId);
        return db.operations.get(operationId);
      });
    },

    async markFailed(operationId, { errorMessage }) {
      return db.transaction('rw', db.operations, db.canonicalJobs, db.jobProjections, async () => {
        const op = await db.operations.get(operationId);
        if (!op) throw new Error(`Operation ${operationId} not found.`);
        assertTransition(op.syncStatus, QUEUE_STATES.FAILED);

        await db.operations.update(operationId, {
          syncStatus: QUEUE_STATES.FAILED,
          lastError: errorMessage,
        });

        await cascadeBlockDependentsTx(db, operationId, operationId);
        await recomputeProjectionForJobTx(db, op.jobId);
        return db.operations.get(operationId);
      });
    },

    /**
     * Manual retry preserving operationId and locked payload (or unlinking a
     * resolved predecessor when retrying an explicitly reviewed BLOCKED child).
     * Unblocks dependents only when retrying a normal FAILED/RETRY_WAIT head op.
     */
    async retryOperation(operationId) {
      return db.transaction('rw', db.operations, db.canonicalJobs, db.jobProjections, async () => {
        const op = await db.operations.get(operationId);
        if (!op) throw new Error(`Operation ${operationId} not found.`);
        assertTransition(op.syncStatus, QUEUE_STATES.PENDING);

        const patch = {
          syncStatus: QUEUE_STATES.PENDING,
          nextAttemptAt: null,
          lastError: null,
          conflictDetails: null,
          blockedByOperationId: null,
        };

        if (op.syncStatus === QUEUE_STATES.BLOCKED && !op.payloadLocked) {
          const canonical = await db.canonicalJobs.get(op.jobId);
          if (canonical) {
            patch.baseVersion = canonical.version;
          }
          if (op.predecessorOperationId) {
            const pred = await db.operations.get(op.predecessorOperationId);
            if (!pred || pred.syncStatus === QUEUE_STATES.ACKNOWLEDGED) {
              patch.predecessorOperationId = null;
            }
          }
        }

        await db.operations.update(operationId, patch);

        await cascadeUnblockDependentsTx(db, operationId);
        await recomputeProjectionForJobTx(db, op.jobId);
        return db.operations.get(operationId);
      });
    },

    /**
     * Discards a non-in-flight local operation (e.g., CONFLICT, FAILED, or BLOCKED),
     * flags/cleans dependents requiring manual review, and updates projection.
     */
    async discardOperation(operationId) {
      return db.transaction('rw', db.operations, db.canonicalJobs, db.jobProjections, async () => {
        const op = await db.operations.get(operationId);
        if (!op) return null;
        if (op.syncStatus === QUEUE_STATES.ACKNOWLEDGED || op.syncStatus === QUEUE_STATES.IN_FLIGHT) {
          throw new InvalidQueueTransitionError(op.syncStatus, 'DISCARDED');
        }

        const directChildren = await db.operations
          .where('predecessorOperationId')
          .equals(operationId)
          .toArray();

        for (const child of directChildren) {
          if (child.syncStatus !== QUEUE_STATES.ACKNOWLEDGED) {
            await db.operations.update(child.operationId, {
              syncStatus: child.payloadLocked ? QUEUE_STATES.FAILED : QUEUE_STATES.BLOCKED,
              predecessorOperationId: child.payloadLocked ? child.predecessorOperationId : null,
              blockedByOperationId: null,
              lastError: child.payloadLocked
                ? 'Predecessor operation discarded; please discard this failed operation.'
                : 'Predecessor operation discarded; review against latest state and Retry or Discard.',
            });
          }
        }

        await db.operations.delete(operationId);

        const remainingActive = await db.operations
          .where('jobId')
          .equals(op.jobId)
          .and((item) => ACTIVE_UNACKNOWLEDGED_STATES.has(item.syncStatus))
          .count();

        const canonical = await db.canonicalJobs.get(op.jobId);
        if (canonical && (canonical.serverTombstone || canonical.accessRevoked) && remainingActive === 0) {
          await db.canonicalJobs.delete(op.jobId);
          await db.jobProjections.delete(op.jobId);
          return { discarded: true, operationId, jobRemoved: true };
        }

        await recomputeProjectionForJobTx(db, op.jobId);
        return { discarded: true, operationId, jobRemoved: false };
      });
    },
  };
}
