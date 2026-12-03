import express, { Router } from 'express';
import { z } from 'zod';
import { requireRoles } from '../middleware/auth.js';
import { requireCsrf } from '../middleware/csrf.js';
import { ValidationError } from '../utils/errors.js';
import { uuidSchema } from '../validators/schemas.js';

const initiateAttachmentSchema = z
  .object({
    attachmentId: z.string().uuid('attachmentId must be a valid UUID'),
    operationId: z.string().uuid('operationId must be a valid UUID'),
    jobId: z.string().uuid('jobId must be a valid UUID'),
    fileName: z.string().trim().min(1, 'fileName is required').max(255),
    mimeType: z.string().trim().min(1).max(128),
    fileSize: z.number().int().positive(),
    checksumSha256: z.string().regex(/^[a-fA-F0-9]{64}$/, 'checksumSha256 must be 64 hex chars'),
  })
  .strict();

const finalizeAttachmentSchema = z
  .object({
    operationId: z.string().uuid('operationId must be a valid UUID'),
    deviceId: z.string().trim().min(1).max(128).optional().default('web-client'),
  })
  .strict();

const reconcileSchema = z
  .object({
    staleOlderThanMs: z.number().int().min(0).optional(),
  })
  .strict()
  .optional()
  .default({});

function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.') || 'body',
    issue: issue.message,
  }));
}

export function createAttachmentsRouter({ attachmentService, requireAuth, maxBytes }) {
  const router = Router();
  router.use(requireAuth);

  router.post('/initiate', requireCsrf, async (req, res, next) => {
    try {
      const parsed = initiateAttachmentSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid attachment initiation payload.', formatZodIssues(parsed.error)));
      }
      const result = await attachmentService.initiateUpload(req.user, parsed.data);
      res.locals.operationIds = [parsed.data.operationId];
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.put(
    '/:id/upload',
    requireCsrf,
    express.raw({ type: '*/*', limit: maxBytes + 4096 }),
    async (req, res, next) => {
      try {
        const idParsed = uuidSchema.safeParse(req.params.id);
        if (!idParsed.success) {
          return next(new ValidationError('Invalid attachment ID.', [{ field: 'id', issue: 'Must be a valid UUID' }]));
        }
        const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const declaredMimeType = req.get('content-type')?.split(';')[0]?.trim() || null;
        const headerChecksumSha256 = req.get('x-attachment-sha256')?.trim() || null;

        const result = await attachmentService.uploadBinary(req.user, idParsed.data, {
          buffer,
          declaredMimeType,
          headerChecksumSha256,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    }
  );

  router.post('/:id/finalize', requireCsrf, async (req, res, next) => {
    try {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return next(new ValidationError('Invalid attachment ID.', [{ field: 'id', issue: 'Must be a valid UUID' }]));
      }
      const parsed = finalizeAttachmentSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid finalization payload.', formatZodIssues(parsed.error)));
      }
      const result = await attachmentService.finalizeUpload(req.user, idParsed.data, parsed.data);
      res.locals.operationIds = [parsed.data.operationId];
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/:id/status', async (req, res, next) => {
    try {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return next(new ValidationError('Invalid attachment ID.', [{ field: 'id', issue: 'Must be a valid UUID' }]));
      }
      const result = await attachmentService.getStatus(req.user, idParsed.data);
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/:id/download', async (req, res, next) => {
    try {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return next(new ValidationError('Invalid attachment ID.', [{ field: 'id', issue: 'Must be a valid UUID' }]));
      }
      const { attachment, buffer, safeFileName } = await attachmentService.downloadAttachment(
        req.user,
        idParsed.data
      );
      res.setHeader('Content-Type', attachment.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Attachment-Sha256', attachment.checksumSha256);
      return res.status(200).send(buffer);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/job/:jobId', async (req, res, next) => {
    try {
      const idParsed = uuidSchema.safeParse(req.params.jobId);
      if (!idParsed.success) {
        return next(new ValidationError('Invalid job ID.', [{ field: 'jobId', issue: 'Must be a valid UUID' }]));
      }
      const attachments = await attachmentService.listForJob(req.user, idParsed.data);
      return res.status(200).json({ attachments });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/reconcile', requireRoles('ADMIN', 'SUPERVISOR'), requireCsrf, async (req, res, next) => {
    try {
      const parsed = reconcileSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return next(new ValidationError('Invalid reconcile payload.', formatZodIssues(parsed.error)));
      }
      const summary = await attachmentService.reconcileOrphans(req.user, parsed.data);
      return res.status(200).json(summary);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
