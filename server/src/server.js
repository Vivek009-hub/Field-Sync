import { loadConfig } from './config/env.js';
import { createApp } from './app.js';
import { checkDatabaseReady, createPool } from './db/pool.js';
import { createLogger } from './utils/logger.js';

const config = loadConfig();
const logger = createLogger();
const pool = createPool(config.databaseUrl);

try {
  await checkDatabaseReady(pool);
} catch (err) {
  logger.error('database_startup_check_failed', { message: err.message });
  await pool.end();
  process.exit(1);
}

const app = createApp({ pool, config, logger });
const server = app.listen(config.port, () => {
  logger.info('server_started', {
    port: config.port,
    nodeEnv: config.nodeEnv,
  });
});

async function shutdown(signal) {
  logger.info('server_shutting_down', { signal });
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
