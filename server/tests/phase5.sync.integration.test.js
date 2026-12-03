import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { createChangeFeedRepository } from '../src/repositories/changeFeedRepo.js';
import { createJobRepository } from '../src/repositories/jobRepo.js';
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

describe('Phase 5 Bidirectional Sync Engine & Idempotency (PostgreSQL Integration)', () => {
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

    supervisor = await createUserInDb({ name: 'Sup', email: 'sup@p5.local', role: 'SUPERVISOR' });
    worker1 = await createUserInDb({ name: 'Worker 1', email: 'w1@p5.local', role: 'FIELD_WORKER' });
    worker2 = await createUserInDb({ name: 'Worker 2', email: 'w2@p5.local', role: 'FIELD_WORKER' });

    app = createApp({ pool, config });
  });

  afterAll(async () => {
    await pool.end();
  });

  async function seedAssignedJob() {
    const supAuth = await loginAs(app, supervisor.email);
    const created = await request(app)
      .post('/api/jobs')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        title: 'Sync Turbine Check',
        equipmentId: 'EQ-SYNC-1',
        location: 'Bay 3',
        priority: 'MEDIUM',
      });
    const jobId = created.body.job.id;

    await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 1, assigneeIds: [worker1.id] });

    const { rows: chkRows } = await pool.query(
      `INSERT INTO job_checklist_items (job_id, description, sort_order, is_completed, version)
       VALUES ($1, 'Check bearing temp', 1, false, 1)
       RETURNING id`,
      [jobId]
    );

    return { jobId, checklistItemId: chkRows[0].id, supAuth };
  }

  it('provides consistent bootstrap cursor, enforces batch limits, and handles lost-ACK idempotent replay with zero duplicate side effects', async () => {
    const { jobId, checklistItemId } = await seedAssignedJob();
    const w1Auth = await loginAs(app, worker1.email);

    const boot = await request(app).get('/api/sync/bootstrap').set('Cookie', w1Auth.cookieHeader);
    expect(boot.status).toBe(200);
    expect(boot.body.syncCursor).toBeGreaterThan(0);
    expect(boot.body.jobs).toHaveLength(1);
    expect(boot.body.jobs[0].checklistItems).toHaveLength(1);

    // Reject oversized batches (> 25)
    const oversized = Array.from({ length: 26 }, () => ({ operationId: crypto.randomUUID() }));
    const tooMany = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operations: oversized });
    expect(tooMany.status).toBe(400);

    // Submit status, checklist, and note operations
    const opStatusId = crypto.randomUUID();
    const opChkId = crypto.randomUUID();
    const opNoteId = crypto.randomUUID();
    const noteEntityId = crypto.randomUUID();

    const batch = [
      {
        operationId: opStatusId,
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
        operationId: opChkId,
        schemaVersion: 1,
        entityType: 'checklist_item',
        entityId: checklistItemId,
        jobId,
        operationType: 'UPDATE_CHECKLIST_ITEM',
        payload: { jobId, isCompleted: true },
        baseVersion: 1,
        deviceId: 'dev-w1',
      },
      {
        operationId: opNoteId,
        schemaVersion: 1,
        entityType: 'note',
        entityId: noteEntityId,
        jobId,
        operationType: 'ADD_NOTE',
        payload: { jobId, clientNoteId: noteEntityId, body: 'Bearing temp 62C.' },
        baseVersion: 2,
        deviceId: 'dev-w1',
      },
    ];

    const push1 = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operations: batch });

    expect(push1.status).toBe(200);
    expect(push1.body.results.map((r) => ({ outcome: r.outcome, dup: r.duplicate, ver: r.resultVersion }))).toEqual([
      { outcome: 'APPLIED', dup: false, ver: 3 },
      { outcome: 'APPLIED', dup: false, ver: 2 },
      { outcome: 'APPLIED', dup: false, ver: 1 },
    ]);

    // Simulate lost ACK: client replays exact same batch
    const push2 = await request(app)
      .post('/api/sync')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operations: batch });

    expect(push2.status).toBe(200);
    expect(push2.body.results.map((r) => ({ outcome: r.outcome, dup: r.duplicate, ver: r.resultVersion }))).toEqual([
      { outcome: 'APPLIED', dup: true, ver: 3 },
      { outcome: 'APPLIED', dup: true, ver: 2 },
      { outcome: 'APPLIED', dup: true, ver: 1 },
    ]);

    // Verify ZERO duplicate domain mutations, notes, or audit logs
    const { rows: dbJobs } = await pool.query('SELECT version, status FROM jobs WHERE id = $1', [jobId]);
    expect(dbJobs[0]).toEqual({ version: 3, status: 'IN_PROGRESS' });

    const { rows: dbNotes } = await pool.query('SELECT id FROM notes WHERE job_id = $1', [jobId]);
    expect(dbNotes).toHaveLength(1);

    const { rows: opAudits } = await pool.query(
      `SELECT id FROM audit_logs WHERE operation_id = $1`,
      [opStatusId]
    );
    expect(opAudits).toHaveLength(1);
  });

  it('serializes concurrent duplicate operationId claims without check-then-insert race and rejects payload/actor reuse', async () => {
    const { jobId } = await seedAssignedJob();
    const w1Auth = await loginAs(app, worker1.email);
    const w2Auth = await loginAs(app, worker2.email);

    const sharedOpId = crypto.randomUUID();
    const envelope = {
      operationId: sharedOpId,
      schemaVersion: 1,
      entityType: 'job',
      entityId: jobId,
      jobId,
      operationType: 'UPDATE_STATUS',
      payload: { status: 'IN_PROGRESS' },
      baseVersion: 2,
      deviceId: 'dev-concurrent',
    };

    // Fire 4 concurrent identical submissions simultaneously
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        request(app)
          .post('/api/sync/push')
          .set('Cookie', w1Auth.cookieHeader)
          .set('X-CSRF-Token', w1Auth.csrfToken)
          .send({ operations: [envelope] })
      )
    );

    expect(responses.every((r) => r.status === 200)).toBe(true);
    const outcomes = responses.map((r) => r.body.results[0]);
    expect(outcomes.every((o) => o.outcome === 'APPLIED' && o.resultVersion === 3)).toBe(true);
    expect(outcomes.filter((o) => o.duplicate === false)).toHaveLength(1);
    expect(outcomes.filter((o) => o.duplicate === true)).toHaveLength(3);

    // Same operationId with modified payload -> REJECTED_PERMANENT
    const tamperedPayload = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        operations: [{ ...envelope, payload: { status: 'COMPLETED' } }],
      });
    expect(tamperedPayload.body.results[0].outcome).toBe('REJECTED_PERMANENT');
    expect(tamperedPayload.body.results[0].code).toBe('OPERATION_ID_PAYLOAD_MISMATCH');

    // Same operationId submitted by a different actor -> REJECTED_PERMANENT
    const wrongActor = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w2Auth.cookieHeader)
      .set('X-CSRF-Token', w2Auth.csrfToken)
      .send({ operations: [envelope] });
    expect(wrongActor.body.results[0].outcome).toBe('REJECTED_PERMANENT');
    expect(wrongActor.body.results[0].code).toBe('OPERATION_ID_ACTOR_MISMATCH');
  });

  it('creates durable conflict records on stale versions/deletes, blocks failed predecessors, and rejects unassigned workers', async () => {
    const { jobId, supAuth } = await seedAssignedJob();
    const w1Auth = await loginAs(app, worker1.email);
    const w2Auth = await loginAs(app, worker2.email);

    // Unassigned worker2 cannot push updates to worker1's job
    const unauthorizedOpId = crypto.randomUUID();
    const unauthRes = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w2Auth.cookieHeader)
      .set('X-CSRF-Token', w2Auth.csrfToken)
      .send({
        operations: [
          {
            operationId: unauthorizedOpId,
            schemaVersion: 1,
            entityType: 'job',
            entityId: jobId,
            jobId,
            operationType: 'UPDATE_STATUS',
            payload: { status: 'IN_PROGRESS' },
            baseVersion: 2,
            deviceId: 'dev-w2',
          },
        ],
      });
    expect(unauthRes.body.results[0].outcome).toBe('REJECTED_PERMANENT');
    expect(unauthRes.body.results[0].code).toBe('NOT_ASSIGNED_TO_JOB');

    // Supervisor advances job version 2 -> 3 online
    // Supervisor moves job to IN_PROGRESS (v2 -> v3) to trigger same-field conflict with Worker 1
    await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 2, status: 'IN_PROGRESS' });

    // Worker1 pushes stale baseVersion 2 + dependent op referencing it
    const staleOpId = crypto.randomUUID();
    const dependentOpId = crypto.randomUUID();
    const conflictPush = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        operations: [
          {
            operationId: staleOpId,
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
            operationId: dependentOpId,
            schemaVersion: 1,
            entityType: 'job',
            entityId: jobId,
            jobId,
            operationType: 'UPDATE_STATUS',
            payload: { status: 'COMPLETED' },
            baseVersion: 3,
            predecessorOperationId: staleOpId,
            deviceId: 'dev-w1',
          },
        ],
      });

    expect(conflictPush.body.results[0].outcome).toBe('CONFLICT');
    expect(conflictPush.body.results[0].conflictId).toBeTruthy();
    expect(conflictPush.body.results[1].outcome).toBe('REJECTED_PERMANENT');
    expect(conflictPush.body.results[1].code).toBe('PREDECESSOR_NOT_APPLIED');

    const { rows: conflicts } = await pool.query('SELECT conflict_type, status FROM conflicts WHERE job_id = $1', [jobId]);
    expect(conflicts).toEqual([{ conflict_type: 'STATE_TRANSITION_CONFLICT', status: 'OPEN' }]);

    // Supervisor soft-deletes job (v3 -> v4); offline op creates DELETE_CONFLICT without resurrection
    await request(app)
      .delete(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 3 });

    const postDeleteOpId = crypto.randomUUID();
    const delConflict = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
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
            baseVersion: 3,
            deviceId: 'dev-w1',
          },
        ],
      });
    expect(delConflict.body.results[0].outcome).toBe('CONFLICT');
    expect(delConflict.body.results[0].conflictType).toBe('DELETE_CONFLICT');

    const { rows: deletedJobCheck } = await pool.query('SELECT deleted_at FROM jobs WHERE id = $1', [jobId]);
    expect(deletedJobCheck[0].deleted_at).not.toBeNull();
  });

  it('paginates pull changes with commit-safe cursors, hydrates snapshots, handles revocation, and flags cursor expiration', async () => {
    const { jobId, supAuth } = await seedAssignedJob();
    const w1Auth = await loginAs(app, worker1.email);

    // Generate multiple feed updates
    await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 2, priority: 'HIGH' });
    await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 3, location: 'Bay 99' });

    // Paginate pull with limit=1
    const page1 = await request(app).get('/api/sync/pull?cursor=0&limit=1').set('Cookie', w1Auth.cookieHeader);
    expect(page1.status).toBe(200);
    expect(page1.body.changes).toHaveLength(1);
    expect(page1.body.hasMore).toBe(true);

    const page2 = await request(app)
      .get(`/api/sync/pull?cursor=${page1.body.nextCursor}&limit=10`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(page2.status).toBe(200);
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.snapshots[jobId].location).toBe('Bay 99');

    // Unassign worker1 -> next pull returns ACCESS_REVOKED and no snapshot
    await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 4, assigneeIds: [] });

    const revokePull = await request(app)
      .get(`/api/sync/pull?cursor=${page2.body.nextCursor}&limit=10`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(revokePull.body.changes.map((c) => c.changeType)).toEqual(['ACCESS_REVOKED']);
    expect(revokePull.body.snapshots).toEqual({});

    // Expire cursor floor -> requiresRebootstrap
    const changeFeedRepo = createChangeFeedRepository(pool);
    await changeFeedRepo.advanceRetentionFloor(revokePull.body.nextCursor);

    const expiredPull = await request(app)
      .get('/api/sync/pull?cursor=0&limit=10')
      .set('Cookie', w1Auth.cookieHeader);
    expect(expiredPull.body.requiresRebootstrap).toBe(true);
  });

  it('does not record transient infrastructure failures as terminal operation outcomes', async () => {
    const { jobId } = await seedAssignedJob();
    const w1Auth = await loginAs(app, worker1.email);

    const realJobRepo = createJobRepository(pool);
    const flakyApp = createApp({
      pool,
      config,
      overrides: {
        jobRepo: {
          ...realJobRepo,
          async updateWithVersion() {
            throw new Error('Transient DB connection drop');
          },
        },
      },
    });

    const opId = crypto.randomUUID();
    const failedRes = await request(flakyApp)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        operations: [
          {
            operationId: opId,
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

    expect(failedRes.status).toBe(500);
    expect(failedRes.body.error.retryable).toBe(true);

    // Must NOT exist in operations table so retry succeeds on healthy app
    const { rows: opRows } = await pool.query('SELECT * FROM operations WHERE operation_id = $1', [opId]);
    expect(opRows).toHaveLength(0);

    const retryOk = await request(app)
      .post('/api/sync/push')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        operations: [
          {
            operationId: opId,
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
    expect(retryOk.status).toBe(200);
    expect(retryOk.body.results[0].outcome).toBe('APPLIED');
  });
});
