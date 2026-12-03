import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import { createAuthMiddleware } from './middleware/auth.js';
import { createErrorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createLoginRateLimiter } from './middleware/rateLimit.js';
import { requestIdMiddleware, requestLoggerMiddleware } from './middleware/requestId.js';
import { createAssignmentRepository } from './repositories/assignmentRepo.js';
import { createAuditRepository } from './repositories/auditRepo.js';
import { createChangeFeedRepository } from './repositories/changeFeedRepo.js';
import { createFieldHistoryRepository } from './repositories/fieldHistoryRepo.js';
import { createJobRepository } from './repositories/jobRepo.js';
import { createUserRepository } from './repositories/userRepo.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createHealthRouter } from './routes/healthRoutes.js';
import { createJobsRouter } from './routes/jobRoutes.js';
import { createAuthService } from './services/authService.js';
import { createJobService } from './services/jobService.js';
import { createLogger } from './utils/logger.js';

export function createApp({ pool, config, logger = createLogger({ silent: config.isTest }), overrides = {} }) {
  const app = express();
  app.disable('x-powered-by');

  const userRepo = overrides.userRepo ?? createUserRepository(pool);
  const jobRepo = overrides.jobRepo ?? createJobRepository(pool);
  const assignmentRepo = overrides.assignmentRepo ?? createAssignmentRepository(pool);
  const auditRepo = overrides.auditRepo ?? createAuditRepository(pool);
  const fieldHistoryRepo = overrides.fieldHistoryRepo ?? createFieldHistoryRepository(pool);
  const changeFeedRepo = overrides.changeFeedRepo ?? createChangeFeedRepository(pool);

  const authService =
    overrides.authService ?? createAuthService({ pool, config, userRepo, auditRepo });
  const jobService =
    overrides.jobService ??
    createJobService({ pool, jobRepo, assignmentRepo, userRepo, auditRepo, fieldHistoryRepo, changeFeedRepo });

  const requireAuth = createAuthMiddleware({ config, userRepo });
  const loginRateLimiter = overrides.loginRateLimiter ?? createLoginRateLimiter(config);

  app.use(requestIdMiddleware);
  app.use(requestLoggerMiddleware(logger));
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
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Request-Id', 'If-Match'],
      exposedHeaders: ['X-Request-Id'],
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: config.bodyLimit }));

  app.use('/api', createHealthRouter({ pool }));
  app.use(
    '/api/auth',
    createAuthRouter({ config, authService, requireAuth, loginRateLimiter })
  );
  app.use('/api/jobs', createJobsRouter({ jobService, requireAuth }));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
