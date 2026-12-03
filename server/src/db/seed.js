import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { loadConfig } from '../config/env.js';
import { createPool, withTransaction } from './pool.js';

const __filename = fileURLToPath(import.meta.url);

const DEV_ACCOUNTS = [
  { name: 'System Admin', email: 'admin@fieldsync.local', role: 'ADMIN' },
  { name: 'Lead Supervisor', email: 'supervisor@fieldsync.local', role: 'SUPERVISOR' },
  { name: 'Alex Worker', email: 'worker1@fieldsync.local', role: 'FIELD_WORKER' },
  { name: 'Sam Worker', email: 'worker2@fieldsync.local', role: 'FIELD_WORKER' },
];

export async function seedDevelopmentData(pool, seedPassword) {
  if (!seedPassword || seedPassword.length < 8) {
    throw new Error('DEV_SEED_PASSWORD (min 8 chars) is required to run development seed.');
  }

  const passwordHash = await bcrypt.hash(seedPassword, 10);

  return withTransaction(pool, async (client) => {
    const seededUsers = [];

    for (const account of DEV_ACCOUNTS) {
      const { rows } = await client.query(
        `INSERT INTO users (name, email, password_hash, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (LOWER(email))
         DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role, is_active = true, updated_at = now()
         RETURNING id, name, email, role`,
        [account.name, account.email, passwordHash, account.role]
      );
      seededUsers.push(rows[0]);
    }

    const supervisor = seededUsers.find((u) => u.role === 'SUPERVISOR');
    const worker1 = seededUsers.find((u) => u.email === 'worker1@fieldsync.local');

    const { rows: existingJobs } = await client.query('SELECT id FROM jobs LIMIT 1');
    let sampleJobId = existingJobs[0]?.id ?? null;

    if (!sampleJobId) {
      const { rows: jobRows } = await client.query(
        `INSERT INTO jobs (title, description, equipment_id, location, priority, status, version, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7)
         RETURNING id, title, status, version`,
        [
          'Quarterly Turbine Valve Inspection',
          'Inspect primary pressure relief valve and verify seal integrity.',
          'EQ-TRB-402',
          'Plant Sector B - Bay 4',
          'HIGH',
          'ASSIGNED',
          supervisor.id,
        ]
      );
      sampleJobId = jobRows[0].id;

      await client.query(
        `INSERT INTO job_assignments (job_id, user_id, assigned_by, is_active, version)
         VALUES ($1, $2, $3, true, 1)`,
        [sampleJobId, worker1.id, supervisor.id]
      );

      await client.query(
        `INSERT INTO audit_logs (user_id, entity_type, entity_id, action, old_data, new_data)
         VALUES ($1, 'job', $2, 'DEV_SEED_JOB_CREATED', NULL, $3::jsonb)`,
        [supervisor.id, sampleJobId, JSON.stringify({ status: 'ASSIGNED', assigneeId: worker1.id })]
      );
    }

    return { users: seededUsers.map((u) => ({ id: u.id, email: u.email, role: u.role })), sampleJobId };
  });
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isCli) {
  const config = loadConfig();
  if (config.nodeEnv !== 'development') {
    console.error('Refusing to run dev seed outside NODE_ENV=development.');
    process.exit(1);
  }

  const pool = createPool(config.databaseUrl);
  try {
    const result = await seedDevelopmentData(pool, config.devSeedPassword);
    console.log(JSON.stringify({ event: 'dev_seed_complete', ...result }));
  } finally {
    await pool.end();
  }
}
