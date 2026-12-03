import { Router } from 'express';
import { requireRoles } from '../middleware/auth.js';
import { requireCsrf } from '../middleware/csrf.js';
import { ValidationError } from '../utils/errors.js';
import {
  assignJobSchema,
  createJobSchema,
  listJobsQuerySchema,
  parseExpectedVersionFromDelete,
  updateJobSchema,
  uuidSchema,
} from '../validators/schemas.js';

function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.') || 'body',
    issue: issue.message,
  }));
}

function validateJobIdParam(req) {
  const parsed = uuidSchema.safeParse(req.params.id);
  if (!parsed.success) {
    throw new ValidationError('Invalid job ID.', [{ field: 'id', issue: 'Must be a valid UUID' }]);
  }
  return parsed.data;
}

export function createJobsRouter({ jobService, requireAuth }) {
  const router = Router();

  router.use(requireAuth);

  router.get('/', async (req, res, next) => {
    try {
      const parsed = listJobsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return next(new ValidationError('Invalid query parameters.', formatZodIssues(parsed.error)));
      }

      const jobs = await jobService.listJobs(req.user, parsed.data);
      return res.status(200).json({ jobs });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const jobId = validateJobIdParam(req);
      const job = await jobService.getJobById(req.user, jobId);
      return res.status(200).json({ job });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/', requireCsrf, requireRoles('ADMIN', 'SUPERVISOR'), async (req, res, next) => {
    try {
      const parsed = createJobSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid job creation payload.', formatZodIssues(parsed.error)));
      }

      const job = await jobService.createJob(req.user, parsed.data);
      return res.status(201).json({ job });
    } catch (err) {
      return next(err);
    }
  });

  router.patch('/:id', requireCsrf, async (req, res, next) => {
    try {
      const jobId = validateJobIdParam(req);
      const parsed = updateJobSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid job update payload.', formatZodIssues(parsed.error)));
      }

      const job = await jobService.updateJob(req.user, jobId, parsed.data);
      return res.status(200).json({ job });
    } catch (err) {
      return next(err);
    }
  });

  router.patch('/:id/assign', requireCsrf, requireRoles('ADMIN', 'SUPERVISOR'), async (req, res, next) => {
    try {
      const jobId = validateJobIdParam(req);
      const parsed = assignJobSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid assignment payload.', formatZodIssues(parsed.error)));
      }

      const job = await jobService.assignJob(req.user, jobId, parsed.data);
      return res.status(200).json({ job });
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/:id', requireCsrf, requireRoles('ADMIN', 'SUPERVISOR'), async (req, res, next) => {
    try {
      const jobId = validateJobIdParam(req);
      const versionParsed = parseExpectedVersionFromDelete(req);
      if (!versionParsed.success) {
        return next(
          new ValidationError('expectedVersion (>= 1) is required to delete a job.', [
            { field: 'expectedVersion', issue: 'Provide expectedVersion in body, query, or If-Match header' },
          ])
        );
      }

      const job = await jobService.softDeleteJob(req.user, jobId, versionParsed.data);
      return res.status(200).json({
        deleted: true,
        jobId: job.id,
        version: job.version,
        deletedAt: job.deletedAt,
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
