import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { AUTH_COOKIE_NAME, CSRF_COOKIE_NAME } from '../src/middleware/auth.js';
import {
  assertValidS3Endpoint,
  assertValidStorageKey,
  buildStorageKey,
  createLocalDiskObjectStorage,
  createObjectStorageAdapter,
  createS3ObjectStorage,
} from '../src/storage/objectStorageAdapter.js';

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeSamplePng(label = 'supabase-s3') {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`PNG_S3_PAYLOAD_${label}`),
  ]);
}

function createInMemoryMockS3Client({ omitHeadSha256 = false, failPut = false } = {}) {
  const objects = new Map();
  const sentCommands = [];

  return {
    objects,
    sentCommands,
    async send(command) {
      sentCommands.push(command);

      if (command instanceof PutObjectCommand) {
        if (failPut) {
          const err = new Error('Simulated upstream S3 503 outage');
          err.name = 'ServiceUnavailable';
          err.$metadata = { httpStatusCode: 503 };
          throw err;
        }
        const { Bucket, Key, Body, ContentType, Metadata } = command.input;
        const buf = Buffer.isBuffer(Body) ? Buffer.from(Body) : Buffer.from(Body);
        objects.set(`${Bucket}:${Key}`, {
          buffer: buf,
          contentType: ContentType,
          metadata: { ...(Metadata || {}) },
        });
        return { ETag: '"mock-etag-not-sha256"' };
      }

      if (command instanceof HeadObjectCommand) {
        const { Bucket, Key } = command.input;
        const entry = objects.get(`${Bucket}:${Key}`);
        if (!entry) {
          const err = new Error('NotFound');
          err.name = 'NotFound';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          ContentLength: entry.buffer.length,
          Metadata: omitHeadSha256 ? {} : entry.metadata,
        };
      }

      if (command instanceof GetObjectCommand) {
        const { Bucket, Key } = command.input;
        const entry = objects.get(`${Bucket}:${Key}`);
        if (!entry) {
          const err = new Error('NoSuchKey');
          err.name = 'NoSuchKey';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          ContentLength: entry.buffer.length,
          Body: {
            async transformToByteArray() {
              return new Uint8Array(entry.buffer);
            },
          },
        };
      }

      if (command instanceof DeleteObjectCommand) {
        const { Bucket, Key } = command.input;
        objects.delete(`${Bucket}:${Key}`);
        return {};
      }

      if (command instanceof ListObjectsV2Command) {
        const { Bucket } = command.input;
        const prefix = `${Bucket}:`;
        const matchingKeys = [];
        for (const fullKey of objects.keys()) {
          if (fullKey.startsWith(prefix)) {
            matchingKeys.push({ Key: fullKey.slice(prefix.length) });
          }
        }
        return {
          Contents: matchingKeys,
          IsTruncated: false,
        };
      }

      throw new Error(`Unexpected mocked command: ${command?.constructor?.name}`);
    },
  };
}

