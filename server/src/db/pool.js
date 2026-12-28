import pg from 'pg';
import { sanitizeErrorForLog } from '../utils/logger.js';

const { Pool } = pg;

export function createPool(databaseUrl, { logger = null } = {}) {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });

  pool.on('error', (err) => {
    logger?.error('database_pool_error', { error: sanitizeErrorForLog(err) });
  });

  return pool;
}

export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors so the original error surfaces
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function checkDatabaseReady(pool) {
  await pool.query('SELECT 1');
}
