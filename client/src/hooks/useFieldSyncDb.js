import { useLiveQuery } from 'dexie-react-hooks';
import { useMemo } from 'react';
import { getUserDatabase } from '../db/database.js';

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
      const ops = await db.operations.where('syncStatus').equals('PENDING_SYNC').sortBy('localSeq');
      return jobId ? ops.filter((op) => op.jobId === jobId) : ops;
    },
    [db, jobId],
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
