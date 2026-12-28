import { Router } from 'express';
import { checkDatabaseReady } from '../db/pool.js';
import { sanitizeErrorForLog } from '../utils/logger.js';

export function createHealthRouter({ pool, logger = null }) {
  const router = Router();

  router.get('/health', (req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'fieldsync-api',
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/ready', async (req, res) => {
    try {
      await checkDatabaseReady(pool);
      res.status(200).json({
        status: 'ready',
        database: 'connected',
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      res.locals.errorCode = 'DATABASE_UNAVAILABLE';
      logger?.error('database_readiness_check_failed', {
        requestId: req.requestId || 'req-unknown',
        route: '/api/ready',
        errorCode: 'DATABASE_UNAVAILABLE',
        error: sanitizeErrorForLog(err),
      });
      res.status(503).json({
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: 'Database readiness check failed.',
          retryable: true,
          requestId: req.requestId || 'req-unknown',
          details: [],
        },
      });
    }
  });

  return router;
}
