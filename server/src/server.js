import { loadConfig } from './config/env.js';
import { createApp } from './app.js';
import { checkDatabaseReady, createPool } from './db/pool.js';
import { createLogger, sanitizeErrorForLog } from './utils/logger.js';

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });
const pool = createPool(config.databaseUrl, { logger });

try {
  await checkDatabaseReady(pool);
} catch (err) {
  logger.error('database_startup_check_failed', { error: sanitizeErrorForLog(err) });
  await pool.end();
  process.exit(1);
}

const app = createApp({ pool, config, logger });
const server = app.listen(config.port, () => {
  logger.info('server_started', {
    port: config.port,
    nodeEnv: config.nodeEnv,
    logLevel: logger.level,
    storageProvider: config.storageProvider,
  });
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('server_shutting_down', { signal });

  const forceExitTimer = setTimeout(() => {
    logger.error('server_shutdown_timeout', { signal });
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  server.close(async (closeErr) => {
    if (closeErr) {
      logger.error('server_close_error', { error: sanitizeErrorForLog(closeErr) });
    }
    try {
      await pool.end();
    } catch (poolErr) {
      logger.error('database_pool_close_failed', { error: sanitizeErrorForLog(poolErr) });
    }
    clearTimeout(forceExitTimer);
    logger.info('server_stopped', { signal });
    process.exit(closeErr ? 1 : 0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error('unhandled_promise_rejection', { error: sanitizeErrorForLog(reason) });
});
process.on('uncaughtException', (err) => {
  logger.error('uncaught_exception', { error: sanitizeErrorForLog(err) });
  process.exit(1);
});
