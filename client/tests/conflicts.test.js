// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getUserDatabase, resetDbCacheForTests } from '../src/db/database.js';
import { ConflictPanel } from '../src/features/conflicts/ConflictPanel.jsx';
import { bootstrapSnapshotsIntoDb, createLocalEditService } from '../src/services/localEditService.js';
import { QUEUE_STATES, createQueueRepository } from '../src/sync/queueRepo.js';
import { applyPullPageAtomically } from '../src/sync/syncEngine.js';

const WORKER = { id: 'w-c6-1', name: 'Worker Six', email: 'w6@local', role: 'FIELD_WORKER' };
const SUPERVISOR = { id: 's-c6-1', name: 'Sup Six', email: 's6@local', role: 'SUPERVISOR' };

const JOB_SNAPSHOT = {
  id: 'job-c6-1',
  title: 'Turbine Seal Pressure Check',
  description: 'Check main turbine housing',
  equipmentId: 'EQ-C6',
  location: 'Bay 6',
  priority: 'MEDIUM',
  status: 'ASSIGNED',
  version: 2,
  updatedAt: '2026-12-03T12:00:00.000Z',
  assignees: [{ userId: WORKER.id }],
  checklistItems: [],
  notes: [],
};

describe('Phase 6 Client Conflict Propagation, Safe Dependent Review, Discard & UI', () => {
  let db;
  let editService;
  let queueRepo;

  beforeEach(async () => {
    await resetDbCacheForTests();
    db = getUserDatabase(WORKER.id);
    editService = createLocalEditService(db);
    queueRepo = createQueueRepository(db);
    await bootstrapSnapshotsIntoDb(db, [structuredClone(JOB_SNAPSHOT)], 10);
  });

  it('propagates resolvedOperations from pull without auto-unblocking dependent BLOCKED ops and supports reviewed Retry vs Discard', async () => {
    const first = await editService.updateJobStatus(WORKER, JOB_SNAPSHOT.id, 'IN_PROGRESS');
    const second = await editService.updateJobStatus(WORKER, JOB_SNAPSHOT.id, 'COMPLETED');

    await queueRepo.markInFlight([first.operation.operationId], new Date().toISOString());
    await queueRepo.markConflict(first.operation.operationId, {
      errorMessage: 'Competing status change on server',
      conflictDetails: { conflictId: 'conf-1', conflictType: 'STATE_TRANSITION_CONFLICT' },
    });

    // Child dependent must now be BLOCKED on first
    let childOp = await queueRepo.getById(second.operation.operationId);
    expect(childOp.syncStatus).toBe(QUEUE_STATES.BLOCKED);

    // Server supervisor resolves conflict via ACCEPT_SERVER (updating canonical job to v3 COMPLETED)
    await applyPullPageAtomically(db, {
      nextCursor: 14,
      snapshots: {
        [JOB_SNAPSHOT.id]: { ...JOB_SNAPSHOT, status: 'IN_PROGRESS', version: 3 },
      },
      changes: [{ seq: 14, entityType: 'job', entityId: JOB_SNAPSHOT.id, changeType: 'UPSERT' }],
      resolvedOperations: [
        {
          conflictId: 'conf-1',
          operationId: first.operation.operationId,
          resolutionAction: 'ACCEPT_SERVER',
          resolvedAt: '2026-12-03T12:05:00.000Z',
          resolvedBy: SUPERVISOR.id,
        },
      ],
    });

    const parentAfterPull = await queueRepo.getById(first.operation.operationId);
    expect(parentAfterPull.syncStatus).toBe(QUEUE_STATES.ACKNOWLEDGED);
    expect(parentAfterPull.resolutionAction).toBe('ACCEPT_SERVER');

    // Dependent operation MUST stay BLOCKED with review guidance (not blindly queued to PENDING)
    childOp = await queueRepo.getById(second.operation.operationId);
    expect(childOp.syncStatus).toBe(QUEUE_STATES.BLOCKED);
    expect(childOp.lastError).toMatch(/review against latest server state/i);

    // Manual Review & Retry re-links cleanly against v3 and unlinks acknowledged predecessor
    const retried = await queueRepo.retryOperation(second.operation.operationId);
    expect(retried.syncStatus).toBe(QUEUE_STATES.PENDING);
    expect(retried.baseVersion).toBe(3);
    expect(retried.predecessorOperationId).toBeNull();

    // Discard removes pending/blocked op cleanly & cleans revoked job once empty
    await applyPullPageAtomically(db, {
      nextCursor: 15,
      snapshots: {},
      changes: [{ seq: 15, entityType: 'job', entityId: JOB_SNAPSHOT.id, jobId: JOB_SNAPSHOT.id, changeType: 'ACCESS_REVOKED' }],
      resolvedOperations: [],
    });

    // Job retained temporarily while active op remains; discarding it removes local cached job
    expect(await db.canonicalJobs.get(JOB_SNAPSHOT.id)).toBeDefined();
    const discardRes = await queueRepo.discardOperation(second.operation.operationId);
    expect(discardRes.discarded).toBe(true);
    expect(discardRes.jobRemoved).toBe(true);
    expect(await db.canonicalJobs.get(JOB_SNAPSHOT.id)).toBeUndefined();
  });

  it('renders Supervisor ConflictPanel three-way view, disables Accept Incoming on DELETE_CONFLICT, and reuses stable resolutionOperationId across failed retries', async () => {
    const resolveMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network glitch'))
      .mockResolvedValueOnce({ conflict: { id: 'conf-a', status: 'RESOLVED' }, entity: { version: 5 } });

    const conflicts = [
      {
        id: 'conf-11111111',
        entityType: 'job',
        entityId: JOB_SNAPSHOT.id,
        conflictType: 'SAME_FIELD_CONFLICT',
        fieldName: 'priority',
        reason: 'Competing priority update',
        serverVersion: 4,
        incomingVersion: 2,
        baseData: { priority: 'MEDIUM', status: 'IN_PROGRESS' },
        serverData: { priority: 'LOW', status: 'IN_PROGRESS', version: 4 },
        incomingData: { priority: 'HIGH' },
      },
      {
        id: 'conf-22222222',
        entityType: 'job',
        entityId: 'job-del',
        conflictType: 'DELETE_CONFLICT',
        fieldName: 'deletedAt',
        reason: 'Deleted on server while offline',
        serverVersion: 3,
        incomingVersion: 2,
        baseData: null,
        serverData: { deletedAt: '2026-12-03T12:00:00Z', version: 3 },
        incomingData: { status: 'COMPLETED' },
      },
    ];

    render(
      React.createElement(ConflictPanel, {
        user: SUPERVISOR,
        conflicts,
        loading: false,
        onRefresh: vi.fn(),
        onResolveConflict: resolveMock,
      })
    );

    expect(screen.getByText(/Supervisor Conflict Review \(2 Open\)/i)).toBeTruthy();
    expect(screen.getByText(/SAME_FIELD_CONFLICT/i)).toBeTruthy();
    expect(screen.getByText(/DELETE_CONFLICT/i)).toBeTruthy();

    // DELETE_CONFLICT must NOT show Accept Incoming button
    expect(screen.queryByTestId('resolve-accept-incoming-conf-22222222')).toBeNull();
    expect(screen.getByTestId('resolve-accept-incoming-conf-11111111')).toBeTruthy();

    // First click fails -> displays error, keeps same resolutionOperationId on second retry click
    fireEvent.click(screen.getByTestId('resolve-accept-server-conf-11111111'));
    await waitFor(() => expect(screen.getByTestId('conflict-action-error')).toBeTruthy());

    fireEvent.click(screen.getByTestId('resolve-accept-server-conf-11111111'));
    await waitFor(() => expect(screen.getByTestId('conflict-action-success')).toBeTruthy());

    expect(resolveMock).toHaveBeenCalledTimes(2);
    const firstCallOpId = resolveMock.mock.calls[0][1].resolutionOperationId;
    const secondCallOpId = resolveMock.mock.calls[1][1].resolutionOperationId;
    expect(firstCallOpId).toBeTruthy();
    expect(secondCallOpId).toBe(firstCallOpId);
  });
});
