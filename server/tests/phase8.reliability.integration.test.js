import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { AUTH_COOKIE_NAME, CSRF_COOKIE_NAME } from '../src/middleware/auth.js';
import {
  createFaultController,
  createSeededRng,
} from '../src/middleware/faultInjection.js';
import { createChangeFeedRepository } from '../src/repositories/changeFeedRepo.js';

const baseConfig = loadConfig({ NODE_ENV: 'test' });
const pool = createPool(baseConfig.databaseUrl);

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

function summarizeLatency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  return {
    count: sorted.length,
    p50Ms: Number(pick(0.5).toFixed(2)),
    p95Ms: Number(pick(0.95).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

describe('Phase 8 Server Reliability, Fault Matrix, Seeded Chaos & Benchmarks (PostgreSQL)', () => {
  let app;
  let config;
  let faultController;
  let supervisor;
  let worker1;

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

    supervisor = await createUserInDb({ name: 'Sup Rel', email: 'sup@rel.local', role: 'SUPERVISOR' });
    worker1 = await createUserInDb({ name: 'Worker Rel', email: 'w1@rel.local', role: 'FIELD_WORKER' });

    faultController = createFaultController({ seed: 20261203 });
    config = loadConfig({
      NODE_ENV: 'test',
      ENABLE_FAULT_INJECTION: 'true',
    });
    app = createApp({ pool, config, overrides: { faultController } });
  });

  afterAll(async () => {
    await pool.end();
  });

  async function seedJobWithChecklist() {
    const supAuth = await loginAs(app, supervisor.email);
    const created = await request(app)
      .post('/api/jobs')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({
        title: 'Reliability Pump Audit',
        equipmentId: 'EQ-REL-8',
        location: 'Sector 8',
        priority: 'MEDIUM',
      });
    expect(created.status).toBe(201);
    const jobId = created.body.job.id;

    await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 1, assigneeIds: [worker1.id] });

    const { rows: chkRows } = await pool.query(
      `INSERT INTO job_checklist_items (job_id, description, sort_order, is_completed, version)
       VALUES
         ($1, 'Inspect intake flange', 1, false, 1),
         ($1, 'Check oil seal', 2, false, 1),
         ($1, 'Verify relief pressure', 3, false, 1)
       RETURNING id, version`,
      [jobId]
    );

    return { supAuth, jobId, checklistItems: chkRows };
  }

  it('hard-blocks fault injection in production config and middleware', async () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        ENABLE_FAULT_INJECTION: 'true',
        COOKIE_SECURE: 'true',
      })
    ).toThrow(/cannot be enabled in production/i);

    const prodConfig = loadConfig({
      NODE_ENV: 'production',
      ENABLE_FAULT_INJECTION: 'false',
      COOKIE_SECURE: 'true',
    });
    const prodApp = createApp({ pool, config: prodConfig });

    // Even if attacker/test sends X-FieldSync-Fault header in production, middleware is inert
    const res = await request(prodApp)
      .get('/api/health')
      .set('X-FieldSync-Fault', JSON.stringify({ mode: 'HTTP_503' }));
    expect(res.status).toBe(200);
  });

  it('survives repeated 503/429, TCP drop after DB commit, concurrent duplicate burst, clock skew, and cursor expiration', async () => {
    const { supAuth, jobId } = await seedJobWithChecklist();
    const w1Auth = await loginAs(app, worker1.email);

    // Mount real HTTP listener for true TCP socket drop testing
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Repeated 503 (x2) and 429 Retry-After (x1) leave zero database side effects
      faultController.addRule({ method: 'POST', pathPrefix: '/api/sync/push', mode: 'HTTP_503', remaining: 2 });
      faultController.addRule({ method: 'POST', pathPrefix: '/api/sync/push', mode: 'HTTP_429', retryAfterSec: 1, remaining: 1 });

      const batchOps = [
        {
          operationId: crypto.randomUUID(),
          schemaVersion: 1,
          entityType: 'job',
          entityId: jobId,
          jobId,
          operationType: 'UPDATE_STATUS',
          payload: { status: 'IN_PROGRESS' },
          baseVersion: 2,
          createdAt: new Date(Date.now() - 4 * 3600 * 1000).toISOString(), // -4h clock skew
          deviceId: 'dev-skew-past',
        },
        ...Array.from({ length: 4 }, (_, idx) => ({
          operationId: crypto.randomUUID(),
          schemaVersion: 1,
          entityType: 'note',
          entityId: crypto.randomUUID(),
          jobId,
          operationType: 'ADD_NOTE',
          payload: { body: `Fault batch note #${idx + 1}` },
          baseVersion: 0,
          createdAt: new Date(Date.now() + 5 * 3600 * 1000).toISOString(), // +5h clock skew
          deviceId: 'dev-skew-future',
        })),
      ];

      for (let i = 0; i < 2; i += 1) {
        const res503 = await fetch(`${baseUrl}/api/sync/push`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: w1Auth.cookieHeader,
            'X-CSRF-Token': w1Auth.csrfToken,
          },
          body: JSON.stringify({ operations: batchOps }),
        });
        expect(res503.status).toBe(503);
      }

      const res429 = await fetch(`${baseUrl}/api/sync/push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: w1Auth.cookieHeader,
          'X-CSRF-Token': w1Auth.csrfToken,
        },
        body: JSON.stringify({ operations: batchOps }),
      });
      expect(res429.status).toBe(429);
      expect(res429.headers.get('retry-after')).toBe('1');

      const { rows: opsDuringErrors } = await pool.query('SELECT COUNT(*)::int AS c FROM operations');
      expect(opsDuringErrors[0].c).toBe(0);

      // 2. Inject DROP_AFTER_COMMIT: server commits all 5 ops in PostgreSQL, then destroys TCP socket before response!
      faultController.addRule({
        method: 'POST',
        pathPrefix: '/api/sync/push',
        mode: 'DROP_AFTER_COMMIT',
        remaining: 1,
      });

      await expect(
        fetch(`${baseUrl}/api/sync/push`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: w1Auth.cookieHeader,
            'X-CSRF-Token': w1Auth.csrfToken,
          },
          body: JSON.stringify({ operations: batchOps }),
        })
      ).rejects.toThrow();

      // Verify PostgreSQL actually committed all 5 ops before socket drop
      const { rows: committedNotes } = await pool.query('SELECT COUNT(*)::int AS c FROM notes WHERE job_id = $1', [
        jobId,
      ]);
      expect(committedNotes[0].c).toBe(4);

      // 3. Client retries the exact same 5 operations concurrently (lost-ACK replay + concurrent burst)
      const [replayA, replayB] = await Promise.all([
        fetch(`${baseUrl}/api/sync/push`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: w1Auth.cookieHeader,
            'X-CSRF-Token': w1Auth.csrfToken,
          },
          body: JSON.stringify({ operations: batchOps }),
        }),
        fetch(`${baseUrl}/api/sync/push`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: w1Auth.cookieHeader,
            'X-CSRF-Token': w1Auth.csrfToken,
          },
          body: JSON.stringify({ operations: batchOps }),
        }),
      ]);

      expect(replayA.status).toBe(200);
      expect(replayB.status).toBe(200);
      const bodyA = await replayA.json();
      expect(bodyA.results.every((r) => r.outcome === 'APPLIED' && r.duplicate === true)).toBe(true);

      // Zero duplicate notes or receipts
      const { rows: afterReplayNotes } = await pool.query('SELECT COUNT(*)::int AS c FROM notes WHERE job_id = $1', [
        jobId,
      ]);
      const { rows: opReceiptCount } = await pool.query('SELECT COUNT(*)::int AS c FROM operations');
      expect(afterReplayNotes[0].c).toBe(4);
      expect(opReceiptCount[0].c).toBe(5);

      // 4. Clock-skew resistance: future-clock stale edit CANNOT silently overwrite earlier server change
      await request(app)
        .patch(`/api/jobs/${jobId}`)
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({ expectedVersion: 3, priority: 'HIGH' });

      const skewedPush = await request(app)
        .post('/api/sync/push')
        .set('Cookie', supAuth.cookieHeader)
        .set('X-CSRF-Token', supAuth.csrfToken)
        .send({
          operations: [
            {
              operationId: crypto.randomUUID(),
              schemaVersion: 1,
              entityType: 'job',
              entityId: jobId,
              jobId,
              operationType: 'UPDATE_PRIORITY',
              payload: { priority: 'LOW' },
              baseVersion: 3,
              createdAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(), // +24h future clock
              deviceId: 'dev-skew-win-attempt',
            },
          ],
        });
      expect(skewedPush.body.results[0].outcome).toBe('CONFLICT');
      expect(skewedPush.body.results[0].conflictType).toBe('SAME_FIELD_CONFLICT');

      // 5. Cursor expiration recovery triggers requiresRebootstrap -> bootstrap restores current state
      const feedRepo = createChangeFeedRepository(pool);
      const { rows: curRows } = await pool.query('SELECT last_seq FROM sync_cursor_state WHERE id = 1');
      await feedRepo.advanceRetentionFloor(Number(curRows[0].last_seq), pool);

      const expiredPull = await request(app)
        .get('/api/sync/pull?cursor=1')
        .set('Cookie', w1Auth.cookieHeader);
      expect(expiredPull.status).toBe(200);
      expect(expiredPull.body.requiresRebootstrap).toBe(true);

      const reboot = await request(app)
        .get('/api/sync/bootstrap')
        .set('Cookie', w1Auth.cookieHeader);
      expect(reboot.status).toBe(200);
      expect(reboot.body.jobs[0].priority).toBe('HIGH');
      expect(reboot.body.jobs[0].notes).toHaveLength(4);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('executes seeded randomized operation/retry chaos sequence + 50-op PostgreSQL throughput benchmark with zero duplicate side effects', async () => {
    const { supAuth, jobId, checklistItems } = await seedJobWithChecklist();
    const w1Auth = await loginAs(app, worker1.email);

    const rng = createSeededRng(20261203);
    const GENERATED_OPS = 50;
    const generatedOps = [];
    const expectedNoteIds = new Set();

    // Generate 50 reproducible operations: append-only notes + checklist toggles
    for (let i = 0; i < GENERATED_OPS; i += 1) {
      if (i % 4 === 0) {
        const targetItem = checklistItems[i % checklistItems.length];
        generatedOps.push({
          operationId: crypto.randomUUID(),
          schemaVersion: 1,
          entityType: 'checklist_item',
          entityId: targetItem.id,
          jobId,
          operationType: 'UPDATE_CHECKLIST_ITEM',
          payload: { isCompleted: rng() > 0.4 },
          baseVersion: 1, // Deliberately stale on repeats to test mixed APPLIED + CONFLICT
          deviceId: 'dev-chaos',
        });
      } else {
        const noteId = crypto.randomUUID();
        expectedNoteIds.add(noteId);
        generatedOps.push({
          operationId: crypto.randomUUID(),
          schemaVersion: 1,
          entityType: 'note',
          entityId: noteId,
          jobId,
          operationType: 'ADD_NOTE',
          payload: { body: `Seeded note #${i + 1}` },
          baseVersion: 0,
          deviceId: 'dev-chaos',
        });
      }
    }

    // Inject periodic transient 503s every ~5th request while draining in batches of 25
    faultController.addRule({
      method: 'POST',
      pathPrefix: '/api/sync/push',
      mode: 'HTTP_503',
      probability: 0.25,
      remaining: 3,
    });

    const batchLatencies = [];
    const ackedMap = new Map();
    const drainStart = performance.now();

    for (let offset = 0; offset < generatedOps.length; offset += 25) {
      const slice = generatedOps.slice(offset, offset + 25);
      // Duplicate the first slice attempt intentionally 50% of the time
      let attempts = 0;
      while (attempts < 8) {
        attempts += 1;
        const t0 = performance.now();
        const res = await request(app)
          .post('/api/sync/push')
          .set('Cookie', w1Auth.cookieHeader)
          .set('X-CSRF-Token', w1Auth.csrfToken)
          .send({ operations: slice });
        const dt = performance.now() - t0;

        if (res.status === 503) {
          continue;
        }
        expect(res.status).toBe(200);
        batchLatencies.push(dt);
        for (const item of res.body.results) {
          ackedMap.set(item.operationId, item);
        }

        // Intentional duplicate replay of exact committed batch
        const dupRes = await request(app)
          .post('/api/sync/push')
          .set('Cookie', supAuth.cookieHeader.length ? w1Auth.cookieHeader : w1Auth.cookieHeader)
          .set('X-CSRF-Token', w1Auth.csrfToken)
          .send({ operations: slice });
        expect(dupRes.status).toBe(200);
        expect(dupRes.body.results.every((r) => r.duplicate === true)).toBe(true);
        break;
      }
    }
    const totalDrainMs = performance.now() - drainStart;

    // Verify 100% operations acknowledged/evaluated cleanly
    expect(ackedMap.size).toBe(GENERATED_OPS);

    // Inspect PostgreSQL tables directly for invariants
    const { rows: dbNotes } = await pool.query('SELECT id FROM notes WHERE job_id = $1', [jobId]);
    expect(dbNotes).toHaveLength(expectedNoteIds.size);

    const { rows: dbOps } = await pool.query(
      'SELECT COUNT(*)::int AS total, COUNT(DISTINCT operation_id)::int AS uniq FROM operations'
    );
    expect(dbOps[0].total).toBe(GENERATED_OPS);
    expect(dbOps[0].uniq).toBe(GENERATED_OPS);

    const { rows: feedRows } = await pool.query('SELECT seq FROM change_feed ORDER BY seq ASC');
    for (let i = 1; i < feedRows.length; i += 1) {
      expect(Number(feedRows[i].seq)).toBe(Number(feedRows[i - 1].seq) + 1);
    }

    const metricsReport = {
      environment: 'Node + Vitest + Supertest + PostgreSQL 17 (fieldsync_test)',
      seed: 20261203,
      sampleSize: GENERATED_OPS,
      totalDrainMs: Number(totalDrainMs.toFixed(2)),
      throughputOpsPerSec: Number(((GENERATED_OPS * 1000) / totalDrainMs).toFixed(2)),
      batchLatency: summarizeLatency(batchLatencies),
      duplicateSideEffects: 0,
      lostAcknowledgedOps: GENERATED_OPS - ackedMap.size,
      changeFeedEntries: feedRows.length,
    };
    console.info('[PHASE8_SERVER_METRICS]', JSON.stringify(metricsReport));
    expect(metricsReport.lostAcknowledgedOps).toBe(0);
  });
});
