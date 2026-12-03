import { getOrCreateDeviceId } from '../db/database.js';
import { computeJobProjection } from '../db/projectionReplay.js';
import {
  ENTITY_TYPES,
  OPERATION_TYPES,
  createOperationRecord,
} from '../sync/operationFactory.js';
import { ACTIVE_UNACKNOWLEDGED_STATES } from '../sync/queueRepo.js';

export class PersistenceError extends Error {
  constructor(message, cause = null) {
    super(message);
    this.name = 'PersistenceError';
    this.isQuotaError = cause?.name === 'QuotaExceededError';
    this.cause = cause;
  }
}

function getInjectedFaultHook() {
  if (typeof window !== 'undefined' && typeof window.__FIELDSYNC_INJECT_IDB_ERROR__ === 'function') {
    return window.__FIELDSYNC_INJECT_IDB_ERROR__;
  }
  return null;
}

async function allocateLocalSeq(db) {
  const row = await db.metadata.get('localSeqCounter');
  const nextSeq = (row?.value ?? 0) + 1;
  await db.metadata.put({ key: 'localSeqCounter', value: nextSeq });
  return nextSeq;
}

async function persistOperationAndRecomputeProjection(db, jobId, buildOperation, faultHook = null) {
  try {
    return await db.transaction(
      'rw',
      db.canonicalJobs,
      db.jobProjections,
      db.operations,
      db.metadata,
      async () => {
        const canonicalJob = await db.canonicalJobs.get(jobId);
        if (!canonicalJob) {
          throw new Error('Cannot save local edit: job snapshot is missing from IndexedDB.');
        }

        const existingActive = await db.operations
          .where('jobId')
          .equals(jobId)
          .and((op) => ACTIVE_UNACKNOWLEDGED_STATES.has(op.syncStatus))
          .sortBy('localSeq');

        const localSeq = await allocateLocalSeq(db);
        const operation = buildOperation({ canonicalJob, existingActive, localSeq });

        await db.operations.add(operation);

        const activeFaultHook = faultHook || getInjectedFaultHook();
        if (activeFaultHook) {
          activeFaultHook(operation);
        }

        const nextProjection = computeJobProjection(canonicalJob, [...existingActive, operation]);
        await db.jobProjections.put(nextProjection);

        return { operation, projection: nextProjection };
      }
    );
  } catch (err) {
    if (err instanceof PersistenceError) {
      throw err;
    }
    if (err?.name === 'QuotaExceededError') {
      throw new PersistenceError(
        'Device storage quota exceeded. Free space before making offline edits; your last change was NOT saved.',
        err
      );
    }
    throw new PersistenceError(
      err?.message || 'Local IndexedDB write failed; your last change was NOT saved.',
      err
    );
  }
}

/**
 * Reconciles fresh authoritative server snapshots into IndexedDB while preserving
 * and replaying all unacknowledged local operations on top.
 */
export async function bootstrapSnapshotsIntoDb(db, serverJobs, syncCursor = null) {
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

      const incomingIds = new Set(serverJobs.map((j) => j.id));
      const existingCanonicals = await db.canonicalJobs.toArray();

      for (const oldJob of existingCanonicals) {
        if (!incomingIds.has(oldJob.id)) {
          if (activeByJob.has(oldJob.id)) {
            await db.canonicalJobs.put({ ...oldJob, serverTombstone: true });
          } else {
            await db.canonicalJobs.delete(oldJob.id);
            await db.jobProjections.delete(oldJob.id);
          }
        }
      }

      for (const job of serverJobs) {
        const canonical = { ...job, serverTombstone: false };
        await db.canonicalJobs.put(canonical);
        const jobOps = activeByJob.get(job.id) || [];
        const projection = computeJobProjection(canonical, jobOps);
        await db.jobProjections.put(projection);
      }

      for (const [jobId, jobOps] of activeByJob.entries()) {
        if (!incomingIds.has(jobId)) {
          const retained = await db.canonicalJobs.get(jobId);
          if (retained) {
            await db.jobProjections.put(computeJobProjection(retained, jobOps));
          }
        }
      }

      await db.metadata.put({ key: 'lastBootstrapAt', value: now });
      if (typeof syncCursor === 'number' && syncCursor >= 0) {
        await db.metadata.put({ key: 'syncCursor', value: syncCursor });
      }
    }
  );
}

