import crypto from 'node:crypto';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { createErrorHandler } from '../src/middleware/errorHandler.js';
import { createAttachmentsRouter } from '../src/routes/attachmentRoutes.js';
import { createConflictsRouter } from '../src/routes/conflictRoutes.js';
import { createJobsRouter } from '../src/routes/jobRoutes.js';
import { createSyncRouter } from '../src/routes/syncRoutes.js';
import { createSyncService } from '../src/services/syncService.js';
import { createLogger } from '../src/utils/logger.js';
import {
  assignJobSchema,
  createJobSchema,
  listJobsQuerySchema,
  loginSchema,
  parseExpectedVersionFromDelete,
  registerUserSchema,
  updateJobSchema,
  updateUserSchema,
} from '../src/validators/schemas.js';

function buildRouterTestApp(mountFn, actorRole = 'SUPERVISOR') {
  const csrfToken = 'test-csrf-token-zod4';
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  const requireAuth = (req, _res, next) => {
    req.user = {
      id: crypto.randomUUID(),
      name: 'Test Actor',
      email: 'actor@fieldsync.local',
      role: actorRole,
      csrfToken,
    };
    next();
  };
  mountFn(app, requireAuth);
  app.use(createErrorHandler(createLogger({ silent: true })));
  return {
    app,
    csrfToken,
    cookieHeader: `fieldsync_csrf=${csrfToken}`,
  };
}

