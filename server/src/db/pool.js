import pg from 'pg';

const { Pool } = pg;

export function createPool(databaseUrl) {
  return new Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });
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
