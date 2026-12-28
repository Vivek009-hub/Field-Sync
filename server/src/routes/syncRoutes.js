import { Router } from 'express';
import { z } from 'zod';
import { requireCsrf } from '../middleware/csrf.js';
import { MAX_PULL_LIMIT, MAX_SYNC_BATCH_SIZE } from '../services/syncService.js';
import { ValidationError } from '../utils/errors.js';

const pushBodySchema = z
  .object({
    clientSyncId: z.string().max(128).optional(),
    operations: z
      .array(z.any())
      .min(1, 'operations batch must contain at least 1 operation')
      .max(MAX_SYNC_BATCH_SIZE, `operations batch cannot exceed ${MAX_SYNC_BATCH_SIZE} operations`),
  })
  .strict();

const pullQuerySchema = z.object({
  cursor: z.coerce.number().int().min(0).optional().default(0),
  limit: z.coerce.number().int().min(1).max(MAX_PULL_LIMIT).optional().default(50),
});

function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.') || 'request',
    issue: issue.message,
  }));
}

export function createSyncRouter({ syncService, requireAuth, logger = null }) {
  const router = Router();
  router.use(requireAuth);

  async function handlePush(req, res, next) {
    try {
      const parsed = pushBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid sync push payload.', formatZodIssues(parsed.error)));
      }

      const result = await syncService.pushBatch(req.user, parsed.data.operations);
      const operationIds = result.results.map((r) => r.operationId);
      res.locals.operationIds = operationIds;

      const conflictOps = result.results.filter((r) => r.outcome === 'CONFLICT');
      const rejectedOps = result.results.filter((r) => r.outcome === 'REJECTED_PERMANENT');
      if (conflictOps.length > 0 || rejectedOps.length > 0) {
        const errorCodes = [
          ...new Set([
            ...conflictOps.map((r) => r.conflictType).filter(Boolean),
            ...rejectedOps.map((r) => r.code).filter(Boolean),
          ]),
        ];
        logger?.warn('sync_batch_partial_failures', {
          requestId: req.requestId || 'req-unknown',
          route: `${req.baseUrl || '/api/sync'}${req.route?.path || ''}`,
          userId: req.user?.id ?? null,
          totalCount: result.results.length,
          conflictCount: conflictOps.length,
          rejectedCount: rejectedOps.length,
          errorCodes,
          operationIds,
        });
      }

      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  }

  async function handlePull(req, res, next) {
    try {
      const parsed = pullQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return next(new ValidationError('Invalid sync pull parameters.', formatZodIssues(parsed.error)));
      }

      const result = await syncService.pullChanges(req.user, parsed.data);
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  }

  // Primary paths + documented aliases
  router.post('/', requireCsrf, handlePush);
  router.post('/push', requireCsrf, handlePush);
  router.get('/pull', handlePull);
  router.get('/changes', handlePull);

  router.get('/bootstrap', async (req, res, next) => {
    try {
      const result = await syncService.bootstrap(req.user);
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
