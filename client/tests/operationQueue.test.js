import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it } from 'vitest';
import { getUserDatabase, resetDbCacheForTests } from '../src/db/database.js';
import {
  ImmutableOperationError,
  InvalidQueueTransitionError,
  QUEUE_STATES,
  createQueueRepository,
} from '../src/sync/queueRepo.js';
import {
  createFakeTransport,
  createQueueRunner,
} from '../src/sync/queueRunner.js';
import {
  acquireIdbLease,
  releaseIdbLease,
} from '../src/sync/tabLock.js';
import {
  bootstrapSnapshotsIntoDb,
  createLocalEditService,
} from '../src/services/localEditService.js';

const SUPERVISOR = {
  id: 'u-sup-1',
  name: 'Supervisor',
  email: 'sup@test.local',
  role: 'SUPERVISOR',
};

const WORKER = {
  id: 'u-wrk-1',
  name: 'Worker',
  email: 'w1@test.local',
  role: 'FIELD_WORKER',
};

const JOB_1 = {
  id: 'job-1',
  title: 'Turbine Inspection',
  description: 'Primary inspection',
  equipmentId: 'EQ-1',
  location: 'Bay 1',
  priority: 'MEDIUM',
  status: 'ASSIGNED',
  version: 4,
  updatedAt: '2026-12-03T10:00:00.000Z',
  assignees: [{ userId: WORKER.id }],
  checklistItems: [
    { id: 'chk-1', jobId: 'job-1', description: 'Check seal', sortOrder: 1, isCompleted: false, version: 2 },
  ],
  notes: [],
};

const JOB_2 = {
  id: 'job-2',
  title: 'Pump Inspection',
  description: 'Secondary inspection',
  equipmentId: 'EQ-2',
  location: 'Bay 2',
  priority: 'LOW',
  status: 'ASSIGNED',
  version: 1,
  updatedAt: '2026-12-03T10:00:00.000Z',
  assignees: [{ userId: WORKER.id }],
  checklistItems: [],
  notes: [],
};

