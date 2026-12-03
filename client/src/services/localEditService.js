import { getOrCreateDeviceId } from '../db/database.js';
import { computeJobProjection } from '../db/projectionReplay.js';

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

        const existingPending = await db.operations
          .where('jobId')
          .equals(jobId)
          .and((op) => op.syncStatus === 'PENDING_SYNC')
          .sortBy('localSeq');

        const localSeq = await allocateLocalSeq(db);
        const operation = buildOperation({ canonicalJob, existingPending, localSeq });

        await db.operations.add(operation);

        const activeFaultHook = faultHook || getInjectedFaultHook();
        if (activeFaultHook) {
          activeFaultHook(operation);
        }

        const nextProjection = computeJobProjection(canonicalJob, [...existingPending, operation]);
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
 * and replaying all unacknowledged local pending operations on top.
 */
export async function bootstrapSnapshotsIntoDb(db, serverJobs) {
  const now = new Date().toISOString();

  await db.transaction(
    'rw',
    db.canonicalJobs,
    db.jobProjections,
    db.operations,
    db.metadata,
    async () => {
      const pendingOps = await db.operations
        .where('syncStatus')
        .equals('PENDING_SYNC')
        .sortBy('localSeq');

      const pendingByJob = new Map();
      for (const op of pendingOps) {
        if (!pendingByJob.has(op.jobId)) {
          pendingByJob.set(op.jobId, []);
        }
        pendingByJob.get(op.jobId).push(op);
      }

      const incomingIds = new Set(serverJobs.map((j) => j.id));
      const existingCanonicals = await db.canonicalJobs.toArray();

      // Remove stale canonical jobs only if they have no pending local operations
      for (const oldJob of existingCanonicals) {
        if (!incomingIds.has(oldJob.id)) {
          if (pendingByJob.has(oldJob.id)) {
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
        const jobOps = pendingByJob.get(job.id) || [];
        const projection = computeJobProjection(canonical, jobOps);
        await db.jobProjections.put(projection);
      }

      // Recompute projections for any jobs flagged serverTombstone that still hold pending ops
      for (const [jobId, jobOps] of pendingByJob.entries()) {
        if (!incomingIds.has(jobId)) {
          const retained = await db.canonicalJobs.get(jobId);
          if (retained) {
            await db.jobProjections.put(computeJobProjection(retained, jobOps));
          }
        }
      }

      await db.metadata.put({ key: 'lastBootstrapAt', value: now });
    }
  );
}

export function createLocalEditService(db, { faultHook = null } = {}) {
  const deviceId = getOrCreateDeviceId();

  return {
    async updateJobStatus(actor, jobId, nextStatus) {
      return persistOperationAndRecomputeProjection(
        db,
        jobId,
        ({ canonicalJob, existingPending, localSeq }) => {
          const lastJobOp = [...existingPending]
            .reverse()
            .find((op) => op.entityType === 'job' && op.entityId === jobId);

          return {
            operationId: crypto.randomUUID(),
            schemaVersion: 1,
            entityType: 'job',
            entityId: jobId,
            jobId,
            operationType: 'UPDATE_STATUS',
            payload: { status: nextStatus },
            baseVersion: canonicalJob.version,
            predecessorOperationId: lastJobOp ? lastJobOp.operationId : null,
            createdAt: new Date().toISOString(),
            userId: actor.id,
            deviceId,
            syncStatus: 'PENDING_SYNC',
            isDraft: true,
            localSeq,
          };
        },
        faultHook
      );
    },

    async toggleChecklistItem(actor, jobId, itemId, isCompleted) {
      return persistOperationAndRecomputeProjection(
        db,
        jobId,
        ({ canonicalJob, existingPending, localSeq }) => {
          const item = (canonicalJob.checklistItems || []).find((i) => i.id === itemId);
          if (!item) {
            throw new Error('Checklist item not found in local job snapshot.');
          }
          const lastItemOp = [...existingPending]
            .reverse()
            .find((op) => op.entityType === 'checklist_item' && op.entityId === itemId);

          return {
            operationId: crypto.randomUUID(),
            schemaVersion: 1,
            entityType: 'checklist_item',
            entityId: itemId,
            jobId,
            operationType: 'UPDATE_CHECKLIST_ITEM',
            payload: { jobId, isCompleted: Boolean(isCompleted) },
            baseVersion: item.version,
            predecessorOperationId: lastItemOp ? lastItemOp.operationId : null,
            createdAt: new Date().toISOString(),
            userId: actor.id,
            deviceId,
            syncStatus: 'PENDING_SYNC',
            isDraft: true,
            localSeq,
          };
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
          return {
            operationId: crypto.randomUUID(),
            schemaVersion: 1,
            entityType: 'note',
            entityId: noteId,
            jobId,
            operationType: 'ADD_NOTE',
            payload: {
              jobId,
              clientNoteId: noteId,
              body: trimmed,
            },
            baseVersion: canonicalJob.version,
            predecessorOperationId: null,
            createdAt: new Date().toISOString(),
            userId: actor.id,
            deviceId,
            syncStatus: 'PENDING_SYNC',
            isDraft: true,
            localSeq,
          };
        },
        faultHook
      );
    },
  };
}
