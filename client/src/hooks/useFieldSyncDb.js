import { useLiveQuery } from 'dexie-react-hooks';
import { useMemo } from 'react';
import { getUserDatabase } from '../db/database.js';
import { ACTIVE_UNACKNOWLEDGED_STATES } from '../sync/queueRepo.js';

export function useUserDb(userId) {
  return useMemo(() => (userId ? getUserDatabase(userId) : null), [userId]);
}

export function useJobProjections(db) {
  return useLiveQuery(
    async () => {
      if (!db) return [];
      const jobs = await db.jobProjections.toArray();
      return jobs.sort((a, b) => String(b.localUpdatedAt).localeCompare(String(a.localUpdatedAt)));
    },
    [db],
    []
  );
}

export function useJobProjection(db, jobId) {
  return useLiveQuery(
    async () => {
      if (!db || !jobId) return null;
      return (await db.jobProjections.get(jobId)) ?? null;
    },
    [db, jobId],
    null
  );
}

export function usePendingOperations(db, jobId = null) {
  return useLiveQuery(
    async () => {
      if (!db) return [];
      const ops = await db.operations
        .orderBy('localSeq')
        .filter((op) => ACTIVE_UNACKNOWLEDGED_STATES.has(op.syncStatus))
        .toArray();
      return jobId ? ops.filter((op) => op.jobId === jobId) : ops;
    },
    [db, jobId],
    []
  );
}

export function useJobOperations(db, jobId) {
  return useLiveQuery(
    async () => {
      if (!db || !jobId) return [];
      return db.operations.where('jobId').equals(jobId).sortBy('localSeq');
    },
    [db, jobId],
    []
  );
}

export function useJobAttachments(db, jobId) {
  return useLiveQuery(
    async () => {
      if (!db || !jobId) return [];
      return db.attachments.where('jobId').equals(jobId).sortBy('localSeq');
    },
    [db, jobId],
    []
  );
}

export function useAllOperations(db) {
  return useLiveQuery(
    async () => {
      if (!db) return [];
      return db.operations.orderBy('localSeq').toArray();
    },
    [db],
    []
  );
}

export function useAllAttachments(db) {
  return useLiveQuery(
    async () => {
      if (!db) return [];
      return db.attachments.orderBy('localSeq').toArray();
    },
    [db],
    []
  );
}

export function useLastBootstrapAt(db) {
  return useLiveQuery(
    async () => {
      if (!db) return null;
      const row = await db.metadata.get('lastBootstrapAt');
      return row?.value ?? null;
    },
    [db],
    null
  );
}

export function useLastSyncAt(db) {
  return useLiveQuery(
    async () => {
      if (!db) return null;
      const row = await db.metadata.get('lastSyncAt');
      return row?.value ?? null;
    },
    [db],
    null
  );
}
