import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { AUTH_COOKIE_NAME, CSRF_COOKIE_NAME } from '../src/middleware/auth.js';

const config = loadConfig({ NODE_ENV: 'test' });
const pool = createPool(config.databaseUrl);

function extractCookies(setCookieHeaders = []) {
  const jar = {};
  for (const header of setCookieHeaders) {
    const [pair] = header.split(';');
    const eqIdx = pair.indexOf('=');
    if (eqIdx !== -1) {
      jar[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
    }
  }
  return jar;
}

async function loginAs(app, email, password = 'Password123!') {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  const cookies = extractCookies(res.headers['set-cookie']);
  const csrfToken = cookies[CSRF_COOKIE_NAME];
  const cookieHeader = `${AUTH_COOKIE_NAME}=${cookies[AUTH_COOKIE_NAME]}; ${CSRF_COOKIE_NAME}=${csrfToken}`;
  return { user: res.body.user, csrfToken, cookieHeader };
}

async function createUserInDb({ name, email, role }) {
  const hash = await bcrypt.hash('Password123!', 10);
  const { rows } = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, email, role`,
    [name, email, hash, role]
  );
  return rows[0];
}

describe('Phase 6 Conflict Detection, Field-History Merge, Resolution & Idempotency Hardening', () => {
  let app;
  let supervisor;
  let worker1;
  let worker2;

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE TABLE
         change_feed,
         field_history,
         attachments,
         conflicts,
         operations,
         notes,
         job_checklist_items,
         audit_logs,
         job_assignments,
         jobs,
         users
       RESTART IDENTITY CASCADE`
    );
    await pool.query(`UPDATE sync_cursor_state SET last_seq = 0, min_retained_seq = 0 WHERE id = 1`);

    supervisor = await createUserInDb({ name: 'Sup Six', email: 'sup@p6.local', role: 'SUPERVISOR' });
    worker1 = await createUserInDb({ name: 'Worker 1', email: 'w1@p6.local', role: 'FIELD_WORKER' });
    worker2 = await createUserInDb({ name: 'Worker 2', email: 'w2@p6.local', role: 'FIELD_WORKER' });

    app = createApp({ pool, config });
  });

  afterAll(async () => {
    await pool.end();
  });

  async function seedAssignedJobWithChecklist() {
    const supAuth = await loginAs(app, supervisor.email);
    const created = await request(app)
      .post('/api/jobs')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        title: 'Compressor Valve Audit',
        equipmentId: 'EQ-COMP-6',
        location: 'Plant Bay 6',
        description: 'Inspect primary intake valve',
        priority: 'MEDIUM',
      });
    expect(created.status).toBe(201);
    const jobId = created.body.job.id;

    const assigned = await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 1, assigneeIds: [worker1.id] });
    expect(assigned.status).toBe(200);

    const { rows: chkRows } = await pool.query(
      `INSERT INTO job_checklist_items (job_id, description, sort_order, is_completed, version)
       VALUES
         ($1, 'Isolate pressure line', 1, false, 1),
         ($1, 'Check gasket seal', 2, false, 1)
       RETURNING id, description, sort_order, is_completed, version`,
      [jobId]
    );

    const detail = await request(app)
      .get(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader);
    expect(detail.status).toBe(200);

    return {
      supAuth,
      jobId,
      job: detail.body.job,
      checklistItems: chkRows,
    };
  }

  it('auto-merges disjoint job edits via field_history (priority vs status), converges append-only notes & independent checklist items, and rejects same-field / missing-history edits into durable conflicts', async () => {
    const { supAuth, jobId, checklistItems } = await seedAssignedJobWithChecklist();
    const w1Auth = await loginAs(app, worker1.email);

    // 1. Supervisor updates priority -> CRITICAL (v2 -> v3).
    const patchPriority = await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 2, priority: 'CRITICAL' });
    expect(patchPriority.status).toBe(200);

    // Worker 1 was offline at baseVersion 2 and pushes disjoint UPDATE_STATUS -> IN_PROGRESS + ADD_NOTE.
    const mergeOpId = crypto.randomUUID();
    const noteOpId = crypto.randomUUID();
    const disjointPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        operations: [
          {
            operationId: mergeOpId,
            schemaVersion: 1,
            entityType: 'job',
            entityId: jobId,
            jobId,
            operationType: 'UPDATE_STATUS',
            payload: { status: 'IN_PROGRESS' },
            baseVersion: 2,
            deviceId: 'dev-w1',
          },
          {
            operationId: noteOpId,
            schemaVersion: 1,
            entityType: 'note',
            entityId: crypto.randomUUID(),
            jobId,
            operationType: 'ADD_NOTE',
            payload: { body: 'Field intake reading nominal' },
            baseVersion: 0,
            deviceId: 'dev-w1',
          },
        ],
      });

    expect(disjointPush.status).toBe(200);
    expect(disjointPush.body.results[0]).toMatchObject({
      operationId: mergeOpId,
      outcome: 'APPLIED',
      autoMerged: true,
      resultVersion: 4,
    });
    expect(disjointPush.body.results[1].outcome).toBe('APPLIED');

    // Verify merged job preserved Supervisor priority AND applied Worker status
    const afterMerge = await request(app)
      .get(`/api/jobs/${jobId}`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(afterMerge.body.job.priority).toBe('CRITICAL');
    expect(afterMerge.body.job.status).toBe('IN_PROGRESS');
    expect(afterMerge.body.job.version).toBe(4);
    const { rows: noteRows } = await pool.query('SELECT body FROM notes WHERE job_id = $1', [jobId]);
    expect(noteRows).toHaveLength(1);
    expect(noteRows[0].body).toBe('Field intake reading nominal');

    // 2. Independent checklist items converge cleanly while competing same-item edit conflicts
    const item1 = checklistItems[0];
    const item2 = checklistItems[1];
    const supToggleItem1 = await request(app)
      .post('/api/sync/push')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        operations: [
          {
            operationId: crypto.randomUUID(),
            schemaVersion: 1,
            entityType: 'checklist_item',
            entityId: item1.id,
            jobId,
            operationType: 'UPDATE_CHECKLIST_ITEM',
            payload: { isCompleted: true },
            baseVersion: item1.version,
            deviceId: 'dev-sup',
          },
        ],
      });
    expect(supToggleItem1.status).toBe(200);
    expect(supToggleItem1.body.results[0].outcome).toBe('APPLIED');

    // Worker 1 completes item2 cleanly and tries stale toggle on item1
    const item2OpId = crypto.randomUUID();
    const item1ConflictOpId = crypto.randomUUID();
    const checklistPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        operations: [
          {
            operationId: item2OpId,
            schemaVersion: 1,
            entityType: 'checklist_item',
            entityId: item2.id,
            jobId,
            operationType: 'UPDATE_CHECKLIST_ITEM',
            payload: { isCompleted: true },
            baseVersion: item2.version,
            deviceId: 'dev-w1',
          },
          {
            operationId: item1ConflictOpId,
            schemaVersion: 1,
            entityType: 'checklist_item',
            entityId: item1.id,
            jobId,
            operationType: 'UPDATE_CHECKLIST_ITEM',
            payload: { isCompleted: false },
            baseVersion: item1.version,
            deviceId: 'dev-w1',
          },
        ],
      });

    expect(checklistPush.body.results[0].outcome).toBe('APPLIED');
    expect(checklistPush.body.results[1]).toMatchObject({
      operationId: item1ConflictOpId,
      outcome: 'CONFLICT',
      conflictType: 'SAME_FIELD_CONFLICT',
    });

    // 3. Competing same-field edit on job priority produces SAME_FIELD_CONFLICT with three-way data
    const supPriority2 = await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 4, priority: 'LOW' });
    expect(supPriority2.status).toBe(200);

    const competingPriorityOpId = crypto.randomUUID();
    const competingPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        operations: [
          {
            operationId: competingPriorityOpId,
            schemaVersion: 1,
            entityType: 'job',
            entityId: jobId,
            jobId,
            operationType: 'UPDATE_PRIORITY',
            payload: { priority: 'HIGH' },
            baseVersion: 4,
            deviceId: 'dev-sup',
          },
        ],
      });
    expect(competingPush.body.results[0]).toMatchObject({
      outcome: 'CONFLICT',
      conflictType: 'SAME_FIELD_CONFLICT',
    });

    const conflictDetailRes = await request(app)
      .get(`/api/conflicts/${competingPush.body.results[0].conflictId}`)
      .set('Cookie', supAuth.cookieHeader);
    expect(conflictDetailRes.status).toBe(200);
    expect(conflictDetailRes.body.conflict).toMatchObject({
      fieldName: 'priority',
      serverVersion: 5,
      incomingVersion: 4,
      baseData: expect.objectContaining({ priority: 'CRITICAL', status: 'IN_PROGRESS' }),
      serverData: expect.objectContaining({ priority: 'LOW', version: 5 }),
      incomingData: { priority: 'HIGH' },
    });

    // 4. Missing field_history falls back conservatively to conflict
    await pool.query(
      `DELETE FROM field_history WHERE entity_type = 'job' AND entity_id = $1 AND to_version = 5`,
      [jobId]
    );
    const missingHistOpId = crypto.randomUUID();
    const missingHistPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        operations: [
          {
            operationId: missingHistOpId,
            schemaVersion: 1,
            entityType: 'job',
            entityId: jobId,
            jobId,
            operationType: 'UPDATE_STATUS',
            payload: { status: 'COMPLETED' },
            baseVersion: 4,
            deviceId: 'dev-sup',
          },
        ],
      });
    expect(missingHistPush.body.results[0].outcome).toBe('CONFLICT');
    expect(missingHistPush.body.results[0].conflictType).toBe('STATE_TRANSITION_CONFLICT');
    expect(missingHistPush.body.results[0].reason).toMatch(/unavailable/i);
  });

  it('rejects revoked workers without leaking current serverData and handles DELETE_CONFLICT without resurrection', async () => {
    const { supAuth, jobId } = await seedAssignedJobWithChecklist();
    const w1Auth = await loginAs(app, worker1.email);

    // Capture cursor while assigned
    const bootstrap = await request(app)
      .get('/api/sync/bootstrap')
      .set('Cookie', w1Auth.cookieHeader);
    const cursorBeforeRevoke = bootstrap.body.syncCursor;

    // Supervisor unassigns worker1 (reassigns to worker2) and updates secret description/priority
    const reassign = await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 2, assigneeIds: [worker2.id] });
    expect(reassign.status).toBe(200);

    await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 3, priority: 'CRITICAL', description: 'CONFIDENTIAL SUPERVISOR UPDATE' });

    // Worker 1 tries to push an offline status change while unassigned
    const revokedOpId = crypto.randomUUID();
    const revokedPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        operations: [
          {
            operationId: revokedOpId,
            schemaVersion: 1,
            entityType: 'job',
            entityId: jobId,
            jobId,
            operationType: 'UPDATE_STATUS',
            payload: { status: 'IN_PROGRESS' },
            baseVersion: 2,
            deviceId: 'dev-w1',
          },
        ],
      });
    expect(revokedPush.body.results[0].outcome).toBe('REJECTED_PERMANENT');
    expect(revokedPush.body.results[0].code).toBe('NOT_ASSIGNED_TO_JOB');
    expect(JSON.stringify(revokedPush.body)).not.toContain('CONFIDENTIAL SUPERVISOR UPDATE');

    // Pull for worker1 includes ACCESS_REVOKED and omits post-unassignment job snapshot
    const w1Pull = await request(app)
      .get(`/api/sync/pull?cursor=${cursorBeforeRevoke}`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(w1Pull.status).toBe(200);
    expect(w1Pull.body.snapshots[jobId]).toBeUndefined();
    expect(w1Pull.body.changes.some((c) => c.changeType === 'ACCESS_REVOKED' && c.entityId === jobId)).toBe(true);

    // Worker 2 is assigned at v4; supervisor soft-deletes job (v4 -> v5)
    const w2Auth = await loginAs(app, worker2.email);
    await request(app)
      .delete(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 4 });

    const postDeleteOpId = crypto.randomUUID();
    const deleteConflictPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w2Auth.cookieHeader)
      .set('X-CSRF-Token', w2Auth.csrfToken)
      .send({
        operations: [
          {
            operationId: postDeleteOpId,
            schemaVersion: 1,
            entityType: 'job',
            entityId: jobId,
            jobId,
            operationType: 'UPDATE_STATUS',
            payload: { status: 'IN_PROGRESS' },
            baseVersion: 4,
            deviceId: 'dev-w2',
          },
        ],
      });

    expect(deleteConflictPush.body.results[0]).toMatchObject({
      outcome: 'CONFLICT',
      conflictType: 'DELETE_CONFLICT',
    });
    const deleteConflictId = deleteConflictPush.body.results[0].conflictId;

    // Supervisor CANNOT resurrect via ACCEPT_INCOMING on DELETE_CONFLICT
    const illegalRes = await request(app)
      .post(`/api/conflicts/${deleteConflictId}/resolve`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        expectedServerVersion: 5,
        resolutionOperationId: crypto.randomUUID(),
        resolutionAction: 'ACCEPT_INCOMING',
      });
    expect(illegalRes.status).toBe(422);
    expect(illegalRes.body.error.code).toBe('INVALID_STATE_TRANSITION');

    // Supervisor resolves DELETE_CONFLICT cleanly with ACCEPT_SERVER; job stays soft-deleted
    const okRes = await request(app)
      .post(`/api/conflicts/${deleteConflictId}/resolve`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        expectedServerVersion: 5,
        resolutionOperationId: crypto.randomUUID(),
        resolutionAction: 'ACCEPT_SERVER',
      });
    expect(okRes.status).toBe(200);

    const { rows } = await pool.query('SELECT deleted_at FROM jobs WHERE id = $1', [jobId]);
    expect(rows[0].deleted_at).not.toBeNull();
  });

  it('enforces supervisor-only conflict endpoints, duplicate conflict/resolution idempotency, stale version 409, concurrent resolution locking, original receipt immutability, and pull propagation', async () => {
    const { supAuth, jobId } = await seedAssignedJobWithChecklist();
    const w1Auth = await loginAs(app, worker1.email);

    // Create a competing same-field status conflict (sup: IN_PROGRESS, w1 stale: IN_PROGRESS -> COMPLETED or IN_PROGRESS)
    await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 2, status: 'IN_PROGRESS' });

    const bootstrapCursorRes = await request(app)
      .get('/api/sync/bootstrap')
      .set('Cookie', w1Auth.cookieHeader);
    const cursorBeforeConflict = bootstrapCursorRes.body.syncCursor;

    const conflictingOpId = crypto.randomUUID();
    const pushPayload = {
      operations: [
        {
          operationId: conflictingOpId,
          schemaVersion: 1,
          entityType: 'job',
          entityId: jobId,
          jobId,
          operationType: 'UPDATE_STATUS',
          payload: { status: 'IN_PROGRESS' },
          baseVersion: 2,
          deviceId: 'dev-w1',
        },
      ],
    };

    const firstPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send(pushPayload);
    expect(firstPush.body.results[0].outcome).toBe('CONFLICT');
    const conflictId = firstPush.body.results[0].conflictId;

    // Duplicate push of same operationId returns exact same conflictId and creates zero extra conflict rows
    const dupPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send(pushPayload);
    expect(dupPush.body.results[0]).toMatchObject({
      outcome: 'CONFLICT',
      conflictId,
      duplicate: true,
    });
    const { rows: conflictCount } = await pool.query('SELECT COUNT(*)::int AS c FROM conflicts WHERE operation_id = $1', [
      conflictingOpId,
    ]);
    expect(conflictCount[0].c).toBe(1);

    // Worker cannot list, inspect, or resolve conflicts
    const workerList = await request(app)
      .get('/api/conflicts')
      .set('Cookie', w1Auth.cookieHeader);
    expect(workerList.status).toBe(403);

    const workerResolve = await request(app)
      .post(`/api/conflicts/${conflictId}/resolve`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        expectedServerVersion: 3,
        resolutionOperationId: crypto.randomUUID(),
        resolutionAction: 'ACCEPT_SERVER',
      });
    expect(workerResolve.status).toBe(403);

    // Supervisor gets OPEN conflict list
    const supList = await request(app)
      .get('/api/conflicts?status=OPEN')
      .set('Cookie', supAuth.cookieHeader);
    expect(supList.status).toBe(200);
    expect(supList.body.conflicts).toHaveLength(1);
    expect(supList.body.conflicts[0].id).toBe(conflictId);

    // Stale expectedServerVersion fails with 409 STALE_RESOLUTION_VERSION
    const staleResolve = await request(app)
      .post(`/api/conflicts/${conflictId}/resolve`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        expectedServerVersion: 2,
        resolutionOperationId: crypto.randomUUID(),
        resolutionAction: 'MANUAL_OVERRIDE',
        resolvedValues: { status: 'COMPLETED', priority: 'HIGH' },
      });
    expect(staleResolve.status).toBe(409);
    expect(staleResolve.body.error.code).toBe('STALE_RESOLUTION_VERSION');

    // Concurrent resolution with two different resolutionOperationIds: exactly one wins, loser gets 409 CONFLICT_ALREADY_RESOLVED
    const resOpA = crypto.randomUUID();
    const resOpB = crypto.randomUUID();
    const [raceA, raceB] = await Promise.all([
      request(app)
        .post(`/api/conflicts/${conflictId}/resolve`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({
          expectedServerVersion: 3,
          resolutionOperationId: resOpA,
          resolutionAction: 'MANUAL_OVERRIDE',
          resolvedValues: { status: 'COMPLETED', priority: 'HIGH' },
        }),
      request(app)
        .post(`/api/conflicts/${conflictId}/resolve`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({
          expectedServerVersion: 3,
          resolutionOperationId: resOpB,
          resolutionAction: 'ACCEPT_SERVER',
        }),
    ]);

    const statuses = [raceA.status, raceB.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winnerRes = raceA.status === 200 ? raceA : raceB;
    const loserRes = raceA.status === 409 ? raceA : raceB;
    const winningOpId = raceA.status === 200 ? resOpA : resOpB;
    expect(loserRes.body.error.code).toBe('CONFLICT_ALREADY_RESOLVED');
    expect(winnerRes.body.conflict.status).toBe('RESOLVED');
    expect(winnerRes.body.entity.version).toBe(4);

    // Duplicate replay with winning resolutionOperationId returns 200 duplicate: true and emits zero extra audit rows
    const replayRes = await request(app)
      .post(`/api/conflicts/${conflictId}/resolve`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        expectedServerVersion: 3,
        resolutionOperationId: winningOpId,
        resolutionAction: 'MANUAL_OVERRIDE',
        resolvedValues: { status: 'COMPLETED', priority: 'HIGH' },
      });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.duplicate).toBe(true);

    const { rows: auditRows } = await pool.query(
      `SELECT action, operation_id FROM audit_logs WHERE action = 'CONFLICT_RESOLVED' AND entity_id = $1`,
      [jobId]
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].operation_id).toBe(winningOpId);

    // Original conflicting operations receipt MUST remain untouched (status='CONFLICT', original operationType & payloadHash)
    const { rows: origOpRows } = await pool.query(
      `SELECT status, operation_type, result_version FROM operations WHERE operation_id = $1`,
      [conflictingOpId]
    );
    expect(origOpRows).toEqual([
      { status: 'CONFLICT', operation_type: 'UPDATE_STATUS', result_version: null },
    ]);

    // Worker 1 pull receives resolved snapshot AND resolvedOperations entry for conflictingOpId
    const pullAfterResolve = await request(app)
      .get(`/api/sync/pull?cursor=${cursorBeforeConflict}`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(pullAfterResolve.status).toBe(200);
    expect(pullAfterResolve.body.snapshots[jobId]).toMatchObject({
      version: 4,
      status: 'COMPLETED',
      priority: 'HIGH',
    });
    expect(pullAfterResolve.body.resolvedOperations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          conflictId,
          operationId: conflictingOpId,
          resolutionAction: 'MANUAL_OVERRIDE',
        }),
      ])
    );
  });
});
