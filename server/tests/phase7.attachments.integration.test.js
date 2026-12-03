import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { AUTH_COOKIE_NAME, CSRF_COOKIE_NAME } from '../src/middleware/auth.js';
import { createChangeFeedRepository } from '../src/repositories/changeFeedRepo.js';
import { assertValidStorageKey } from '../src/storage/objectStorageAdapter.js';

const baseConfig = loadConfig({ NODE_ENV: 'test' });
const pool = createPool(baseConfig.databaseUrl);

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeSamplePng(label = 'valve-ok') {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`PNG_MOCK_PAYLOAD_${label}`),
  ]);
}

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

describe('Phase 7 Reliable Attachment Uploads, Verification, Recovery & Orphan Cleanup', () => {
  let app;
  let config;
  let storageDir;
  let supervisor;
  let worker1;
  let worker2;

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldsync-p7-storage-'));
    config = loadConfig({
      NODE_ENV: 'test',
      STORAGE_PROVIDER: 'local',
      STORAGE_LOCAL_DIR: storageDir,
      ATTACHMENT_MAX_BYTES: '65536',
    });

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

    supervisor = await createUserInDb({ name: 'Sup Seven', email: 'sup@p7.local', role: 'SUPERVISOR' });
    worker1 = await createUserInDb({ name: 'Worker 1', email: 'w1@p7.local', role: 'FIELD_WORKER' });
    worker2 = await createUserInDb({ name: 'Worker 2', email: 'w2@p7.local', role: 'FIELD_WORKER' });

    app = createApp({ pool, config });
  });

  afterEach(async () => {
    if (storageDir) {
      await fs.rm(storageDir, { recursive: true, force: true });
    }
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
        title: 'Valve Photo Audit',
        equipmentId: 'EQ-P7-1',
        location: 'Bay 7',
        priority: 'HIGH',
      });
    expect(created.status).toBe(201);
    const jobId = created.body.job.id;

    const assigned = await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 1, assigneeIds: [worker1.id] });
    expect(assigned.status).toBe(200);

    return { supAuth, jobId };
  }

  it('completes initiate -> upload -> idempotent finalize -> private authorized download, prevents spoofed/mismatched binaries, and appears in pull snapshot', async () => {
    const { supAuth, jobId } = await seedAssignedJob();
    const w1Auth = await loginAs(app, worker1.email);

    const pngBytes = makeSamplePng('seal-01');
    const checksum = sha256Hex(pngBytes);
    const attachmentId = crypto.randomUUID();
    const operationId = crypto.randomUUID();

    // 1. Initiate upload (and replay duplicate initiate)
    const initRes = await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        attachmentId,
        operationId,
        jobId,
        fileName: 'seal..check?.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });
    expect(initRes.status).toBe(200);
    expect(initRes.body.attachment.uploadStatus).toBe('PENDING_UPLOAD');
    expect(initRes.body.duplicate).toBe(false);

    const dupInit = await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        attachmentId,
        operationId,
        jobId,
        fileName: 'seal..check?.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });
    expect(dupInit.status).toBe(200);
    expect(dupInit.body.duplicate).toBe(true);

    // Finalizing before binary upload fails cleanly without setting VERIFIED
    const premFinalize = await request(app)
      .post(`/api/attachments/${attachmentId}/finalize`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operationId });
    expect(premFinalize.status).toBe(400);
    expect(premFinalize.body.error.code).toBe('OBJECT_MISSING_IN_STORAGE');

    // Download blocked prior to verification
    const earlyDownload = await request(app)
      .get(`/api/attachments/${attachmentId}/download`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(earlyDownload.status).toBe(409);

    // 2. Spoofed binary upload (wrong bytes / checksum mismatch) rejected cleanly
    const badBytes = Buffer.from('<script>alert(1)</script>');
    const badUpload = await request(app)
      .put(`/api/attachments/${attachmentId}/upload`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .set('Content-Type', 'image/png')
      .send(badBytes);
    expect(badUpload.status).toBe(400);

    // Spoofed PNG header check on mismatched checksum also rejected
    const wrongContent = makeSamplePng('different-content');
    const badChecksumRes = await request(app)
      .put(`/api/attachments/${attachmentId}/upload`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .set('Content-Type', 'image/png')
      .send(wrongContent);
    expect(badChecksumRes.status).toBe(400);

    // 3. Valid binary upload stores object privately, keeps status UPLOADING until finalized
    const uploadRes = await request(app)
      .put(`/api/attachments/${attachmentId}/upload`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .set('Content-Type', 'image/png')
      .set('X-Attachment-Sha256', checksum)
      .send(pngBytes);
    expect(uploadRes.status).toBe(200);
    expect(uploadRes.body.checksumSha256).toBe(checksum);

    const midStatus = await request(app)
      .get(`/api/attachments/${attachmentId}/status`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(midStatus.status).toBe(200);
    expect(midStatus.body.attachment.uploadStatus).toBe('UPLOADING');
    expect(midStatus.body.objectExists).toBe(true);
    expect(midStatus.body.canFinalize).toBe(true);

    // 4. Finalize commits VERIFIED, operations receipt, audit log, and change_feed
    const finalizeRes = await request(app)
      .post(`/api/attachments/${attachmentId}/finalize`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operationId, deviceId: 'dev-w1' });
    expect(finalizeRes.status).toBe(200);
    expect(finalizeRes.body.attachment.uploadStatus).toBe('VERIFIED');
    expect(finalizeRes.body.duplicate).toBe(false);

    // Duplicate finalize (simulating lost finalize response retry) replays idempotently
    const dupFinalize = await request(app)
      .post(`/api/attachments/${attachmentId}/finalize`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operationId, deviceId: 'dev-w1' });
    expect(dupFinalize.status).toBe(200);
    expect(dupFinalize.body.duplicate).toBe(true);
    expect(dupFinalize.body.attachment.uploadStatus).toBe('VERIFIED');

    // Authorized download returns exact bytes & secure headers
    const dlRes = await request(app)
      .get(`/api/attachments/${attachmentId}/download`)
      .set('Cookie', supAuth.cookieHeader);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers['content-type']).toContain('image/png');
    expect(dlRes.headers['x-content-type-options']).toBe('nosniff');
    expect(dlRes.headers['content-disposition']).toContain('attachment;');
    expect(Buffer.compare(dlRes.body, pngBytes)).toBe(0);

    // Job detail & pull snapshots include the verified attachment
    const pullRes = await request(app)
      .get('/api/sync/pull?cursor=0')
      .set('Cookie', supAuth.cookieHeader);
    expect(pullRes.status).toBe(200);
    expect(pullRes.body.snapshots[jobId].attachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: attachmentId,
          checksumSha256: checksum,
          uploadStatus: 'VERIFIED',
        }),
      ])
    );

    // Reject path traversal keys
    expect(() => assertValidStorageKey('../escape/file')).toThrow();
  });

  it('recovers safely when object store succeeds but DB finalization fails (no false VERIFIED), and cleans orphan objects/rows', async () => {
    const { supAuth, jobId } = await seedAssignedJob();
    const w1Auth = await loginAs(app, worker1.email);

    // Inject transient DB failure inside changeFeedRepo during finalize
    const realFeedRepo = createChangeFeedRepository(pool);
    let failOnce = true;
    const flakyApp = createApp({
      pool,
      config,
      overrides: {
        changeFeedRepo: {
          ...realFeedRepo,
          async appendEvent(args, client) {
            if (failOnce && args.entityType === 'attachment') {
              failOnce = false;
              throw new Error('Simulated DB commit outage during attachment finalize');
            }
            return realFeedRepo.appendEvent(args, client);
          },
        },
      },
    });

    const pngBytes = makeSamplePng('db-failure-recovery');
    const checksum = sha256Hex(pngBytes);
    const attachmentId = crypto.randomUUID();
    const operationId = crypto.randomUUID();

    await request(flakyApp)
      .post('/api/attachments/initiate')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        attachmentId,
        operationId,
        jobId,
        fileName: 'turbine.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });

    await request(flakyApp)
      .put(`/api/attachments/${attachmentId}/upload`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .set('Content-Type', 'image/png')
      .send(pngBytes);

    // Finalize fails mid-transaction -> DB rolls back, NEVER marks VERIFIED
    const failedFinalize = await request(flakyApp)
      .post(`/api/attachments/${attachmentId}/finalize`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operationId });
    expect(failedFinalize.status).toBe(500);

    const statusAfterFail = await request(flakyApp)
      .get(`/api/attachments/${attachmentId}/status`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(statusAfterFail.status).toBe(200);
    expect(statusAfterFail.body.attachment.uploadStatus).toBe('UPLOADING');
    expect(statusAfterFail.body.objectExists).toBe(true);
    expect(statusAfterFail.body.canFinalize).toBe(true);

    // Retry finalize without re-uploading binary -> recovers and verifies cleanly!
    const recoveredFinalize = await request(flakyApp)
      .post(`/api/attachments/${attachmentId}/finalize`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operationId });
    expect(recoveredFinalize.status).toBe(200);
    expect(recoveredFinalize.body.attachment.uploadStatus).toBe('VERIFIED');

    // Create an orphan file on disk with no DB record + a stale unverified upload row
    const orphanJobDir = path.join(storageDir, jobId);
    const orphanKeyId = crypto.randomUUID();
    await fs.mkdir(orphanJobDir, { recursive: true });
    await fs.writeFile(path.join(orphanJobDir, orphanKeyId), Buffer.from('orphan bytes'));

    const staleAttId = crypto.randomUUID();
    const staleOpId = crypto.randomUUID();
    await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        attachmentId: staleAttId,
        operationId: staleOpId,
        jobId,
        fileName: 'abandoned.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });
    await request(app)
      .put(`/api/attachments/${staleAttId}/upload`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .set('Content-Type', 'image/png')
      .send(pngBytes);

    const reconcileRes = await request(app)
      .post('/api/attachments/reconcile')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ staleOlderThanMs: 0 });
    expect(reconcileRes.status).toBe(200);
    expect(reconcileRes.body.cleanedStaleRows).toBe(1);
    expect(reconcileRes.body.removedOrphanObjects).toBe(1);
  });

  it('enforces job assignment on initiate/upload/finalize/download and rejects deleted jobs cleanly', async () => {
    const { supAuth, jobId } = await seedAssignedJob();
    const w1Auth = await loginAs(app, worker1.email);
    const w2Auth = await loginAs(app, worker2.email);

    const pngBytes = makeSamplePng('rbac-del');
    const checksum = sha256Hex(pngBytes);
    const attId = crypto.randomUUID();
    const opId = crypto.randomUUID();

    // Unassigned worker2 cannot initiate upload
    const unauthInit = await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w2Auth.cookieHeader)
      .set('X-CSRF-Token', w2Auth.csrfToken)
      .send({
        attachmentId: attId,
        operationId: opId,
        jobId,
        fileName: 'leak.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });
    expect(unauthInit.status).toBe(403);

    // Worker1 initiates & uploads, then gets unassigned before finalize -> rejected & unassigned download blocked
    await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        attachmentId: attId,
        operationId: opId,
        jobId,
        fileName: 'assigned.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });
    await request(app)
      .put(`/api/attachments/${attId}/upload`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .set('Content-Type', 'image/png')
      .send(pngBytes);

    // Reassign job to worker2 (v2 -> v3)
    await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 2, assigneeIds: [worker2.id] });

    const revokedFinalize = await request(app)
      .post(`/api/attachments/${attId}/finalize`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operationId: opId });
    expect(revokedFinalize.status).toBe(403);

    // Supervisor finalizes successfully, then worker1 tries download -> 403
    const supFinalize = await request(app)
      .post(`/api/attachments/${attId}/finalize`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ operationId: opId });
    expect(supFinalize.status).toBe(200);

    const revokedDownload = await request(app)
      .get(`/api/attachments/${attId}/download`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(revokedDownload.status).toBe(403);

    // Soft-delete job (v3 -> v4); worker2 trying initiate/finalize receives 409 JOB_DELETED
    await request(app)
      .delete(`/api/jobs/${jobId}`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 3 });

    const deletedJobInit = await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w2Auth.cookieHeader)
      .set('X-CSRF-Token', w2Auth.csrfToken)
      .send({
        attachmentId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        jobId,
        fileName: 'late.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });
    expect(deletedJobInit.status).toBe(409);
    expect(deletedJobInit.body.error.code).toBe('JOB_DELETED');
  });
});