describe('Phase 4 Persistent Operation Queue, Chaining, Recovery & Multi-Tab Lease', () => {
  let db;
  let editService;
  let queueRepo;

  beforeEach(async () => {
    resetDbCacheForTests();
    await Dexie.delete(`fieldsync_db_${SUPERVISOR.id}`);
    db = getUserDatabase(SUPERVISOR.id);
    await bootstrapSnapshotsIntoDb(db, [JOB_1, JOB_2]);
    editService = createLocalEditService(db);
    queueRepo = createQueueRepository(db);
  });

  it('chains same-entity offline edits, preserves FIFO per entity, and materializes successor baseVersion only after predecessor ack', async () => {
    // Two offline edits on job-1 (same entity) + one on independent job-2 + one on checklist chk-1
    const { operation: op1 } = await editService.updateJobStatus(SUPERVISOR, 'job-1', 'IN_PROGRESS');
    const { operation: op2 } = await editService.updateJobStatus(SUPERVISOR, 'job-1', 'COMPLETED');
    const { operation: opJob2 } = await editService.updateJobStatus(SUPERVISOR, 'job-2', 'IN_PROGRESS');
    const { operation: opChk } = await editService.toggleChecklistItem(SUPERVISOR, 'job-1', 'chk-1', true);

    expect(op1.baseVersion).toBe(4);
    expect(op1.predecessorOperationId).toBeNull();

    // Successor baseVersion is NOT guessed prematurely; chained behind op1
    expect(op2.baseVersion).toBeNull();
    expect(op2.predecessorOperationId).toBe(op1.operationId);

    const dispatchedBatches = [];
    const transport = createFakeTransport(async (wireBatch) => {
      dispatchedBatches.push(wireBatch.map((w) => ({ id: w.operationId, baseVersion: w.baseVersion })));
      return {
        results: wireBatch.map((w) => ({
          operationId: w.operationId,
          outcome: 'ACKNOWLEDGED',
          resultVersion: w.baseVersion + 1,
        })),
      };
    });

    const runner = createQueueRunner({ db, userId: SUPERVISOR.id, transport, lockMode: 'lease' });

    // Batch 1: head-of-line per entity -> op1 (job-1), opJob2 (job-2), opChk (chk-1); op2 held behind op1
    const run1 = await runner.trigger('manual');
    expect(run1.status).toBe('PROCESSED');
    expect(dispatchedBatches[0]).toEqual([
      { id: op1.operationId, baseVersion: 4 },
      { id: opJob2.operationId, baseVersion: 1 },
      { id: opChk.operationId, baseVersion: 2 },
    ]);

    // After op1 ack (resultVersion: 5), op2's baseVersion materialized to 5
    const op2AfterAck1 = await queueRepo.getById(op2.operationId);
    expect(op2AfterAck1.baseVersion).toBe(5);
    expect(op2AfterAck1.syncStatus).toBe(QUEUE_STATES.PENDING);

    // Batch 2: op2 dispatches with materialized baseVersion 5
    const run2 = await runner.trigger('manual');
    expect(run2.status).toBe('PROCESSED');
    expect(dispatchedBatches[1]).toEqual([{ id: op2.operationId, baseVersion: 5 }]);

    const op2Final = await queueRepo.getById(op2.operationId);
    expect(op2Final.syncStatus).toBe(QUEUE_STATES.ACKNOWLEDGED);
    expect(op2Final.acknowledgedVersion).toBe(6);

    const canonical1 = await db.canonicalJobs.get('job-1');
    expect(canonical1.version).toBe(6);
    expect(canonical1.status).toBe('COMPLETED');
  });

  it('enforces immutable sent payload after first transmission and preserves ID/payload on manual retry', async () => {
    const { operation: op1 } = await editService.updateJobStatus(SUPERVISOR, 'job-1', 'IN_PROGRESS');

    let attempts = 0;
    const seenEnvelopes = [];
    const transport = createFakeTransport(async (wireBatch) => {
      attempts += 1;
      seenEnvelopes.push(wireBatch[0]);
      if (attempts === 1) {
        return {
          results: [{ operationId: op1.operationId, outcome: 'PERMANENT_ERROR', message: 'Temporary rule block' }],
        };
      }
      return {
        results: [{ operationId: op1.operationId, outcome: 'ACKNOWLEDGED', resultVersion: 5 }],
      };
    });

    const runner = createQueueRunner({ db, userId: SUPERVISOR.id, transport, lockMode: 'lease' });
    await runner.trigger('manual');

    const failedOp = await queueRepo.getById(op1.operationId);
    expect(failedOp.syncStatus).toBe(QUEUE_STATES.FAILED);
    expect(failedOp.payloadLocked).toBe(true);

    // Attempting to mutate payload or baseVersion after send throws ImmutableOperationError
    await expect(
      queueRepo.updateImmutableFields(op1.operationId, { payload: { status: 'CREATED' } })
    ).rejects.toThrow(ImmutableOperationError);

    // Manual retry preserves operationId, payload, and baseVersion
    await queueRepo.retryOperation(op1.operationId);
    await runner.trigger('manual');

    expect(seenEnvelopes).toHaveLength(2);
    expect(seenEnvelopes[1].operationId).toBe(seenEnvelopes[0].operationId);
    expect(seenEnvelopes[1].payload).toEqual(seenEnvelopes[0].payload);
    expect(seenEnvelopes[1].baseVersion).toBe(seenEnvelopes[0].baseVersion);
  });

  it('blocks dependent operations on conflict or permanent failure while independent entities continue, and unblocks on retry', async () => {
    const { operation: op1 } = await editService.updateJobStatus(SUPERVISOR, 'job-1', 'IN_PROGRESS');
    const { operation: op2 } = await editService.updateJobStatus(SUPERVISOR, 'job-1', 'COMPLETED');
    const { operation: opJob2 } = await editService.updateJobStatus(SUPERVISOR, 'job-2', 'IN_PROGRESS');

    let failOp1 = true;
    const transport = createFakeTransport(async (wireBatch) => ({
      results: wireBatch.map((w) => {
        if (w.operationId === op1.operationId && failOp1) {
          return { operationId: w.operationId, outcome: 'CONFLICT', message: 'Version conflict' };
        }
        return { operationId: w.operationId, outcome: 'ACKNOWLEDGED', resultVersion: w.baseVersion + 1 };
      }),
    }));

    const runner = createQueueRunner({ db, userId: SUPERVISOR.id, transport, lockMode: 'lease' });
    await runner.trigger('manual');

    expect((await queueRepo.getById(op1.operationId)).syncStatus).toBe(QUEUE_STATES.CONFLICT);
    const blockedOp2 = await queueRepo.getById(op2.operationId);
    expect(blockedOp2.syncStatus).toBe(QUEUE_STATES.BLOCKED);
    expect(blockedOp2.blockedByOperationId).toBe(op1.operationId);

    // Independent job-2 succeeded despite job-1 conflict
    expect((await queueRepo.getById(opJob2.operationId)).syncStatus).toBe(QUEUE_STATES.ACKNOWLEDGED);

    // Job-1 projection reflects CONFLICT_DETECTED while keeping optimistic edits visible across snapshot refresh
    await bootstrapSnapshotsIntoDb(db, [JOB_1, { ...JOB_2, status: 'IN_PROGRESS', version: 2 }]);
    const proj1 = await db.jobProjections.get('job-1');
    expect(proj1.syncStatus).toBe('CONFLICT_DETECTED');
    expect(proj1.status).toBe('COMPLETED');

    // Manual retry of op1 unblocks op2 back to PENDING and resolves chain
    failOp1 = false;
    await queueRepo.retryOperation(op1.operationId);
    expect((await queueRepo.getById(op2.operationId)).syncStatus).toBe(QUEUE_STATES.PENDING);

    await runner.trigger('manual');
    await runner.trigger('manual');
    expect((await queueRepo.getById(op2.operationId)).syncStatus).toBe(QUEUE_STATES.ACKNOWLEDGED);
  });

  it('recovers interrupted IN_FLIGHT operations on startup without altering operationId or payload', async () => {
    const { operation: op1 } = await editService.addNote(SUPERVISOR, 'job-1', 'Interrupted note');
    await queueRepo.markInFlight([op1.operationId], '2026-12-03T10:05:00.000Z');

    const beforeRecovery = await queueRepo.getById(op1.operationId);
    expect(beforeRecovery.syncStatus).toBe(QUEUE_STATES.IN_FLIGHT);
    expect(beforeRecovery.attemptCount).toBe(1);

    const recoveredIds = await queueRepo.recoverInterruptedInFlight();
    expect(recoveredIds).toEqual([op1.operationId]);

    const afterRecovery = await queueRepo.getById(op1.operationId);
    expect(afterRecovery.syncStatus).toBe(QUEUE_STATES.PENDING);
    expect(afterRecovery.operationId).toBe(op1.operationId);
    expect(afterRecovery.payload).toEqual(op1.payload);
    expect(afterRecovery.attemptCount).toBe(1);
  });

  it('coordinates multi-tab access with lease expiry and fencing tokens, and rejects invalid transitions', async () => {
    let clockMs = 1_000_000;
    const nowFn = () => clockMs;

    const leaseA = await acquireIdbLease(db, { tabId: 'tab-A', leaseTtlMs: 5000, nowFn });
    expect(leaseA.acquired).toBe(true);
    expect(leaseA.fencingToken).toBe(1);

    // Active lease blocks Tab B runner
    const runnerB = createQueueRunner({
      db,
      userId: SUPERVISOR.id,
      tabId: 'tab-B',
      transport: createFakeTransport(async () => ({ results: [] })),
      lockMode: 'lease',
      leaseTtlMs: 5000,
      nowFn,
    });
    const busyResult = await runnerB.trigger('manual');
    expect(busyResult.status).toBe('LOCK_BUSY');

    // Advance clock past TTL -> Tab B acquires with incremented fencingToken = 2
    clockMs += 6000;
    const leaseB = await acquireIdbLease(db, { tabId: 'tab-B', leaseTtlMs: 5000, nowFn });
    expect(leaseB.acquired).toBe(true);
    expect(leaseB.fencingToken).toBe(2);

    // Stale Tab A cannot release Tab B's lock using old fencingToken = 1
    const staleRelease = await releaseIdbLease(db, { tabId: 'tab-A', fencingToken: 1 });
    expect(staleRelease).toBe(false);
    expect((await db.syncLocks.get('queue_drain')).ownerTabId).toBe('tab-B');

    // Invalid state transition rejected cleanly
    const { operation: op } = await editService.updateJobPriority(SUPERVISOR, 'job-1', 'HIGH');
    await expect(
      queueRepo.markAcknowledged(op.operationId, { resultVersion: 5 })
    ).rejects.toThrow(InvalidQueueTransitionError);
  });

  it('schedules RETRY_WAIT with backoff and retries once nextAttemptAt passes', async () => {
    let clockMs = 2_000_000;
    const nowFn = () => clockMs;
    const { operation: op } = await editService.updateJobStatus(SUPERVISOR, 'job-1', 'IN_PROGRESS');

    let calls = 0;
    const transport = createFakeTransport(async (wireBatch) => {
      calls += 1;
      if (calls === 1) {
        return {
          results: [{ operationId: wireBatch[0].operationId, outcome: 'RETRYABLE_ERROR', message: '503' }],
        };
      }
      return {
        results: [{ operationId: wireBatch[0].operationId, outcome: 'ACKNOWLEDGED', resultVersion: 5 }],
      };
    });

    const runner = createQueueRunner({
      db,
      userId: SUPERVISOR.id,
      transport,
      lockMode: 'lease',
      nowFn,
      backoffOptions: { baseDelayMs: 2000, jitterFn: () => 0 },
    });

    await runner.trigger('post_edit');
    const waiting = await queueRepo.getById(op.operationId);
    expect(waiting.syncStatus).toBe(QUEUE_STATES.RETRY_WAIT);
    expect(Date.parse(waiting.nextAttemptAt)).toBe(2_002_000);

    // Before backoff window elapses -> IDLE (not dispatched early)
    clockMs += 1000;
    const earlyRun = await runner.trigger('manual');
    expect(earlyRun.status).toBe('IDLE');
    expect(calls).toBe(1);

    // After backoff window elapses -> retries & succeeds
    clockMs += 1500;
    const dueRun = await runner.trigger('reconnect');
    expect(dueRun.status).toBe('PROCESSED');
    expect(calls).toBe(2);
    expect((await queueRepo.getById(op.operationId)).syncStatus).toBe(QUEUE_STATES.ACKNOWLEDGED);
  });
});
