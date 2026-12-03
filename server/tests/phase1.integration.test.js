import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { createAuditRepository } from '../src/repositories/auditRepo.js';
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

async function loginAs(app, email, password) {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  const cookies = extractCookies(res.headers['set-cookie']);
  const csrfToken = cookies[CSRF_COOKIE_NAME];
  const cookieHeader = `${AUTH_COOKIE_NAME}=${cookies[AUTH_COOKIE_NAME]}; ${CSRF_COOKIE_NAME}=${csrfToken}`;
  return { res, cookies, csrfToken, cookieHeader };
}

async function createUserInDb({ name, email, password, role }) {
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, email, role`,
    [name, email, hash, role]
  );
  return rows[0];
}

describe('Phase 1 Backend Foundation & Core API (PostgreSQL Integration)', () => {
  let app;
  let adminUser;
  let supervisorUser;
  let worker1;
  let worker2;

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE audit_logs, job_assignments, jobs, users RESTART IDENTITY CASCADE');

    adminUser = await createUserInDb({
      name: 'Admin User',
      email: 'admin@test.local',
      password: 'Password123!',
      role: 'ADMIN',
    });
    supervisorUser = await createUserInDb({
      name: 'Supervisor User',
      email: 'supervisor@test.local',
      password: 'Password123!',
      role: 'SUPERVISOR',
    });
    worker1 = await createUserInDb({
      name: 'Worker One',
      email: 'worker1@test.local',
      password: 'Password123!',
      role: 'FIELD_WORKER',
    });
    worker2 = await createUserInDb({
      name: 'Worker Two',
      email: 'worker2@test.local',
      password: 'Password123!',
      role: 'FIELD_WORKER',
    });

    app = createApp({ pool, config });
  });

  afterAll(async () => {
    await pool.end();
  });

  describe('Health, Readiness, CORS, Body Limits, and Request IDs', () => {
    it('serves /api/health and /api/ready with X-Request-Id', async () => {
      const health = await request(app).get('/api/health');
      expect(health.status).toBe(200);
      expect(health.body.status).toBe('ok');
      expect(health.headers['x-request-id']).toMatch(/^req-/);

      const ready = await request(app).get('/api/ready').set('X-Request-Id', 'trace-123');
      expect(ready.status).toBe(200);
      expect(ready.body.database).toBe('connected');
      expect(ready.headers['x-request-id']).toBe('trace-123');
    });

    it('rejects disallowed CORS origins and allows configured origin', async () => {
      const denied = await request(app).get('/api/health').set('Origin', 'https://evil.example.com');
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('CORS_ORIGIN_DENIED');

      const allowed = await request(app).get('/api/health').set('Origin', config.corsOrigins[0]);
      expect(allowed.status).toBe(200);
      expect(allowed.headers['access-control-allow-origin']).toBe(config.corsOrigins[0]);
      expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    });

    it('rejects oversized JSON request bodies cleanly', async () => {
      const { cookieHeader, csrfToken } = await loginAs(app, supervisorUser.email, 'Password123!');
      const huge = 'x'.repeat(150 * 1024);
      const res = await request(app)
        .post('/api/jobs')
        .set('Cookie', cookieHeader)
        .set('X-CSRF-Token', csrfToken)
        .send({ title: huge, equipmentId: 'EQ-1', location: 'Bay 1' });

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });
  });

  describe('Authentication, Cookies, CSRF, Logout, and Rate Limiting', () => {
    it('supports HttpOnly JWT login, /api/auth/me, CSRF enforcement, and logout', async () => {
      const login = await loginAs(app, worker1.email, 'Password123!');
      expect(login.res.body.user.email).toBe(worker1.email);
      expect(login.res.body.user.passwordHash).toBeUndefined();
      expect(login.res.headers['set-cookie'].some((c) => c.includes('HttpOnly'))).toBe(true);

      const me = await request(app).get('/api/auth/me').set('Cookie', login.cookieHeader);
      expect(me.status).toBe(200);
      expect(me.body.user.id).toBe(worker1.id);

      // Logout without CSRF must fail
      const badLogout = await request(app).post('/api/auth/logout').set('Cookie', login.cookieHeader);
      expect(badLogout.status).toBe(403);
      expect(badLogout.body.error.code).toBe('CSRF_VALIDATION_FAILED');

      // Logout with valid CSRF succeeds and clears cookies
      const logout = await request(app)
        .post('/api/auth/logout')
        .set('Cookie', login.cookieHeader)
        .set('X-CSRF-Token', login.csrfToken);
      expect(logout.status).toBe(204);

      const clearedCookies = extractCookies(logout.headers['set-cookie']);
      expect(clearedCookies[AUTH_COOKIE_NAME]).toBe('');

      // Unauthenticated /me returns 401
      const afterLogout = await request(app).get('/api/auth/me');
      expect(afterLogout.status).toBe(401);
    });

    it('rejects invalid credentials and expired tokens', async () => {
      const badPass = await request(app)
        .post('/api/auth/login')
        .send({ email: worker1.email, password: 'WrongPassword!' });
      expect(badPass.status).toBe(401);
      expect(badPass.body.error.code).toBe('INVALID_CREDENTIALS');

      const expiredToken = jwt.sign(
        { sub: worker1.id, role: worker1.role, csrfToken: 'abc' },
        config.jwtSecret,
        { algorithm: 'HS256', expiresIn: '-10s' }
      );
      const expiredRes = await request(app)
        .get('/api/auth/me')
        .set('Cookie', `${AUTH_COOKIE_NAME}=${expiredToken}`);
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.body.error.code).toBe('TOKEN_INVALID');
    });

    it('rate limits repeated login attempts', async () => {
      const strictApp = createApp({
        pool,
        config: { ...config, loginRateLimitMax: 2, loginRateLimitWindowMs: 60000 },
      });

      await request(strictApp).post('/api/auth/login').send({ email: worker1.email, password: 'bad' });
      await request(strictApp).post('/api/auth/login').send({ email: worker1.email, password: 'bad' });
      const third = await request(strictApp)
        .post('/api/auth/login')
        .send({ email: worker1.email, password: 'bad' });

      expect(third.status).toBe(429);
      expect(third.body.error.code).toBe('RATE_LIMITED');
    });
  });

  describe('RBAC, Admin User Creation, and Role Escalation Prevention', () => {
    it('prevents non-admins from registering users or escalating roles', async () => {
      const supAuth = await loginAs(app, supervisorUser.email, 'Password123!');
      const workerAuth = await loginAs(app, worker1.email, 'Password123!');

      const supAttempt = await request(app)
        .post('/api/auth/register')
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ name: 'Escalated', email: 'esc@test.local', password: 'Password123!', role: 'ADMIN' });
      expect(supAttempt.status).toBe(403);

      const workerAttempt = await request(app)
        .post('/api/auth/register')
        .set('Cookie', workerAuth.cookieHeader)
        .set('X-CSRF-Token', workerAuth.csrfToken)
        .send({ name: 'Escalated', email: 'esc2@test.local', password: 'Password123!', role: 'ADMIN' });
      expect(workerAttempt.status).toBe(403);
    });

    it('allows ADMIN to create users and records audit trail', async () => {
      const adminAuth = await loginAs(app, adminUser.email, 'Password123!');

      const created = await request(app)
        .post('/api/auth/register')
        .set('Cookie', adminAuth.cookieHeader)
        .set('X-CSRF-Token', adminAuth.csrfToken)
        .send({
          name: 'New Technician',
          email: 'newtech@test.local',
          password: 'Password123!',
          role: 'FIELD_WORKER',
        });

      expect(created.status).toBe(201);
      expect(created.body.user.role).toBe('FIELD_WORKER');

      const duplicate = await request(app)
        .post('/api/auth/register')
        .set('Cookie', adminAuth.cookieHeader)
        .set('X-CSRF-Token', adminAuth.csrfToken)
        .send({
          name: 'Duplicate',
          email: 'NEWTECH@test.local',
          password: 'Password123!',
          role: 'FIELD_WORKER',
        });
      expect(duplicate.status).toBe(409);

      const { rows: logs } = await pool.query(
        `SELECT action, entity_type FROM audit_logs WHERE entity_id = $1`,
        [created.body.user.id]
      );
      expect(logs).toEqual([{ action: 'USER_CREATED', entity_type: 'user' }]);
    });
  });

  describe('Jobs, Ownership/Assignment, Lifecycle Transitions, Versioning, Soft Delete, and Audit', () => {
    it('enforces job creation/assignment permissions and cross-worker isolation', async () => {
      const supAuth = await loginAs(app, supervisorUser.email, 'Password123!');
      const w1Auth = await loginAs(app, worker1.email, 'Password123!');
      const w2Auth = await loginAs(app, worker2.email, 'Password123!');

      // Worker cannot create a job
      const workerCreate = await request(app)
        .post('/api/jobs')
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ title: 'Unauthorized', equipmentId: 'EQ-1', location: 'Bay 1' });
      expect(workerCreate.status).toBe(403);

      // Supervisor creates job -> CREATED, v1
      const createRes = await request(app)
        .post('/api/jobs')
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({
          title: 'Pump Seal Inspection',
          description: 'Check thermal drift and seals',
          equipmentId: 'EQ-PMP-01',
          location: 'Station 2',
          priority: 'HIGH',
        });
      expect(createRes.status).toBe(201);
      expect(createRes.body.job.status).toBe('CREATED');
      expect(createRes.body.job.version).toBe(1);
      const jobId = createRes.body.job.id;

      // Worker cannot assign workers
      const workerAssign = await request(app)
        .patch(`/api/jobs/${jobId}/assign`)
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ expectedVersion: 1, assigneeIds: [worker1.id] });
      expect(workerAssign.status).toBe(403);

      // Supervisor assigns worker1 -> ASSIGNED, v2
      const assignRes = await request(app)
        .patch(`/api/jobs/${jobId}/assign`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 1, assigneeIds: [worker1.id] });
      expect(assignRes.status).toBe(200);
      expect(assignRes.body.job.status).toBe('ASSIGNED');
      expect(assignRes.body.job.version).toBe(2);
      expect(assignRes.body.job.assignees).toHaveLength(1);

      // Worker1 can list & read assigned job
      const w1List = await request(app).get('/api/jobs').set('Cookie', w1Auth.cookieHeader);
      expect(w1List.status).toBe(200);
      expect(w1List.body.jobs).toHaveLength(1);

      const w1Get = await request(app).get(`/api/jobs/${jobId}`).set('Cookie', w1Auth.cookieHeader);
      expect(w1Get.status).toBe(200);

      // Worker2 (not assigned) cannot list, read, or mutate worker1's job
      const w2List = await request(app).get('/api/jobs').set('Cookie', w2Auth.cookieHeader);
      expect(w2List.status).toBe(200);
      expect(w2List.body.jobs).toHaveLength(0);

      const w2Get = await request(app).get(`/api/jobs/${jobId}`).set('Cookie', w2Auth.cookieHeader);
      expect(w2Get.status).toBe(403);
      expect(w2Get.body.error.code).toBe('NOT_ASSIGNED_TO_JOB');

      const w2Patch = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', w2Auth.cookieHeader)
        .set('X-CSRF-Token', w2Auth.csrfToken)
        .send({ expectedVersion: 2, status: 'IN_PROGRESS' });
      expect(w2Patch.status).toBe(403);
    });

    it('enforces valid state transitions, expectedVersion, stale version conflicts, and worker field restrictions', async () => {
      const supAuth = await loginAs(app, supervisorUser.email, 'Password123!');
      const w1Auth = await loginAs(app, worker1.email, 'Password123!');

      const created = await request(app)
        .post('/api/jobs')
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ title: 'Compressor Check', equipmentId: 'EQ-CMP-9', location: 'Bay 9' });
      const jobId = created.body.job.id;

      // Invalid transition CREATED -> IN_PROGRESS
      const jumpInvalid = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 1, status: 'IN_PROGRESS' });
      expect(jumpInvalid.status).toBe(422);
      expect(jumpInvalid.body.error.code).toBe('INVALID_STATE_TRANSITION');

      // Assign worker1 -> v2, ASSIGNED
      await request(app)
        .patch(`/api/jobs/${jobId}/assign`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 1, assigneeIds: [worker1.id] });

      // Missing expectedVersion -> 400
      const missingVer = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ status: 'IN_PROGRESS' });
      expect(missingVer.status).toBe(400);

      // Worker cannot alter priority
      const workerPriority = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ expectedVersion: 2, priority: 'CRITICAL' });
      expect(workerPriority.status).toBe(403);
      expect(workerPriority.body.error.code).toBe('RESTRICTED_JOB_FIELDS');

      // Worker cannot jump ASSIGNED -> COMPLETED
      const skipInProgress = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ expectedVersion: 2, status: 'COMPLETED' });
      expect(skipInProgress.status).toBe(422);

      // Worker starts job: ASSIGNED -> IN_PROGRESS (v2 -> v3)
      const startRes = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ expectedVersion: 2, status: 'IN_PROGRESS' });
      expect(startRes.status).toBe(200);
      expect(startRes.body.job.version).toBe(3);

      // Stale version (expectedVersion: 2) -> 409 VERSION_CONFLICT
      const staleRes = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 2, priority: 'CRITICAL' });
      expect(staleRes.status).toBe(409);
      expect(staleRes.body.error.code).toBe('VERSION_CONFLICT');
      expect(staleRes.body.error.details[0].currentVersion).toBe(3);

      // Worker completes job: IN_PROGRESS -> COMPLETED (v3 -> v4)
      const completeRes = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ expectedVersion: 3, status: 'COMPLETED' });
      expect(completeRes.status).toBe(200);
      expect(completeRes.body.job.version).toBe(4);

      // Worker cannot reopen COMPLETED -> IN_PROGRESS
      const workerReopen = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ expectedVersion: 4, status: 'IN_PROGRESS' });
      expect(workerReopen.status).toBe(403);
      expect(workerReopen.body.error.code).toBe('REOPEN_REQUIRES_SUPERVISOR');

      // Supervisor can reopen COMPLETED -> IN_PROGRESS (v4 -> v5)
      const supReopen = await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 4, status: 'IN_PROGRESS' });
      expect(supReopen.status).toBe(200);
      expect(supReopen.body.job.version).toBe(5);
    });

    it('soft-deletes jobs transactionally, increments version, deactivates assignments, and writes audit logs', async () => {
      const supAuth = await loginAs(app, supervisorUser.email, 'Password123!');
      const w1Auth = await loginAs(app, worker1.email, 'Password123!');

      const created = await request(app)
        .post('/api/jobs')
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ title: 'Decommissioned Boiler', equipmentId: 'EQ-BLR-7', location: 'Basement' });
      const jobId = created.body.job.id;

      await request(app)
        .patch(`/api/jobs/${jobId}/assign`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 1, assigneeIds: [worker1.id] });

      // Worker cannot delete
      const workerDelete = await request(app)
        .delete(`/api/jobs/${jobId}`)
        .set('Cookie', w1Auth.cookieHeader)
        .set('X-CSRF-Token', w1Auth.csrfToken)
        .send({ expectedVersion: 2 });
      expect(workerDelete.status).toBe(403);

      // Stale version delete rejected
      const staleDelete = await request(app)
        .delete(`/api/jobs/${jobId}`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 1 });
      expect(staleDelete.status).toBe(409);

      // Valid soft delete -> v3
      const delRes = await request(app)
        .delete(`/api/jobs/${jobId}`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 2 });
      expect(delRes.status).toBe(200);
      expect(delRes.body.deleted).toBe(true);
      expect(delRes.body.version).toBe(3);

      // Excluded from reads
      const getDeleted = await request(app).get(`/api/jobs/${jobId}`).set('Cookie', supAuth.cookieHeader);
      expect(getDeleted.status).toBe(404);

      const listDeleted = await request(app).get('/api/jobs').set('Cookie', supAuth.cookieHeader);
      expect(listDeleted.body.jobs).toHaveLength(0);

      // Row still exists in DB with deleted_at tombstone and inactive assignments
      const { rows: dbJobs } = await pool.query(
        'SELECT version, deleted_at, deleted_by FROM jobs WHERE id = $1',
        [jobId]
      );
      expect(dbJobs).toHaveLength(1);
      expect(dbJobs[0].version).toBe(3);
      expect(dbJobs[0].deleted_at).not.toBeNull();
      expect(dbJobs[0].deleted_by).toBe(supervisorUser.id);

      const { rows: activeAssigns } = await pool.query(
        'SELECT * FROM job_assignments WHERE job_id = $1 AND is_active = true',
        [jobId]
      );
      expect(activeAssigns).toHaveLength(0);

      const { rows: audits } = await pool.query(
        'SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at ASC',
        [jobId]
      );
      expect(audits.map((a) => a.action)).toEqual(['JOB_CREATED', 'JOB_ASSIGNED', 'JOB_SOFT_DELETED']);
    });

    it('rolls back job mutation completely if audit log insertion fails inside transaction', async () => {
      const supAuth = await loginAs(app, supervisorUser.email, 'Password123!');
      const created = await request(app)
        .post('/api/jobs')
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ title: 'Rollback Test Job', equipmentId: 'EQ-RB-1', location: 'Bay 5', priority: 'LOW' });
      const jobId = created.body.job.id;

      const realAuditRepo = createAuditRepository(pool);
      const failingAuditApp = createApp({
        pool,
        config,
        overrides: {
          auditRepo: {
            async insert(entry, client) {
              if (entry.action === 'JOB_UPDATED') {
                throw new Error('Simulated audit log write failure');
              }
              return realAuditRepo.insert(entry, client);
            },
          },
        },
      });

      const failedUpdate = await request(failingAuditApp)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 1, priority: 'CRITICAL' });

      expect(failedUpdate.status).toBe(500);

      // Verify PostgreSQL rolled back job priority and version cleanly
      const { rows: dbJobs } = await pool.query('SELECT priority, version FROM jobs WHERE id = $1', [jobId]);
      expect(dbJobs[0]).toEqual({ priority: 'LOW', version: 1 });

      const { rows: audits } = await pool.query(
        'SELECT action FROM audit_logs WHERE entity_id = $1',
        [jobId]
      );
      expect(audits.map((a) => a.action)).toEqual(['JOB_CREATED']);
    });
  });
});
