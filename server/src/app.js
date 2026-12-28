import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import { createAuthMiddleware } from './middleware/auth.js';
import { createErrorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createFaultInjectionMiddleware } from './middleware/faultInjection.js';
import { createLoginRateLimiter } from './middleware/rateLimit.js';
import { requestIdMiddleware, requestLoggerMiddleware } from './middleware/requestId.js';
import { createAssignmentRepository } from './repositories/assignmentRepo.js';
import { createAttachmentRepository } from './repositories/attachmentRepo.js';
import { createAuditRepository } from './repositories/auditRepo.js';
import { createChangeFeedRepository } from './repositories/changeFeedRepo.js';
import { createChecklistRepository } from './repositories/checklistRepo.js';
import { createConflictRepository } from './repositories/conflictRepo.js';
import { createFieldHistoryRepository } from './repositories/fieldHistoryRepo.js';
import { createJobRepository } from './repositories/jobRepo.js';
import { createNoteRepository } from './repositories/noteRepo.js';
import { createOperationRepository } from './repositories/operationRepo.js';
import { createUserRepository } from './repositories/userRepo.js';
import { createAttachmentsRouter } from './routes/attachmentRoutes.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createConflictsRouter } from './routes/conflictRoutes.js';
import { createHealthRouter } from './routes/healthRoutes.js';
import { createJobsRouter } from './routes/jobRoutes.js';
import { createSyncRouter } from './routes/syncRoutes.js';
import { createAttachmentService } from './services/attachmentService.js';
import { createAuthService } from './services/authService.js';
import { createChecklistService } from './services/checklistService.js';
import { createConflictService } from './services/conflictService.js';
import { createJobService } from './services/jobService.js';
import { createNoteService } from './services/noteService.js';
import { createSyncService } from './services/syncService.js';
import { createObjectStorageAdapter } from './storage/objectStorageAdapter.js';
import { createLogger } from './utils/logger.js';

export function createApp({
  pool,
  config,
  logger = createLogger({ level: config.logLevel }),
  overrides = {},
}) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy > 0) {
    app.set('trust proxy', config.trustProxy);
  }

  const userRepo = overrides.userRepo ?? createUserRepository(pool);
  const jobRepo = overrides.jobRepo ?? createJobRepository(pool);
  const assignmentRepo = overrides.assignmentRepo ?? createAssignmentRepository(pool);
  const auditRepo = overrides.auditRepo ?? createAuditRepository(pool);
  const fieldHistoryRepo = overrides.fieldHistoryRepo ?? createFieldHistoryRepository(pool);
  const changeFeedRepo = overrides.changeFeedRepo ?? createChangeFeedRepository(pool);
  const checklistRepo = overrides.checklistRepo ?? createChecklistRepository(pool);
  const noteRepo = overrides.noteRepo ?? createNoteRepository(pool);
  const operationRepo = overrides.operationRepo ?? createOperationRepository(pool);
  const conflictRepo = overrides.conflictRepo ?? createConflictRepository(pool);
  const attachmentRepo = overrides.attachmentRepo ?? createAttachmentRepository(pool);
  const objectStorage = overrides.objectStorage ?? createObjectStorageAdapter(config);

  const authService =
    overrides.authService ?? createAuthService({ pool, config, userRepo, auditRepo });
  const jobService =
    overrides.jobService ??
    createJobService({ pool, jobRepo, assignmentRepo, userRepo, auditRepo, fieldHistoryRepo, changeFeedRepo });
  const checklistService =
    overrides.checklistService ??
    createChecklistService({ pool, jobRepo, assignmentRepo, checklistRepo, auditRepo, fieldHistoryRepo, changeFeedRepo });
  const noteService =
    overrides.noteService ??
    createNoteService({ pool, jobRepo, assignmentRepo, noteRepo, auditRepo, fieldHistoryRepo, changeFeedRepo });
  const syncService =
    overrides.syncService ??
    createSyncService({
      pool,
      jobRepo,
      checklistRepo,
      assignmentRepo,
      operationRepo,
      conflictRepo,
      auditRepo,
      fieldHistoryRepo,
      changeFeedRepo,
      jobService,
      checklistService,
      noteService,
    });
  const conflictService =
    overrides.conflictService ??
    createConflictService({
      pool,
      conflictRepo,
      operationRepo,
      jobRepo,
      checklistRepo,
      auditRepo,
      changeFeedRepo,
      jobService,
      checklistService,
    });
  const attachmentService =
    overrides.attachmentService ??
    createAttachmentService({
      pool,
      config,
      attachmentRepo,
      jobRepo,
      assignmentRepo,
      operationRepo,
      auditRepo,
      fieldHistoryRepo,
      changeFeedRepo,
      objectStorage,
      logger,
    });

  const requireAuth = createAuthMiddleware({ config, userRepo });
  const loginRateLimiter = overrides.loginRateLimiter ?? createLoginRateLimiter(config);

  app.use(requestIdMiddleware);
  app.use(requestLoggerMiddleware(logger, { logHealthChecks: config.logHealthChecks }));
  app.use(helmet());

  const allowedOrigins = new Set(config.corsOrigins);
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Origin not allowed by CORS'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'X-CSRF-Token',
        'X-Request-Id',
        'If-Match',
        'X-Attachment-Sha256',
        ...(!config.isProduction && config.enableFaultInjection ? ['X-FieldSync-Fault'] : []),
      ],
      exposedHeaders: ['X-Request-Id'],
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: config.bodyLimit }));
  if (!config.isProduction && config.enableFaultInjection) {
    app.use(createFaultInjectionMiddleware({ config, controller: overrides.faultController ?? null }));
  }

  app.use('/api', createHealthRouter({ pool, logger }));
  app.use(
    '/api/auth',
    createAuthRouter({ config, authService, requireAuth, loginRateLimiter })
  );
  app.use('/api/jobs', createJobsRouter({ jobService, requireAuth }));
  app.use('/api/sync', createSyncRouter({ syncService, requireAuth, logger }));
  app.use('/api/conflicts', createConflictsRouter({ conflictService, requireAuth }));
  app.use(
    '/api/attachments',
    createAttachmentsRouter({
      attachmentService,
      requireAuth,
      maxBytes: config.attachmentMaxBytes,
    })
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
