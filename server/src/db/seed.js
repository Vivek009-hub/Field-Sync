import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { loadConfig } from '../config/env.js';
import { createChangeFeedRepository } from '../repositories/changeFeedRepo.js';
import { createFieldHistoryRepository } from '../repositories/fieldHistoryRepo.js';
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
  const fieldHistoryRepo = createFieldHistoryRepository(pool);
  const changeFeedRepo = createChangeFeedRepository(pool);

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
        `INSERT INTO jobs (title, description, equipment_id, equipment_name, location, priority, status, version, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8)
         RETURNING id, title, status, version`,
        [
          'Quarterly Turbine Valve Inspection',
          'Inspect primary pressure relief valve and verify seal integrity.',
          'EQ-TRB-402',
          'Primary Steam Relief Valve',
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

      await fieldHistoryRepo.recordFieldChanges(
        [
          {
            entityType: 'job',
            entityId: sampleJobId,
            fieldName: 'status',
            fromVersion: 0,
            toVersion: 1,
            oldValue: null,
            newValue: 'ASSIGNED',
            changedBy: supervisor.id,
          },
        ],
        client
      );

      await client.query(
        `INSERT INTO audit_logs (user_id, entity_type, entity_id, action, old_data, new_data)
         VALUES ($1, 'job', $2, 'DEV_SEED_JOB_CREATED', NULL, $3::jsonb)`,
        [supervisor.id, sampleJobId, JSON.stringify({ status: 'ASSIGNED', assigneeId: worker1.id })]
      );

      await changeFeedRepo.appendEvent(
        {
          entityType: 'job',
          entityId: sampleJobId,
          jobId: sampleJobId,
          changeType: 'UPSERT',
          newVersion: 1,
        },
        client
      );
    }

    // Seed Phase 2 checklist items and append-only note if none exist for sampleJobId
    const { rows: existingChecklist } = await client.query(
      'SELECT id FROM job_checklist_items WHERE job_id = $1 LIMIT 1',
      [sampleJobId]
    );
    if (existingChecklist.length === 0) {
      const checklistSeeds = [
        { description: 'Verify isolation valve lock-out tag-out', sortOrder: 1 },
        { description: 'Measure upstream pressure gauge reading', sortOrder: 2 },
        { description: 'Inspect flange bolts and gasket surface', sortOrder: 3 },
      ];
      for (const item of checklistSeeds) {
        const { rows: itemRows } = await client.query(
          `INSERT INTO job_checklist_items (job_id, description, sort_order, is_completed, version)
           VALUES ($1, $2, $3, false, 1)
           RETURNING id, version`,
          [sampleJobId, item.description, item.sortOrder]
        );
        await changeFeedRepo.appendEvent(
          {
            entityType: 'checklist_item',
            entityId: itemRows[0].id,
            jobId: sampleJobId,
            changeType: 'UPSERT',
            newVersion: itemRows[0].version,
          },
          client
        );
      }
    }

    const { rows: existingNotes } = await client.query(
      'SELECT id FROM notes WHERE job_id = $1 LIMIT 1',
      [sampleJobId]
    );
    if (existingNotes.length === 0) {
      const { rows: noteRows } = await client.query(
        `INSERT INTO notes (job_id, author_id, body, version)
         VALUES ($1, $2, $3, 1)
         RETURNING id, version`,
        [
          sampleJobId,
          supervisor.id,
          'Initial baseline inspection scheduled; bring calibrated pressure manometer.',
        ]
      );
      await changeFeedRepo.appendEvent(
        {
          entityType: 'note',
          entityId: noteRows[0].id,
          jobId: sampleJobId,
          changeType: 'UPSERT',
          newVersion: noteRows[0].version,
        },
        client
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
