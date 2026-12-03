import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it } from 'vitest';
import { getUserDatabase, resetDbCacheForTests } from '../src/db/database.js';
import { computeJobProjection } from '../src/db/projectionReplay.js';
import {
  PersistenceError,
  bootstrapSnapshotsIntoDb,
  createLocalEditService,
} from '../src/services/localEditService.js';

const USER_1 = { id: 'u-1111', name: 'Worker 1', email: 'w1@test.local', role: 'FIELD_WORKER' };
const USER_2 = { id: 'u-2222', name: 'Worker 2', email: 'w2@test.local', role: 'FIELD_WORKER' };

const SAMPLE_JOB = {
  id: 'job-101',
  title: 'Turbine Seal Check',
  description: 'Inspect seals',
  equipmentId: 'EQ-101',
  equipmentName: 'Steam Valve',
  location: 'Bay 1',
  priority: 'HIGH',
  status: 'ASSIGNED',
  version: 2,
  updatedAt: '2026-12-03T10:00:00.000Z',
  assignees: [{ userId: USER_1.id, name: USER_1.name }],
  checklistItems: [
    {
      id: 'chk-1',
      jobId: 'job-101',
      description: 'Check pressure',
      sortOrder: 1,
      isCompleted: false,
      version: 1,
    },
  ],
  notes: [],
};

describe('Phase 3 Local Persistence, Atomic Edits & Replay', () => {
  beforeEach(async () => {
    resetDbCacheForTests();
    await Dexie.delete(`fieldsync_db_${USER_1.id}`);
    await Dexie.delete(`fieldsync_db_${USER_2.id}`);
  });

  it('partitions IndexedDB databases strictly by authenticated user ID', async () => {
    const db1 = getUserDatabase(USER_1.id);
    const db2 = getUserDatabase(USER_2.id);

    await bootstrapSnapshotsIntoDb(db1, [SAMPLE_JOB]);
    await bootstrapSnapshotsIntoDb(db2, []);

    expect(await db1.jobProjections.count()).toBe(1);
    expect(await db2.jobProjections.count()).toBe(0);
    expect(db1.name).toBe(`fieldsync_db_${USER_1.id}`);
    expect(db2.name).toBe(`fieldsync_db_${USER_2.id}`);
  });

  it('writes projection and durable operation atomically and keeps serverVersion distinct', async () => {
    const db = getUserDatabase(USER_1.id);
    await bootstrapSnapshotsIntoDb(db, [SAMPLE_JOB]);
    const editService = createLocalEditService(db);

    const { operation, projection } = await editService.updateJobStatus(
      USER_1,
      SAMPLE_JOB.id,
      'IN_PROGRESS'
    );

    expect(operation.operationType).toBe('UPDATE_STATUS');
    expect(operation.baseVersion).toBe(2);
    expect(operation.syncStatus).toBe('PENDING_SYNC');

    expect(projection.status).toBe('IN_PROGRESS');
    expect(projection.syncStatus).toBe('PENDING_SYNC');
    expect(projection.serverVersion).toBe(2);
    expect(projection.pendingOpCount).toBe(1);

    // Canonical snapshot remains untouched at ASSIGNED / v2
    const canonical = await db.canonicalJobs.get(SAMPLE_JOB.id);
    expect(canonical.status).toBe('ASSIGNED');
    expect(canonical.version).toBe(2);
  });

  it('replays pending operations on snapshot refresh rather than overwriting offline work', async () => {
    const db = getUserDatabase(USER_1.id);
    await bootstrapSnapshotsIntoDb(db, [SAMPLE_JOB]);
    const editService = createLocalEditService(db);

    await editService.updateJobStatus(USER_1, SAMPLE_JOB.id, 'IN_PROGRESS');
    await editService.toggleChecklistItem(USER_1, SAMPLE_JOB.id, 'chk-1', true);
    await editService.addNote(USER_1, SAMPLE_JOB.id, 'Pressure steady at 40 PSI');

    // Simulate online refresh where server returns newer canonical version (v3, priority CRITICAL)
    // while local operations are still unacknowledged
    const newerServerJob = {
      ...SAMPLE_JOB,
      priority: 'CRITICAL',
      version: 3,
      updatedAt: '2026-12-03T10:15:00.000Z',
    };
    await bootstrapSnapshotsIntoDb(db, [newerServerJob]);

    const projection = await db.jobProjections.get(SAMPLE_JOB.id);
    expect(projection.serverVersion).toBe(3);
    expect(projection.priority).toBe('CRITICAL');
    expect(projection.status).toBe('IN_PROGRESS');
    expect(projection.checklistItems[0].isCompleted).toBe(true);
    expect(projection.notes).toHaveLength(1);
    expect(projection.notes[0].isPending).toBe(true);
    expect(projection.pendingOpCount).toBe(3);
    expect(projection.syncStatus).toBe('PENDING_SYNC');
  });

  it('rolls back both operation and projection atomically on QuotaExceededError', async () => {
    const db = getUserDatabase(USER_1.id);
    await bootstrapSnapshotsIntoDb(db, [SAMPLE_JOB]);

    const quotaFailingService = createLocalEditService(db, {
      faultHook() {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      },
    });

    await expect(
      quotaFailingService.updateJobStatus(USER_1, SAMPLE_JOB.id, 'IN_PROGRESS')
    ).rejects.toThrow(PersistenceError);

    expect(await db.operations.count()).toBe(0);
    const projection = await db.jobProjections.get(SAMPLE_JOB.id);
    expect(projection.status).toBe('ASSIGNED');
    expect(projection.syncStatus).toBe('SYNCED');
  });

  it('computes projection deterministically across ordered operations', () => {
    const ops = [
      {
        operationId: 'op-1',
        entityType: 'job',
        entityId: SAMPLE_JOB.id,
        operationType: 'UPDATE_STATUS',
        payload: { status: 'IN_PROGRESS' },
        createdAt: '2026-12-03T10:01:00.000Z',
        userId: USER_1.id,
        localSeq: 1,
      },
      {
        operationId: 'op-2',
        entityType: 'job',
        entityId: SAMPLE_JOB.id,
        operationType: 'UPDATE_STATUS',
        payload: { status: 'COMPLETED' },
        createdAt: '2026-12-03T10:02:00.000Z',
        userId: USER_1.id,
        localSeq: 2,
      },
    ];

    const result = computeJobProjection(SAMPLE_JOB, ops);
    expect(result.status).toBe('COMPLETED');
    expect(result.pendingOpCount).toBe(2);
    expect(result.serverVersion).toBe(2);
  });
});