export function createLocalEditService(db, { faultHook = null } = {}) {
  const deviceId = getOrCreateDeviceId();

  function findPredecessor(existingActive, entityType, entityId) {
    return (
      [...existingActive]
        .reverse()
        .find((op) => op.entityType === entityType && op.entityId === entityId) ?? null
    );
  }

  return {
    async updateJobStatus(actor, jobId, nextStatus) {
      return persistOperationAndRecomputeProjection(
        db,
        jobId,
        ({ canonicalJob, existingActive, localSeq }) => {
          const predecessor = findPredecessor(existingActive, ENTITY_TYPES.JOB, jobId);
          return createOperationRecord({
            entityType: ENTITY_TYPES.JOB,
            entityId: jobId,
            jobId,
            operationType: OPERATION_TYPES.UPDATE_STATUS,
            payload: { status: nextStatus },
            baseVersion: canonicalJob.version,
            predecessorOperationId: predecessor ? predecessor.operationId : null,
            deviceId,
            localSeq,
          });
        },
        faultHook
      );
    },

    async updateJobPriority(actor, jobId, priority) {
      if (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR') {
        throw new PersistenceError('Only supervisors or administrators may update job priority.');
      }

      return persistOperationAndRecomputeProjection(
        db,
        jobId,
        ({ canonicalJob, existingActive, localSeq }) => {
          const predecessor = findPredecessor(existingActive, ENTITY_TYPES.JOB, jobId);
          return createOperationRecord({
            entityType: ENTITY_TYPES.JOB,
            entityId: jobId,
            jobId,
            operationType: OPERATION_TYPES.UPDATE_PRIORITY,
            payload: { priority },
            baseVersion: canonicalJob.version,
            predecessorOperationId: predecessor ? predecessor.operationId : null,
            deviceId,
            localSeq,
          });
        },
        faultHook
      );
    },

    async assignWorkers(actor, jobId, assigneeIds) {
      if (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR') {
        throw new PersistenceError('Only supervisors or administrators may assign workers.');
      }

      return persistOperationAndRecomputeProjection(
        db,
        jobId,
        ({ canonicalJob, existingActive, localSeq }) => {
          const predecessor = findPredecessor(existingActive, ENTITY_TYPES.JOB, jobId);
          return createOperationRecord({
            entityType: ENTITY_TYPES.JOB,
            entityId: jobId,
            jobId,
            operationType: OPERATION_TYPES.ASSIGN_WORKER,
            payload: { assigneeIds: [...new Set(assigneeIds)] },
            baseVersion: canonicalJob.version,
            predecessorOperationId: predecessor ? predecessor.operationId : null,
            deviceId,
            localSeq,
          });
        },
        faultHook
      );
    },

    async toggleChecklistItem(actor, jobId, itemId, isCompleted) {
      return persistOperationAndRecomputeProjection(
        db,
        jobId,
        ({ canonicalJob, existingActive, localSeq }) => {
          const item = (canonicalJob.checklistItems || []).find((i) => i.id === itemId);
          if (!item) {
            throw new Error('Checklist item not found in local job snapshot.');
          }
          const predecessor = findPredecessor(existingActive, ENTITY_TYPES.CHECKLIST_ITEM, itemId);
          return createOperationRecord({
            entityType: ENTITY_TYPES.CHECKLIST_ITEM,
            entityId: itemId,
            jobId,
            operationType: OPERATION_TYPES.UPDATE_CHECKLIST_ITEM,
            payload: { jobId, isCompleted: Boolean(isCompleted) },
            baseVersion: item.version,
            predecessorOperationId: predecessor ? predecessor.operationId : null,
            deviceId,
            localSeq,
          });
        },
        faultHook
      );
    },

    async addNote(actor, jobId, body) {
      const trimmed = String(body || '').trim();
      if (!trimmed) {
        throw new PersistenceError('Note text cannot be empty.');
      }

      return persistOperationAndRecomputeProjection(
        db,
        jobId,
        ({ canonicalJob, localSeq }) => {
          const noteId = crypto.randomUUID();
          return createOperationRecord({
            entityType: ENTITY_TYPES.NOTE,
            entityId: noteId,
            jobId,
            operationType: OPERATION_TYPES.ADD_NOTE,
            payload: {
              jobId,
              clientNoteId: noteId,
              body: trimmed,
            },
            baseVersion: canonicalJob.version,
            predecessorOperationId: null,
            deviceId,
            localSeq,
          });
        },
        faultHook
      );
    },
  };
}
