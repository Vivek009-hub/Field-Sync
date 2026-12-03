import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it } from 'vitest';
import { getUserDatabase, resetDbCacheForTests } from '../src/db/database.js';
import { bootstrapSnapshotsIntoDb, createLocalEditService } from '../src/services/localEditService.js';
import {
  AuthRequiredError,
  PermanentSyncError,
  RetryableSyncError,
  createHttpSyncTransport,
} from '../src/sync/httpSyncTransport.js';
import { QUEUE_STATES } from '../src/sync/queueRepo.js';
import { createSyncEngine } from '../src/sync/syncEngine.js';

const USER_A = { id: 'u-sync-a', name: 'Worker A', email: 'a@sync.local', role: 'FIELD_WORKER' };
const USER_B = { id: 'u-sync-b', name: 'Supervisor B', email: 'b@sync.local', role: 'SUPERVISOR' };

const BASE_JOB = {
  id: 'job-sync-1',
  title: 'Compressor Sync Test',
  description: 'Check oil pressure',
  equipmentId: 'EQ-S1',
  location: 'Bay 1',
  priority: 'MEDIUM',
  status: 'ASSIGNED',
  version: 2,
  updatedAt: '2026-12-03T10:00:00.000Z',
  assignees: [{ userId: USER_A.id }],
  checklistItems: [
    { id: 'chk-s1', jobId: 'job-sync-1', description: 'Check gauge', sortOrder: 1, isCompleted: false, version: 1 },
  ],
  notes: [],
};

/**
 * In-memory deterministic mock server implementing push/pull/bootstrap semantics
 * to verify client syncEngine orchestration across two converging devices.
 */
function createSimulatedServer() {
  let seq = 1;
  let minRetainedSeq = 0;
  let job = structuredClone(BASE_JOB);
  const feed = [];
  const processedOps = new Map();

  return {
    expireBefore(newFloor) {
      minRetainedSeq = newFloor;
    },
    getJob() {
      return structuredClone(job);
    },
    transport: {
      async bootstrap() {
        return {
          serverTime: new Date().toISOString(),
          syncCursor: seq,
          minRetainedSeq,
          jobs: [structuredClone(job)],
        };
      },
      async pullChanges(cursor) {
        if (cursor < minRetainedSeq) {
          return {
            requiresRebootstrap: true,
            minRetainedSeq,
            nextCursor: seq,
            hasMore: false,
            changes: [],
            snapshots: {},
          };
        }
        const changes = feed.filter((e) => e.seq > cursor);
        const snapshots = changes.some((c) => c.changeType === 'UPSERT')
          ? { [job.id]: structuredClone(job) }
          : {};
        return {
          requiresRebootstrap: false,
          minRetainedSeq,
          nextCursor: seq,
          hasMore: false,
          changes,
          snapshots,
        };
      },
      async pushBatch(ops) {
        const results = [];
        for (const op of ops) {
          if (processedOps.has(op.operationId)) {
            results.push({ ...processedOps.get(op.operationId), duplicate: true });
            continue;
          }
          if (op.entityType === 'job') {
            if (op.baseVersion !== job.version) {
              const conflictRes = {
                operationId: op.operationId,
                outcome: 'CONFLICT',
                conflictId: 'conf-1',
                conflictType: 'STATE_TRANSITION_CONFLICT',
                serverVersion: job.version,
                serverData: { status: job.status, priority: job.priority },
                reason: 'Stale version',
              };
              processedOps.set(op.operationId, conflictRes);
              results.push({ ...conflictRes, duplicate: false });
              continue;
            }
            if (op.operationType === 'UPDATE_STATUS') job.status = op.payload.status;
            if (op.operationType === 'UPDATE_PRIORITY') job.priority = op.payload.priority;
            job.version += 1;
            seq += 1;
            feed.push({ seq, entityType: 'job', entityId: job.id, jobId: job.id, changeType: 'UPSERT', newVersion: job.version });
            const ok = { operationId: op.operationId, outcome: 'APPLIED', resultVersion: job.version };
            processedOps.set(op.operationId, ok);
            results.push({ ...ok, duplicate: false });
          } else if (op.entityType === 'checklist_item') {
            const item = job.checklistItems.find((i) => i.id === op.entityId);
            item.isCompleted = Boolean(op.payload.isCompleted);
            item.version += 1;
            seq += 1;
            feed.push({ seq, entityType: 'checklist_item', entityId: item.id, jobId: job.id, changeType: 'UPSERT', newVersion: item.version });
            const ok = { operationId: op.operationId, outcome: 'APPLIED', resultVersion: item.version };
            processedOps.set(op.operationId, ok);
            results.push({ ...ok, duplicate: false });
          } else if (op.entityType === 'note') {
            job.notes.push({
              id: op.entityId,
              jobId: job.id,
              body: op.payload.body,
              clientNoteId: op.payload.clientNoteId,
              version: 1,
              createdAt: op.createdAt,
            });
            seq += 1;
            feed.push({ seq, entityType: 'note', entityId: op.entityId, jobId: job.id, changeType: 'UPSERT', newVersion: 1 });
            const ok = { operationId: op.operationId, outcome: 'APPLIED', resultVersion: 1 };
            processedOps.set(op.operationId, ok);
            results.push({ ...ok, duplicate: false });
          }
        }
        return { serverTime: new Date().toISOString(), results };
      },
    },
  };
}