describe('Zod v4 Migration Compatibility & Schema Contract Regression Tests', () => {
  it('validates partial update schemas without injecting omitted fields or overwriting unset properties', () => {
    const partialJob = updateJobSchema.safeParse({
      expectedVersion: 3,
      status: 'IN_PROGRESS',
    });
    expect(partialJob.success).toBe(true);
    expect(partialJob.data).toEqual({ expectedVersion: 3, status: 'IN_PROGRESS' });
    expect('priority' in partialJob.data).toBe(false);
    expect('description' in partialJob.data).toBe(false);
    expect('dueDate' in partialJob.data).toBe(false);

    const emptyUpdate = updateJobSchema.safeParse({ expectedVersion: 3 });
    expect(emptyUpdate.success).toBe(false);

    const unknownFieldJob = updateJobSchema.safeParse({
      expectedVersion: 3,
      status: 'IN_PROGRESS',
      unexpectedField: true,
    });
    expect(unknownFieldJob.success).toBe(false);

    const partialUser = updateUserSchema.safeParse({ role: 'SUPERVISOR' });
    expect(partialUser.success).toBe(true);
    expect(partialUser.data).toEqual({ role: 'SUPERVISOR' });
    expect('isActive' in partialUser.data).toBe(false);
    expect(updateUserSchema.safeParse({}).success).toBe(false);
  });

  it('preserves strict validation, defaults, coercion, datetime offsets, emails, and UUID checks across shared schemas', () => {
    const jobCreate = createJobSchema.parse({
      title: '  Check Bearing  ',
      equipmentId: 'EQ-Z4-1',
      location: 'Bay 9',
      dueDate: '2026-12-13T10:30:00+05:30',
    });
    expect(jobCreate).toEqual({
      title: 'Check Bearing',
      description: '',
      equipmentId: 'EQ-Z4-1',
      equipmentName: null,
      location: 'Bay 9',
      priority: 'MEDIUM',
      dueDate: '2026-12-13T10:30:00+05:30',
    });

    expect(
      createJobSchema.safeParse({
        title: 'Bad Date',
        equipmentId: 'EQ-1',
        location: 'Bay 1',
        dueDate: '2026-12-13',
      }).success
    ).toBe(false);

    expect(loginSchema.safeParse({ email: '  worker1@fieldsync.local ', password: 'pw' }).success).toBe(true);
    expect(loginSchema.safeParse({ email: 'not-an-email', password: 'pw', extra: 1 }).success).toBe(false);
    expect(registerUserSchema.safeParse({ name: 'A', email: 'a@local.test', password: 'short', role: 'ADMIN' }).success).toBe(false);
    expect(assignJobSchema.safeParse({ expectedVersion: 1, assigneeIds: ['not-a-uuid'] }).success).toBe(false);

    expect(listJobsQuerySchema.parse({})).toEqual({ limit: 50, offset: 0 });
    expect(listJobsQuerySchema.parse({ limit: '10', offset: '5', status: 'ASSIGNED' })).toEqual({
      status: 'ASSIGNED',
      limit: 10,
      offset: 5,
    });
    expect(listJobsQuerySchema.safeParse({ limit: '0' }).success).toBe(false);

    const parsedIfMatch = parseExpectedVersionFromDelete({
      body: {},
      query: {},
      get: (h) => (h.toLowerCase() === 'if-match' ? 'W/"7"' : undefined),
    });
    expect(parsedIfMatch.success).toBe(true);
    expect(parsedIfMatch.data).toBe(7);
  });

  it('preserves envSchema numeric coercion, boolean transforms, defaults, and formatted issue errors under Zod v4', () => {
    const cfg = loadConfig({
      NODE_ENV: 'test',
      PORT: '4100',
      DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:5432/fieldsync_test',
      TEST_DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:5432/fieldsync_test',
      JWT_SECRET: '0123456789abcdef0123456789abcdef',
      COOKIE_SECURE: 'true',
      TRUST_PROXY: '2',
      ENABLE_FAULT_INJECTION: 'false',
    });
    expect(cfg.port).toBe(4100);
    expect(cfg.cookieSecure).toBe(true);
    expect(cfg.trustProxy).toBe(2);
    expect(cfg.storageProvider).toBe('local');

    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        PORT: '70000',
        DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:5432/fieldsync_dev',
        JWT_SECRET: 'short',
      })
    ).toThrow(/Invalid server environment configuration:.*PORT.*JWT_SECRET/);
  });

  it('validates conflictRoutes z.record(z.string(), z.any()) resolvedValues and query params with existing error contract', async () => {
    const conflictService = {
      listConflicts: vi.fn().mockResolvedValue([]),
      resolveConflict: vi.fn().mockResolvedValue({ conflict: { status: 'RESOLVED' } }),
    };

    const { app, csrfToken, cookieHeader } = buildRouterTestApp((a, requireAuth) => {
      a.use('/api/conflicts', createConflictsRouter({ conflictService, requireAuth }));
    });

    const listRes = await request(app).get('/api/conflicts');
    expect(listRes.status).toBe(200);
    expect(conflictService.listConflicts).toHaveBeenCalledWith(expect.any(Object), { status: 'OPEN' });

    const conflictId = crypto.randomUUID();
    const opId = crypto.randomUUID();

    // ACCEPT_SERVER allows omitted resolvedValues and defaults it to null
    const acceptServer = await request(app)
      .post(`/api/conflicts/${conflictId}/resolve`)
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfToken)
      .send({
        expectedServerVersion: 2,
        resolutionOperationId: opId,
        resolutionAction: 'ACCEPT_SERVER',
      });
    expect(acceptServer.status).toBe(200);
    expect(conflictService.resolveConflict).toHaveBeenLastCalledWith(
      expect.any(Object),
      conflictId,
      expect.objectContaining({
        expectedServerVersion: 2,
        resolutionOperationId: opId,
        resolutionAction: 'ACCEPT_SERVER',
        resolvedValues: null,
      })
    );

    // MERGE_SELECTED accepts key-value object record
    const mergeRes = await request(app)
      .post(`/api/conflicts/${conflictId}/resolve`)
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfToken)
      .send({
        expectedServerVersion: 2,
        resolutionOperationId: crypto.randomUUID(),
        resolutionAction: 'MERGE_SELECTED',
        resolvedValues: { priority: 'CRITICAL', checklist: { step: 2 } },
      });
    expect(mergeRes.status).toBe(200);

    // Array instead of record object must fail with structured VALIDATION_ERROR
    const arrayResolvedRes = await request(app)
      .post(`/api/conflicts/${conflictId}/resolve`)
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfToken)
      .send({
        expectedServerVersion: 2,
        resolutionOperationId: crypto.randomUUID(),
        resolutionAction: 'MERGE_SELECTED',
        resolvedValues: ['invalid-array'],
      });
    expect(arrayResolvedRes.status).toBe(400);
    expect(arrayResolvedRes.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(arrayResolvedRes.body.error.details)).toBe(true);
    expect(arrayResolvedRes.body.error.details.length).toBeGreaterThan(0);

    // Empty object on MANUAL_OVERRIDE must fail refine validation cleanly
    const emptyOverrideRes = await request(app)
      .post(`/api/conflicts/${conflictId}/resolve`)
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfToken)
      .send({
        expectedServerVersion: 2,
        resolutionOperationId: crypto.randomUUID(),
        resolutionAction: 'MANUAL_OVERRIDE',
        resolvedValues: {},
      });
    expect(emptyOverrideRes.status).toBe(400);
    expect(emptyOverrideRes.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('validates syncRoutes push/pull and syncService z.record(z.string(), z.any()) envelope with passthrough', async () => {
    const syncService = createSyncService({
      pool: null,
      jobRepo: {},
      checklistRepo: {},
      assignmentRepo: {},
      operationRepo: {},
      conflictRepo: {},
      auditRepo: {},
      fieldHistoryRepo: {},
      changeFeedRepo: {},
      jobService: {},
      checklistService: {},
      noteService: {},
    });

    const badOpId = crypto.randomUUID();
    const batchRes = await syncService.pushBatch(
      { id: crypto.randomUUID(), role: 'FIELD_WORKER' },
      [
        {
          operationId: badOpId,
          schemaVersion: 1,
          entityType: 'job',
          entityId: crypto.randomUUID(),
          operationType: 'UPDATE_STATUS',
          payload: ['not-a-record'],
          baseVersion: 1,
          deviceId: 'dev-z4',
        },
      ]
    );
    expect(batchRes.results[0]).toMatchObject({
      operationId: badOpId,
      outcome: 'REJECTED_PERMANENT',
      code: 'INVALID_OPERATION_ENVELOPE',
    });

    const mockSync = {
      pushBatch: vi.fn().mockResolvedValue({ results: [] }),
      pullChanges: vi.fn().mockResolvedValue({ events: [], cursor: 0 }),
      bootstrap: vi.fn().mockResolvedValue({ jobs: [] }),
    };
    const { app, csrfToken, cookieHeader } = buildRouterTestApp((a, requireAuth) => {
      a.use('/api/sync', createSyncRouter({ syncService: mockSync, requireAuth }));
      a.use('/api/jobs', createJobsRouter({ jobService: {}, requireAuth }));
      a.use('/api/attachments', createAttachmentsRouter({ attachmentService: { reconcileOrphans: vi.fn().mockResolvedValue({ cleanedStaleRows: 0, removedOrphanObjects: 0 }) }, requireAuth, maxBytes: 1024 }));
    });

    const pullDefault = await request(app).get('/api/sync/pull');
    expect(pullDefault.status).toBe(200);
    expect(mockSync.pullChanges).toHaveBeenCalledWith(expect.any(Object), { cursor: 0, limit: 50 });

    const pullBad = await request(app).get('/api/sync/pull?cursor=-1&limit=999');
    expect(pullBad.status).toBe(400);
    expect(pullBad.body.error.code).toBe('VALIDATION_ERROR');

    const pushBad = await request(app)
      .post('/api/sync/push')
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfToken)
      .send({ operations: [], unexpectedProp: 1 });
    expect(pushBad.status).toBe(400);
    expect(pushBad.body.error.code).toBe('VALIDATION_ERROR');

    // Reconcile endpoint handles empty body default ({}) cleanly
    const reconcileEmpty = await request(app)
      .post('/api/attachments/reconcile')
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfToken);
    expect(reconcileEmpty.status).toBe(200);
  });
});
