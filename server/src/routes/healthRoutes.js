import { Router } from 'express';
import { checkDatabaseReady } from '../db/pool.js';

export function createHealthRouter({ pool }) {
  const router = Router();

  router.get('/health', (req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'fieldsync-api',
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/ready', async (req, res, next) => {
    try {
      await checkDatabaseReady(pool);
      res.status(200).json({
        status: 'ready',
        database: 'connected',
        timestamp: new Date().toISOString(),
      });
    } catch {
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
