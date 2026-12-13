import { Router } from 'express';
import { z } from 'zod';
import { requireRoles } from '../middleware/auth.js';
import { requireCsrf } from '../middleware/csrf.js';
import { ValidationError } from '../utils/errors.js';
import { uuidSchema } from '../validators/schemas.js';

const listConflictsQuerySchema = z.object({
  status: z.enum(['OPEN', 'UNDER_REVIEW', 'RESOLVED']).optional().default('OPEN'),
  jobId: z.string().uuid().optional(),
});

const resolveConflictBodySchema = z
  .object({
    expectedServerVersion: z.number().int().min(1),
    resolutionOperationId: z.string().uuid('resolutionOperationId must be a valid UUID'),
    resolutionAction: z.enum(['ACCEPT_SERVER', 'ACCEPT_INCOMING', 'MERGE_SELECTED', 'MANUAL_OVERRIDE']),
    resolvedValues: z.record(z.string(), z.any()).nullable().optional().default(null),
  })
  .strict()
  .refine(
    (val) => {
      if (val.resolutionAction === 'MERGE_SELECTED' || val.resolutionAction === 'MANUAL_OVERRIDE') {
        return val.resolvedValues !== null && Object.keys(val.resolvedValues).length > 0;
      }
      return true;
    },
    { message: 'resolvedValues must be a non-empty object for MERGE_SELECTED or MANUAL_OVERRIDE' }
  );

function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.') || 'body',
    issue: issue.message,
  }));
}

export function createConflictsRouter({ conflictService, requireAuth }) {
  const router = Router();
  router.use(requireAuth);
  router.use(requireRoles('ADMIN', 'SUPERVISOR'));

  router.get('/', async (req, res, next) => {
    try {
      const parsed = listConflictsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return next(new ValidationError('Invalid conflict query parameters.', formatZodIssues(parsed.error)));
      }
      const conflicts = await conflictService.listConflicts(req.user, parsed.data);
      return res.status(200).json({ conflicts });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return next(new ValidationError('Invalid conflict ID.', [{ field: 'id', issue: 'Must be a valid UUID' }]));
      }
      const conflict = await conflictService.getConflictById(req.user, idParsed.data);
      return res.status(200).json({ conflict });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/:id/resolve', requireCsrf, async (req, res, next) => {
    try {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return next(new ValidationError('Invalid conflict ID.', [{ field: 'id', issue: 'Must be a valid UUID' }]));
      }
      const bodyParsed = resolveConflictBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        return next(new ValidationError('Invalid conflict resolution payload.', formatZodIssues(bodyParsed.error)));
      }

      const result = await conflictService.resolveConflict(req.user, idParsed.data, bodyParsed.data);
      res.locals.operationIds = [bodyParsed.data.resolutionOperationId];
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
