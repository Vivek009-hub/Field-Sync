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

describe('Phase 9 Admin User Management & Supervisor Worker Directory API', () => {
  let app;
  let admin;
  let supervisor;
  let worker1;

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE TABLE audit_logs, job_assignments, jobs, users RESTART IDENTITY CASCADE`
    );
    admin = await createUserInDb({ name: 'Admin Nine', email: 'admin@p9.local', role: 'ADMIN' });
    supervisor = await createUserInDb({ name: 'Sup Nine', email: 'sup@p9.local', role: 'SUPERVISOR' });
    worker1 = await createUserInDb({ name: 'Worker Nine', email: 'w1@p9.local', role: 'FIELD_WORKER' });
    app = createApp({ pool, config });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('scopes user listing by role and enforces admin-only role/status updates with audit logs and self-deactivation protection', async () => {
    const adminAuth = await loginAs(app, admin.email);
    const supAuth = await loginAs(app, supervisor.email);
    const w1Auth = await loginAs(app, worker1.email);

    // Worker cannot list users
    const wList = await request(app).get('/api/auth/users').set('Cookie', w1Auth.cookieHeader);
    expect(wList.status).toBe(403);

    // Supervisor sees only active FIELD_WORKER accounts
    const sList = await request(app).get('/api/auth/users').set('Cookie', supAuth.cookieHeader);
    expect(sList.status).toBe(200);
    expect(sList.body.users).toHaveLength(1);
    expect(sList.body.users[0].role).toBe('FIELD_WORKER');

    // Supervisor cannot update user role
    const supPatch = await request(app)
      .patch(`/api/auth/users/${worker1.id}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ role: 'SUPERVISOR' });
    expect(supPatch.status).toBe(403);

    // Admin cannot deactivate themselves
    const selfDeactivate = await request(app)
      .patch(`/api/auth/users/${admin.id}`)
      .set('Cookie', adminAuth.cookieHeader)
      .set('X-CSRF-Token', adminAuth.csrfToken)
      .send({ isActive: false });
    expect(selfDeactivate.status).toBe(400);

    // Admin promotes worker1 -> SUPERVISOR and logs USER_UPDATED
    const promote = await request(app)
      .patch(`/api/auth/users/${worker1.id}`)
      .set('Cookie', adminAuth.cookieHeader)
      .set('X-CSRF-Token', adminAuth.csrfToken)
      .send({ role: 'SUPERVISOR' });
    expect(promote.status).toBe(200);
    expect(promote.body.user.role).toBe('SUPERVISOR');

    const { rows: logs } = await pool.query(
      `SELECT action, new_data FROM audit_logs WHERE entity_id = $1 AND action = 'USER_UPDATED'`,
      [worker1.id]
    );
    expect(logs).toHaveLength(1);
    expect(logs[0].new_data.role).toBe('SUPERVISOR');
  });
});