describe('Object Storage Adapter & Config (Supabase S3 SDK + Local Disk)', () => {
  it('validates storage key format strictly and rejects traversal attempts', () => {
    const jobId = crypto.randomUUID().toUpperCase();
    const attId = crypto.randomUUID().toUpperCase();
    expect(buildStorageKey(jobId, attId)).toBe(`${jobId.toLowerCase()}/${attId.toLowerCase()}`);

    expect(() => assertValidStorageKey('../escape/file')).toThrow();
    expect(() => assertValidStorageKey('not-a-uuid/file.png')).toThrow();
    expect(() => assertValidStorageKey(`${jobId}/${attId}/extra`)).toThrow();
  });

  it('validates S3 config requirements, HTTPS remote enforcement, local MinIO exception, and local provider default', () => {
    const localCfg = loadConfig({
      NODE_ENV: 'test',
      STORAGE_PROVIDER: 'local',
      STORAGE_S3_ENDPOINT: '',
      STORAGE_S3_BUCKET: '',
      STORAGE_S3_REGION: '',
      STORAGE_S3_ACCESS_KEY: '',
      STORAGE_S3_SECRET_KEY: '',
    });
    expect(localCfg.storageProvider).toBe('local');
    const localAdapter = createObjectStorageAdapter(localCfg);
    expect(localAdapter.provider).toBe('local');

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        STORAGE_PROVIDER: 's3',
        STORAGE_S3_ENDPOINT: '',
        STORAGE_S3_BUCKET: '',
        STORAGE_S3_REGION: '',
        STORAGE_S3_ACCESS_KEY: '',
        STORAGE_S3_SECRET_KEY: '',
      })
    ).toThrow(/Invalid S3 storage configuration: missing/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        STORAGE_PROVIDER: 's3',
        STORAGE_S3_ENDPOINT: 'http://remote.storage.supabase.co/storage/v1/s3',
        STORAGE_S3_BUCKET: 'fieldsync-attachments',
        STORAGE_S3_REGION: 'ap-south-1',
        STORAGE_S3_ACCESS_KEY: 'key-id',
        STORAGE_S3_SECRET_KEY: 'secret-val',
      })
    ).toThrow(/HTTPS/i);

    expect(() =>
      assertValidS3Endpoint(
        'https://abc.storage.supabase.co/storage/v1/s3/fieldsync-attachments',
        'fieldsync-attachments'
      )
    ).toThrow(/must not include the bucket name/i);

    expect(assertValidS3Endpoint('http://minio:9000/', 'fieldsync-attachments')).toBe('http://minio:9000');

    const supabaseCfg = loadConfig({
      NODE_ENV: 'production',
      STORAGE_PROVIDER: 's3',
      STORAGE_S3_ENDPOINT: 'https://demo-project.storage.supabase.co/storage/v1/s3/',
      STORAGE_S3_BUCKET: 'fieldsync-attachments',
      STORAGE_S3_REGION: 'ap-south-1',
      STORAGE_S3_ACCESS_KEY: 'sb-access-key',
      STORAGE_S3_SECRET_KEY: 'sb-secret-key',
    });
    expect(supabaseCfg.storageS3.endpoint).toBe('https://demo-project.storage.supabase.co/storage/v1/s3');

    const s3Adapter = createObjectStorageAdapter(supabaseCfg);
    expect(s3Adapter.provider).toBe('s3');
  });

  it('implements putObject, headObject (present/missing/absent-size/403), getObjectBuffer, deleteObject, and paginated listKeys via AWS SDK commands', async () => {
    const jobId = crypto.randomUUID();
    const att1 = crypto.randomUUID();
    const att2 = crypto.randomUUID();
    const key1 = buildStorageKey(jobId, att1);
    const key2 = buildStorageKey(jobId, att2);
    const sample = makeSamplePng('adapter-unit');
    const expectedHash = sha256Hex(sample);

    const calls = [];
    let headMode = 'present';
    let getMode = 'byteArray';
    let deleteMode = 'ok';
    let listPage = 0;
    let listMode = 'paginated';

    const mockClient = {
      async send(command) {
        calls.push(command);

        if (command instanceof PutObjectCommand) {
          return { ETag: '"different-from-sha256"' };
        }

        if (command instanceof HeadObjectCommand) {
          if (headMode === 'missing') {
            const err = new Error('NotFound');
            err.name = 'NotFound';
            err.$metadata = { httpStatusCode: 404 };
            throw err;
          }
          if (headMode === 'forbidden') {
            const err = new Error('AccessDenied');
            err.name = 'AccessDenied';
            err.$metadata = { httpStatusCode: 403 };
            throw err;
          }
          if (headMode === 'absentFields') {
            return { Metadata: {} };
          }
          return {
            ContentLength: sample.length,
            Metadata: { sha256: expectedHash },
          };
        }

        if (command instanceof GetObjectCommand) {
          if (getMode === 'empty') {
            return { ContentLength: 0, Body: null };
          }
          if (getMode === 'stream') {
            return {
              ContentLength: sample.length,
              Body: (async function* () {
                yield sample.subarray(0, 8);
                yield sample.subarray(8);
              })(),
            };
          }
          return {
            ContentLength: sample.length,
            Body: {
              async transformToByteArray() {
                return new Uint8Array(sample);
              },
            },
          };
        }

        if (command instanceof DeleteObjectCommand) {
          if (deleteMode === 'notFound') {
            const err = new Error('NoSuchKey');
            err.name = 'NoSuchKey';
            err.$metadata = { httpStatusCode: 404 };
            throw err;
          }
          if (deleteMode === 'error') {
            const err = new Error('Forbidden');
            err.name = 'AccessDenied';
            err.$metadata = { httpStatusCode: 403 };
            throw err;
          }
          return {};
        }

        if (command instanceof ListObjectsV2Command) {
          if (listMode === 'error') {
            throw new Error('Upstream S3 list failure');
          }
          if (listMode === 'missingToken') {
            return { Contents: [], IsTruncated: true };
          }
          if (listMode === 'repeatToken') {
            return { Contents: [], IsTruncated: true, NextContinuationToken: 'loop-token' };
          }

          listPage += 1;
          if (listPage === 1) {
            return {
              Contents: [{ Key: key1.toUpperCase() }, { Key: 'unrelated/folder/report.pdf' }],
              IsTruncated: true,
              NextContinuationToken: 'page-2',
            };
          }
          return {
            Contents: [{ Key: key2 }, { Key: 'invalid-key' }],
            IsTruncated: false,
          };
        }

        throw new Error('Unhandled command');
      },
    };

    const adapter = createS3ObjectStorage({
      bucket: 'fieldsync-attachments',
      endpoint: 'https://demo.storage.supabase.co/storage/v1/s3',
      region: 'ap-south-1',
      accessKey: 'ak',
      secretKey: 'sk',
      client: mockClient,
      maxBytes: 1024,
    });

    const putRes = await adapter.putObject(key1, sample, { mimeType: 'image/png' });
    expect(putRes).toEqual({
      storageKey: key1,
      sizeBytes: sample.length,
      checksumSha256: expectedHash,
    });
    expect(calls[0].input).toMatchObject({
      Bucket: 'fieldsync-attachments',
      Key: key1,
      ContentType: 'image/png',
      Metadata: { sha256: expectedHash },
    });

    expect(await adapter.headObject(key1)).toEqual({
      exists: true,
      sizeBytes: sample.length,
      checksumSha256: expectedHash,
    });

    headMode = 'absentFields';
    expect(await adapter.headObject(key1)).toEqual({
      exists: true,
      sizeBytes: null,
      checksumSha256: null,
    });

    headMode = 'missing';
    expect(await adapter.headObject(key1)).toEqual({
      exists: false,
      sizeBytes: null,
      checksumSha256: null,
    });

    headMode = 'forbidden';
    await expect(adapter.headObject(key1)).rejects.toThrow('AccessDenied');

    const downloaded = await adapter.getObjectBuffer(key1);
    expect(Buffer.compare(downloaded, sample)).toBe(0);

    getMode = 'stream';
    const streamed = await adapter.getObjectBuffer(key1);
    expect(Buffer.compare(streamed, sample)).toBe(0);

    getMode = 'empty';
    await expect(adapter.getObjectBuffer(key1)).rejects.toThrow(/empty response body/i);

    expect(await adapter.deleteObject(key1)).toBe(true);
    deleteMode = 'notFound';
    expect(await adapter.deleteObject(key1)).toBe(false);
    deleteMode = 'error';
    await expect(adapter.deleteObject(key1)).rejects.toThrow('Forbidden');

    const keys = await adapter.listKeys();
    expect(keys).toEqual([key1, key2]);

    listMode = 'error';
    await expect(adapter.listKeys()).rejects.toThrow('Upstream S3 list failure');

    listMode = 'missingToken';
    await expect(adapter.listKeys()).rejects.toThrow(/without NextContinuationToken/i);

    listMode = 'repeatToken';
    await expect(adapter.listKeys()).rejects.toThrow(/repeated pagination continuation token/i);

    await expect(adapter.putObject('../bad/key', sample)).rejects.toThrow();
    await expect(adapter.headObject('../bad/key')).rejects.toThrow();
    await expect(adapter.getObjectBuffer('../bad/key')).rejects.toThrow();
    await expect(adapter.deleteObject('../bad/key')).rejects.toThrow();
  });

  it('preserves local disk adapter regression behavior and excludes temp/unrelated files', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldsync-local-reg-'));
    try {
      const adapter = createLocalDiskObjectStorage({ baseDir: tmpDir });
      const key = buildStorageKey(crypto.randomUUID(), crypto.randomUUID());
      const sample = makeSamplePng('local-reg');

      const put = await adapter.putObject(key, sample, { mimeType: 'image/png' });
      expect(put.checksumSha256).toBe(sha256Hex(sample));

      await fs.writeFile(path.join(tmpDir, key.split('/')[0], `${crypto.randomUUID()}.tmp-abc`), Buffer.from('tmp'));
      await fs.writeFile(path.join(tmpDir, 'notes.txt'), Buffer.from('ignore'));

      expect(await adapter.listKeys()).toEqual([key]);
      expect(await adapter.headObject(key)).toEqual({
        exists: true,
        sizeBytes: sample.length,
        checksumSha256: sha256Hex(sample),
      });
      expect(Buffer.compare(await adapter.getObjectBuffer(key), sample)).toBe(0);
      expect(await adapter.deleteObject(key)).toBe(true);
      expect(await adapter.deleteObject(key)).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Attachment Routes Integration with S3 Provider (Mocked AWS SDK + PostgreSQL 17)', () => {
  const baseConfig = loadConfig({ NODE_ENV: 'test' });
  const pool = createPool(baseConfig.databaseUrl);

  let supervisor;
  let worker1;
  let worker2;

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

    supervisor = await createUserInDb({ name: 'Sup S3', email: 'sup@s3.local', role: 'SUPERVISOR' });
    worker1 = await createUserInDb({ name: 'W1 S3', email: 'w1@s3.local', role: 'FIELD_WORKER' });
    worker2 = await createUserInDb({ name: 'W2 S3', email: 'w2@s3.local', role: 'FIELD_WORKER' });
  });

  afterAll(async () => {
    await pool.end();
  });

  function buildTestConfig(maxBytes = '65536') {
    return loadConfig({
      NODE_ENV: 'test',
      STORAGE_PROVIDER: 's3',
      STORAGE_S3_ENDPOINT: 'https://demo-project.storage.supabase.co/storage/v1/s3',
      STORAGE_S3_BUCKET: 'fieldsync-attachments',
      STORAGE_S3_REGION: 'ap-south-1',
      STORAGE_S3_ACCESS_KEY: 'test-key-id',
      STORAGE_S3_SECRET_KEY: 'test-secret-key',
      ATTACHMENT_MAX_BYTES: maxBytes,
    });
  }

  it('completes private S3 upload, verifies checksum even if head lacks metadata, enforces auth & size limits, and reconciles safely', async () => {
    const mockClient = createInMemoryMockS3Client({ omitHeadSha256: true });
    const config = buildTestConfig('128');
    const objectStorage = createS3ObjectStorage({
      ...config.storageS3,
      maxBytes: config.attachmentMaxBytes,
      client: mockClient,
    });
    const app = createApp({ pool, config, overrides: { objectStorage } });

    const supAuth = await loginAs(app, supervisor.email);
    const w1Auth = await loginAs(app, worker1.email);
    const w2Auth = await loginAs(app, worker2.email);

    const jobRes = await request(app)
      .post('/api/jobs')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ title: 'S3 Storage Valve Audit', equipmentId: 'EQ-S3-1', location: 'Plant C', priority: 'HIGH' });
    expect(jobRes.status).toBe(201);
    const jobId = jobRes.body.job.id;

    await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 1, assigneeIds: [worker1.id] });

    const pngBytes = makeSamplePng('ok');
    const checksum = sha256Hex(pngBytes);
    const attachmentId = crypto.randomUUID();
    const operationId = crypto.randomUUID();

    // Unauthenticated & unassigned denied
    expect((await request(app).post('/api/attachments/initiate').send({})).status).toBe(401);
    const unauthInit = await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w2Auth.cookieHeader)
      .set('X-CSRF-Token', w2Auth.csrfToken)
      .send({
        attachmentId,
        operationId,
        jobId,
        fileName: 'denied.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });
    expect(unauthInit.status).toBe(403);

    // Oversized file rejected cleanly
    const oversizedInit = await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        attachmentId,
        operationId,
        jobId,
        fileName: 'too-big.png',
        mimeType: 'image/png',
        fileSize: 256,
        checksumSha256: checksum,
      });
    expect(oversizedInit.status).toBe(400);
    expect(oversizedInit.body.error.code).toBe('INVALID_ATTACHMENT_SIZE');

    // Valid initiate + upload
    const initRes = await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        attachmentId,
        operationId,
        jobId,
        fileName: 'supabase-test.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });
    expect(initRes.status).toBe(200);
    expect(initRes.body.attachment.storageProvider).toBe('s3');

    const uploadRes = await request(app)
      .put(`/api/attachments/${attachmentId}/upload`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .set('Content-Type', 'image/png')
      .set('X-Attachment-Sha256', checksum)
      .send(pngBytes);
    expect(uploadRes.status).toBe(200);

    // When provider HEAD omits Metadata.sha256, getStatus honestly sets headChecksumVerified: false
    const midStatus = await request(app)
      .get(`/api/attachments/${attachmentId}/status`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(midStatus.status).toBe(200);
    expect(midStatus.body.objectExists).toBe(true);
    expect(midStatus.body.headChecksumVerified).toBe(false);
    expect(midStatus.body.canFinalize).toBe(true);

    // Finalize verifies actual bytes via GetObjectCommand -> commits VERIFIED
    const finalizeRes = await request(app)
      .post(`/api/attachments/${attachmentId}/finalize`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({ operationId, deviceId: 'dev-s3' });
    expect(finalizeRes.status).toBe(200);
    expect(finalizeRes.body.attachment.uploadStatus).toBe('VERIFIED');
    expect(finalizeRes.body.attachment.storageProvider).toBe('s3');

    // Download returns exact bytes & forbids unassigned worker2
    expect(
      (await request(app).get(`/api/attachments/${attachmentId}/download`).set('Cookie', w2Auth.cookieHeader)).status
    ).toBe(403);

    const dlRes = await request(app)
      .get(`/api/attachments/${attachmentId}/download`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(dlRes.status).toBe(200);
    expect(Buffer.compare(dlRes.body, pngBytes)).toBe(0);

    // Put an unrelated non-UUID file AND a true orphan UUID key in S3 bucket; reconcile cleans ONLY the orphan
    const orphanKey = buildStorageKey(jobId, crypto.randomUUID());
    mockClient.objects.set(`fieldsync-attachments:${orphanKey}`, { buffer: Buffer.from('orphan'), metadata: {} });
    mockClient.objects.set('fieldsync-attachments:unrelated/keep-me.txt', { buffer: Buffer.from('keep'), metadata: {} });

    const reconcileRes = await request(app)
      .post('/api/attachments/reconcile')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ staleOlderThanMs: 0 });
    expect(reconcileRes.status).toBe(200);
    expect(reconcileRes.body.removedOrphanObjects).toBe(1);
    expect(mockClient.objects.has(`fieldsync-attachments:${orphanKey}`)).toBe(false);
    expect(mockClient.objects.has('fieldsync-attachments:unrelated/keep-me.txt')).toBe(true);
    expect(mockClient.objects.has(`fieldsync-attachments:${initRes.body.attachment.storageKey}`)).toBe(true);
  });

  it('marks attachment UPLOAD_FAILED and preserves metadata consistency when S3 upload fails', async () => {
    const mockClient = createInMemoryMockS3Client({ failPut: true });
    const config = buildTestConfig('65536');
    const objectStorage = createS3ObjectStorage({
      ...config.storageS3,
      maxBytes: config.attachmentMaxBytes,
      client: mockClient,
    });
    const app = createApp({ pool, config, overrides: { objectStorage } });

    const supAuth = await loginAs(app, supervisor.email);
    const w1Auth = await loginAs(app, worker1.email);

    const jobRes = await request(app)
      .post('/api/jobs')
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ title: 'Outage Check', equipmentId: 'EQ-S3-2', location: 'Bay 2', priority: 'MEDIUM' });
    const jobId = jobRes.body.job.id;

    await request(app)
      .patch(`/api/jobs/${jobId}/assign`)
      .set('Cookie', supAuth.cookieHeader)
      .set('X-CSRF-Token', supAuth.csrfToken)
      .send({ expectedVersion: 1, assigneeIds: [worker1.id] });

    const pngBytes = makeSamplePng('outage');
    const checksum = sha256Hex(pngBytes);
    const attachmentId = crypto.randomUUID();
    const operationId = crypto.randomUUID();

    await request(app)
      .post('/api/attachments/initiate')
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .send({
        attachmentId,
        operationId,
        jobId,
        fileName: 'outage.png',
        mimeType: 'image/png',
        fileSize: pngBytes.length,
        checksumSha256: checksum,
      });

    const uploadFailRes = await request(app)
      .put(`/api/attachments/${attachmentId}/upload`)
      .set('Cookie', w1Auth.cookieHeader)
      .set('X-CSRF-Token', w1Auth.csrfToken)
      .set('Content-Type', 'image/png')
      .send(pngBytes);
    expect(uploadFailRes.status).toBe(500);

    const statusRes = await request(app)
      .get(`/api/attachments/${attachmentId}/status`)
      .set('Cookie', w1Auth.cookieHeader);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.attachment.uploadStatus).toBe('UPLOAD_FAILED');
    expect(statusRes.body.objectExists).toBe(false);
    expect(statusRes.body.canFinalize).toBe(false);
  });
});