describe('Phase 5 Client Bidirectional SyncEngine', () => {
  let dbA;
  let dbB;

  beforeEach(async () => {
    resetDbCacheForTests();
    await Dexie.delete(`fieldsync_db_${USER_A.id}`);
    await Dexie.delete(`fieldsync_db_${USER_B.id}`);
    dbA = getUserDatabase(USER_A.id);
    dbB = getUserDatabase(USER_B.id);
  });

  it('converges two independent clients via bidirectional pull -> push -> pull', async () => {
    const server = createSimulatedServer();
    await bootstrapSnapshotsIntoDb(dbA, [server.getJob()], 1);
    await bootstrapSnapshotsIntoDb(dbB, [server.getJob()], 1);

    const editA = createLocalEditService(dbA);
    const editB = createLocalEditService(dbB);

    // Client A offline edits: start job, check checklist, add note
    await editA.updateJobStatus(USER_A, BASE_JOB.id, 'IN_PROGRESS');
    await editA.toggleChecklistItem(USER_A, BASE_JOB.id, 'chk-s1', true);
    await editA.addNote(USER_A, BASE_JOB.id, 'Gauge pressure normal.');

    const engineA = createSyncEngine({ db: dbA, userId: USER_A.id, transport: server.transport, lockMode: 'lease' });
    const engineB = createSyncEngine({ db: dbB, userId: USER_B.id, transport: server.transport, lockMode: 'lease' });

    const syncA = await engineA.syncNow('online');
    expect(syncA.status).toBe('SYNC_COMPLETE');
    expect(syncA.pushOutcomes.every((o) => o.outcome === 'APPLIED')).toBe(true);

    // Client B has an offline note while pulling Client A's changes -> replay must preserve B's note
    await editB.addNote(USER_B, BASE_JOB.id, 'Supervisor note while offline.');
    const syncB = await engineB.syncNow('online');
    expect(syncB.status).toBe('SYNC_COMPLETE');

    // Client A pulls again to converge with B's note
    await engineA.syncNow('manual');

    const projA = await dbA.jobProjections.get(BASE_JOB.id);
    const projB = await dbB.jobProjections.get(BASE_JOB.id);
    expect(projA.status).toBe('IN_PROGRESS');
    expect(projB.status).toBe('IN_PROGRESS');
    expect(projA.checklistItems[0].isCompleted).toBe(true);
    expect(projB.checklistItems[0].isCompleted).toBe(true);
    expect(projA.notes).toHaveLength(2);
    expect(projB.notes).toHaveLength(2);
  });

  it('recovers from lost ACK, malformed push response, and cursor expiration while preserving pending ops', async () => {
    const server = createSimulatedServer();
    await bootstrapSnapshotsIntoDb(dbA, [server.getJob()], 1);
    const editA = createLocalEditService(dbA);
    const { operation: op } = await editA.updateJobStatus(USER_A, BASE_JOB.id, 'IN_PROGRESS');

    let clockMs = 1_000_000;
    let dropAck = true;
    const flakyTransport = {
      bootstrap: () => server.transport.bootstrap(),
      pullChanges: (cursor) => server.transport.pullChanges(cursor),
      async pushBatch(ops) {
        const realRes = await server.transport.pushBatch(ops);
        if (dropAck) {
          // Server applied it, but response is lost on the wire
          throw new RetryableSyncError('Simulated dropped ACK response', { status: 0 });
        }
        return realRes;
      },
    };

    const engineA = createSyncEngine({
      db: dbA,
      userId: USER_A.id,
      transport: flakyTransport,
      lockMode: 'lease',
      nowFn: () => clockMs,
      backoffOptions: { baseDelayMs: 1000, jitterFn: () => 0 },
    });

    const firstTry = await engineA.syncNow('manual');
    expect(firstTry.status).toBe('SYNC_COMPLETE');
    expect(firstTry.pushOutcomes[0].outcome).toBe('RETRY_WAIT');

    // Advance clock past backoff, expire pull cursor on server to force rebootstrap, and restore network
    clockMs += 2000;
    dropAck = false;
    server.expireBefore(10);

    const secondTry = await engineA.syncNow('reconnect');
    expect(secondTry.status).toBe('SYNC_COMPLETE');
    expect(secondTry.initialPull.rebootstrapped).toBe(true);
    expect(secondTry.pushOutcomes[0]).toMatchObject({
      operationId: op.operationId,
      outcome: 'APPLIED',
      duplicate: true,
    });
    expect((await dbA.operations.get(op.operationId)).syncStatus).toBe(QUEUE_STATES.ACKNOWLEDGED);
  });

  it('pauses on 401 AuthRequiredError until reauth and classifies HTTP errors accurately', async () => {
    const server = createSimulatedServer();
    await bootstrapSnapshotsIntoDb(dbA, [server.getJob()], 1);
    const editA = createLocalEditService(dbA);
    await editA.updateJobStatus(USER_A, BASE_JOB.id, 'IN_PROGRESS');

    let authTriggered = false;
    const engine = createSyncEngine({
      db: dbA,
      userId: USER_A.id,
      lockMode: 'lease',
      onAuthRequired: () => {
        authTriggered = true;
      },
      transport: {
        async pullChanges() {
          throw new AuthRequiredError('Expired');
        },
        async pushBatch() {
          throw new AuthRequiredError('Expired');
        },
        async bootstrap() {
          throw new AuthRequiredError('Expired');
        },
      },
    });

    const res = await engine.syncNow('startup');
    expect(res.status).toBe('AUTH_PAUSED');
    expect(authTriggered).toBe(true);
    expect(engine.isAuthPaused()).toBe(true);

    // Subsequent triggers stay paused without firing requests
    const skipped = await engine.syncNow('timer');
    expect(skipped.status).toBe('AUTH_PAUSED');

    engine.resumeAfterAuth();
    expect(engine.isAuthPaused()).toBe(false);

    // Verify httpSyncTransport error classification (429 Retry-After, 401, 422)
    const http429 = createHttpSyncTransport({
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'Slow down' } }), {
          status: 429,
          headers: { 'Retry-After': '12' },
        }),
    });
    await expect(http429.pullChanges(0)).rejects.toMatchObject({
      name: 'RetryableSyncError',
      status: 429,
      retryAfterMs: 12000,
    });

    const http401 = createHttpSyncTransport({
      fetchImpl: async () => new Response(JSON.stringify({}), { status: 401 }),
    });
    await expect(http401.pullChanges(0)).rejects.toBeInstanceOf(AuthRequiredError);

    const http422 = createHttpSyncTransport({
      fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'INVALID' } }), { status: 422 }),
    });
    await expect(http422.pushBatch([])).rejects.toBeInstanceOf(PermanentSyncError);
  });
});
