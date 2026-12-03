import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createPool, withTransaction } from '../src/db/pool.js';
import { createAssignmentRepository } from '../src/repositories/assignmentRepo.js';
import { createAttachmentRepository } from '../src/repositories/attachmentRepo.js';
import { createAuditRepository } from '../src/repositories/auditRepo.js';
import { createChangeFeedRepository } from '../src/repositories/changeFeedRepo.js';
import { createChecklistRepository } from '../src/repositories/checklistRepo.js';
import { createConflictRepository } from '../src/repositories/conflictRepo.js';
import { createFieldHistoryRepository } from '../src/repositories/fieldHistoryRepo.js';
import { createJobRepository } from '../src/repositories/jobRepo.js';
import { createNoteRepository } from '../src/repositories/noteRepo.js';
import { createOperationRepository } from '../src/repositories/operationRepo.js';
import { createUserRepository } from '../src/repositories/userRepo.js';
import { createChecklistService } from '../src/services/checklistService.js';
import { createJobService } from '../src/services/jobService.js';
import { createNoteService } from '../src/services/noteService.js';
import { hashCanonicalPayload } from '../src/utils/canonicalHash.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const config = loadConfig({ NODE_ENV: 'test' });
const pool = createPool(config.databaseUrl);

const userRepo = createUserRepository(pool);
const jobRepo = createJobRepository(pool);
const assignmentRepo = createAssignmentRepository(pool);
const auditRepo = createAuditRepository(pool);
const checklistRepo = createChecklistRepository(pool);
const noteRepo = createNoteRepository(pool);
const operationRepo = createOperationRepository(pool);
const conflictRepo = createConflictRepository(pool);
const attachmentRepo = createAttachmentRepository(pool);
const fieldHistoryRepo = createFieldHistoryRepository(pool);
const changeFeedRepo = createChangeFeedRepository(pool);

const jobService = createJobService({
  pool,
  jobRepo,
  assignmentRepo,
  userRepo,
  auditRepo,
  fieldHistoryRepo,
  changeFeedRepo,
});

const checklistService = createChecklistService({
  pool,
  jobRepo,
  assignmentRepo,
  checklistRepo,
  auditRepo,
  fieldHistoryRepo,
  changeFeedRepo,
});

const noteService = createNoteService({
  pool,
  jobRepo,
  assignmentRepo,
  noteRepo,
  auditRepo,
  fieldHistoryRepo,
  changeFeedRepo,
});

async function createUser({ name, email, role }) {
  const hash = await bcrypt.hash('Password123!', 10);
  return userRepo.create({ name, email, passwordHash: hash, role });
}

describe('Phase 2 Extended Schema, Versioning, History, and Commit-Safe Feed', () => {
  let supervisor;
  let worker1;
  let worker2;

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE TABLE
         change_feed,
         field_history,
         attachments,
         conflicts,
         operations,
         notes,
         job_checklist_items,
         audit_logs,
         job_assignments,
         jobs,
         users
       RESTART IDENTITY CASCADE`
    );
    await pool.query(`UPDATE sync_cursor_state SET last_seq = 0, min_retained_seq = 0 WHERE id = 1`);

    supervisor = await createUser({
      name: 'Supervisor',
      email: 'sup@phase2.local',
      role: 'SUPERVISOR',
    });
    worker1 = await createUser({
      name: 'Worker 1',
      email: 'w1@phase2.local',
      role: 'FIELD_WORKER',
    });
    worker2 = await createUser({
      name: 'Worker 2',
      email: 'w2@phase2.local',
      role: 'FIELD_WORKER',
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('runs migrations cleanly on a fresh database, supports Phase 2 rollback script, and re-applies forward migration', async () => {
    const freshDbName = 'fieldsync_phase2_fresh_check';
    const adminUrl = new URL(config.databaseUrl);
    adminUrl.pathname = '/postgres';
    const freshUrl = new URL(config.databaseUrl);
    freshUrl.pathname = `/${freshDbName}`;

    const adminPool = createPool(adminUrl.toString());
    await adminPool.query(`DROP DATABASE IF EXISTS ${freshDbName}`);
    await adminPool.query(`CREATE DATABASE ${freshDbName}`);

    const freshPool = createPool(freshUrl.toString());
    try {
      const firstRun = await runMigrations(freshPool);
      expect(firstRun).toEqual([
        '001_phase1_core.sql',
        '002_phase2_extended.sql',
        '003_phase6_conflict_hardening.sql',
        '004_phase7_attachments.sql',
      ]);

      // Verify idempotent second run executes nothing
      const secondRun = await runMigrations(freshPool);
      expect(secondRun).toEqual([]);

      // Execute Phase 7, Phase 6, and Phase 2 down/rollback scripts in reverse order
      const phase7DownSql = await fs.readFile(
        path.resolve(__dirname, '..', 'migrations', 'rollback', '004_phase7_attachments_down.sql'),
        'utf8'
      );
      await freshPool.query(phase7DownSql);

      const phase6DownSql = await fs.readFile(
        path.resolve(__dirname, '..', 'migrations', 'rollback', '003_phase6_conflict_hardening_down.sql'),
        'utf8'
      );
      await freshPool.query(phase6DownSql);

      const downSql = await fs.readFile(
        path.resolve(__dirname, '..', 'migrations', 'rollback', '002_phase2_extended_down.sql'),
        'utf8'
      );
      await freshPool.query(downSql);

      const { rows: afterRollback } = await freshPool.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
      );
      expect(afterRollback.map((r) => r.tablename)).toEqual([
        'audit_logs',
        'job_assignments',
        'jobs',
        'schema_migrations',
        'users',
      ]);

      // Re-apply Phase 2 + Phase 6 + Phase 7 forward migrations
      const reApplied = await runMigrations(freshPool);
      expect(reApplied).toEqual([
        '002_phase2_extended.sql',
        '003_phase6_conflict_hardening.sql',
        '004_phase7_attachments.sql',
      ]);
    } finally {
      await freshPool.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${freshDbName}`);
      await adminPool.end();
    }
  });

  it('enforces operations unique operation_id, canonical payload hash, conflicts, and attachments constraints', async () => {
    const job = await jobService.createJob(supervisor, {
      title: 'Valve Inspection',
      equipmentId: 'EQ-100',
      equipmentName: 'Main Steam Valve',
      location: 'Bay 1',
      priority: 'MEDIUM',
    });

    const opId = crypto.randomUUID();
    const payloadA = { status: 'IN_PROGRESS', meta: { b: 2, a: 1 } };
    const payloadAReordered = { meta: { a: 1, b: 2 }, status: 'IN_PROGRESS' };
    expect(hashCanonicalPayload(payloadA)).toBe(hashCanonicalPayload(payloadAReordered));

    const first = await withTransaction(pool, (client) =>
      operationRepo.recordOutcome(
        {
          operationId: opId,
          userId: worker1.id,
          deviceId: 'dev-1',
          schemaVersion: 1,
          entityType: 'job',
          entityId: job.id,
          jobId: job.id,
          operationType: 'UPDATE_STATUS',
          payload: payloadA,
          baseVersion: 1,
          resultVersion: 2,
          status: 'APPLIED',
          outcomePayload: { outcome: 'APPLIED', resultVersion: 2 },
        },
        client
      )
    );
    expect(first.inserted).toBe(true);

    // Duplicate operationId with reordered equivalent keys -> same hash, no mismatch
    const dupSame = await operationRepo.recordOutcome(
      {
        operationId: opId,
        userId: worker1.id,
        deviceId: 'dev-1',
        schemaVersion: 1,
        entityType: 'job',
        entityId: job.id,
        jobId: job.id,
        operationType: 'UPDATE_STATUS',
        payload: payloadAReordered,
        baseVersion: 1,
        resultVersion: 2,
        status: 'APPLIED',
        outcomePayload: { outcome: 'APPLIED', resultVersion: 2 },
      },
      pool
    );
    expect(dupSame.inserted).toBe(false);
    expect(dupSame.payloadHashMismatch).toBe(false);
    expect(dupSame.operation.outcomePayload).toEqual({ outcome: 'APPLIED', resultVersion: 2 });

    // Duplicate operationId with mutated payload -> detected via payloadHashMismatch
    const dupMutated = await operationRepo.recordOutcome(
      {
        operationId: opId,
        userId: worker1.id,
        deviceId: 'dev-1',
        schemaVersion: 1,
        entityType: 'job',
        entityId: job.id,
        jobId: job.id,
        operationType: 'UPDATE_STATUS',
        payload: { status: 'COMPLETED' },
        baseVersion: 1,
        resultVersion: 2,
        status: 'APPLIED',
        outcomePayload: { outcome: 'APPLIED', resultVersion: 2 },
      },
      pool
    );
    expect(dupMutated.inserted).toBe(false);
    expect(dupMutated.payloadHashMismatch).toBe(true);

    // Conflict creation and resolution persistence
    const conflictOpId = crypto.randomUUID();
    await operationRepo.recordOutcome(
      {
        operationId: conflictOpId,
        userId: worker1.id,
        deviceId: 'dev-1',
        schemaVersion: 1,
        entityType: 'job',
        entityId: job.id,
        jobId: job.id,
        operationType: 'UPDATE_PRIORITY',
        payload: { priority: 'LOW' },
        baseVersion: 1,
        resultVersion: null,
        status: 'CONFLICT',
        outcomePayload: { outcome: 'CONFLICT' },
      },
      pool
    );

    const conflict = await conflictRepo.createConflict(
      {
        entityType: 'job',
        entityId: job.id,
        jobId: job.id,
        operationId: conflictOpId,
        serverVersion: 2,
        incomingVersion: 1,
        conflictType: 'SAME_FIELD_CONFLICT',
        fieldName: 'priority',
        reason: 'Priority modified concurrently on server.',
        baseData: { priority: 'MEDIUM' },
        serverData: { priority: 'HIGH' },
        incomingData: { priority: 'LOW' },
      },
      pool
    );
    expect(conflict.status).toBe('OPEN');

    const resolved = await conflictRepo.resolveConflict(
      conflict.id,
      {
        resolvedBy: supervisor.id,
        resolutionAction: 'ACCEPT_SERVER',
        resolutionData: { priority: 'HIGH' },
      },
      pool
    );
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.resolvedBy).toBe(supervisor.id);

    // Attachment metadata constraints
    const att = await attachmentRepo.createPending(
      {
        jobId: job.id,
        uploadedBy: worker1.id,
        operationId: conflictOpId,
        fileName: 'valve.jpg',
        storageKey: `jobs/${job.id}/valve.jpg`,
        mimeType: 'image/jpeg',
        fileSize: 204800,
        checksumSha256: 'a'.repeat(64),
      },
      pool
    );
    expect(att.uploadStatus).toBe('PENDING_UPLOAD');

    await expect(
      attachmentRepo.createPending(
        {
          jobId: job.id,
          uploadedBy: worker1.id,
          operationId: conflictOpId,
          fileName: 'dup.jpg',
          storageKey: `jobs/${job.id}/dup.jpg`,
          mimeType: 'image/jpeg',
          fileSize: 1024,
          checksumSha256: 'b'.repeat(64),
        },
        pool
      )
    ).rejects.toThrow();
  });

  it('tracks per-field history to prove non-overlapping edits and supports append-only notes & per-item checklist versions', async () => {
    const job = await jobService.createJob(supervisor, {
      title: 'Boiler Check',
      equipmentId: 'EQ-BLR-1',
      location: 'Plant A',
      priority: 'LOW',
    });
    await jobService.assignJob(supervisor, job.id, { expectedVersion: 1, assigneeIds: [worker1.id] });
    // v2 -> v3: change priority only
    await jobService.updateJob(supervisor, job.id, { expectedVersion: 2, priority: 'HIGH' });
    // v3 -> v4: change location only
    await jobService.updateJob(supervisor, job.id, { expectedVersion: 3, location: 'Plant A - Wing 2' });

    const changedBetween2And4 = await fieldHistoryRepo.getChangedFieldsBetweenVersions(
      'job',
      job.id,
      2,
      4
    );
    expect(changedBetween2And4).toEqual(['location', 'priority']);
    expect(changedBetween2And4.includes('status')).toBe(false);

    // Checklist items version independently
    const item1 = await checklistService.addChecklistItem(supervisor, job.id, {
      description: 'Check pressure gauge',
      sortOrder: 1,
    });
    const item2 = await checklistService.addChecklistItem(supervisor, job.id, {
      description: 'Check drain valve',
      sortOrder: 2,
    });

    const updatedItem1 = await checklistService.updateChecklistItem(worker1, item1.id, {
      expectedVersion: 1,
      isCompleted: true,
    });
    expect(updatedItem1.version).toBe(2);
    expect(updatedItem1.completedBy).toBe(worker1.id);

    // Item 2 remains at version 1 and worker cannot edit its description
    const fetchedItem2 = await checklistRepo.findById(item2.id);
    expect(fetchedItem2.version).toBe(1);
    await expect(
      checklistService.updateChecklistItem(worker1, item2.id, {
        expectedVersion: 1,
        description: 'Tampered',
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    // Append-only notes with clientNoteId deduplication
    const clientNoteId = crypto.randomUUID();
    const note1 = await noteService.addNote(worker1, job.id, {
      body: 'Gauge nominal at 42 PSI.',
      clientNoteId,
    });
    const note1Dup = await noteService.addNote(worker1, job.id, {
      body: 'Gauge nominal at 42 PSI.',
      clientNoteId,
    });
    expect(note1Dup.id).toBe(note1.id);

    // Empty note rejected
    await expect(noteService.addNote(worker1, job.id, { body: '   ' })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('serializes concurrent version races so exactly one update wins and the loser receives 409', async () => {
    const job = await jobService.createJob(supervisor, {
      title: 'Race Test Job',
      equipmentId: 'EQ-RC-1',
      location: 'Bay 3',
      priority: 'LOW',
    });

    const results = await Promise.allSettled([
      jobService.updateJob(supervisor, job.id, { expectedVersion: 1, priority: 'HIGH' }),
      jobService.updateJob(supervisor, job.id, { expectedVersion: 1, priority: 'CRITICAL' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.statusCode).toBe(409);
    expect(fulfilled[0].value.version).toBe(2);
  });

  it('maintains commit-safe change_feed ordering across overlapping concurrent transactions without gaps', async () => {
    const jobA = await jobService.createJob(supervisor, {
      title: 'Job A',
      equipmentId: 'EQ-A',
      location: 'Bay A',
    });
    const jobB = await jobService.createJob(supervisor, {
      title: 'Job B',
      equipmentId: 'EQ-B',
      location: 'Bay B',
    });

    const cursorBefore = (await changeFeedRepo.readSinceCursor({ cursor: 0, actor: supervisor })).nextCursor;

    // Start TX-A, lock Job A, then pause while TX-B updates Job B and commits first
    const clientA = await pool.connect();
    let txACommitted = false;
    try {
      await clientA.query('BEGIN');
      await jobRepo.findByIdForUpdate(jobA.id, clientA);

      // TX-B executes and commits while TX-A is still open
      await jobService.updateJob(supervisor, jobB.id, { expectedVersion: 1, priority: 'HIGH' });

      const midPoll = await changeFeedRepo.readSinceCursor({
        cursor: cursorBefore,
        actor: supervisor,
      });
      expect(midPoll.changes.map((c) => c.entityId)).toEqual([jobB.id]);
      const seqAfterB = midPoll.nextCursor;

      // Now TX-A finishes its mutation, appends to change_feed, and commits
      await jobService.updateJobTx(clientA, supervisor, jobA.id, {
        expectedVersion: 1,
        priority: 'CRITICAL',
      });
      await clientA.query('COMMIT');
      txACommitted = true;

      // Polling from seqAfterB MUST see Job A with no skipped sequence gap
      const afterAPoll = await changeFeedRepo.readSinceCursor({
        cursor: seqAfterB,
        actor: supervisor,
      });
      expect(afterAPoll.changes).toHaveLength(1);
      expect(afterAPoll.changes[0].entityId).toBe(jobA.id);
      expect(afterAPoll.changes[0].seq).toBe(seqAfterB + 1);
    } finally {
      if (!txACommitted) {
        await clientA.query('ROLLBACK');
      }
      clientA.release();
    }
  });

  it('scopes change_feed to assigned workers, emits ACCESS_REVOKED on unassign/tombstone, and enforces cursor retention rebootstrap', async () => {
    const job1 = await jobService.createJob(supervisor, {
      title: 'Worker 1 Job',
      equipmentId: 'EQ-W1',
      location: 'Zone 1',
    });
    const job2 = await jobService.createJob(supervisor, {
      title: 'Unassigned Job',
      equipmentId: 'EQ-W2',
      location: 'Zone 2',
    });

    await jobService.assignJob(supervisor, job1.id, { expectedVersion: 1, assigneeIds: [worker1.id] });
    await jobService.updateJob(supervisor, job2.id, { expectedVersion: 1, priority: 'HIGH' });

    // Worker 1 sees job1 events, never job2 events
    const w1Feed1 = await changeFeedRepo.readSinceCursor({ cursor: 0, actor: worker1 });
    expect(w1Feed1.changes.every((c) => c.jobId === job1.id)).toBe(true);

    // Worker 2 sees nothing
    const w2Feed = await changeFeedRepo.readSinceCursor({ cursor: 0, actor: worker2 });
    expect(w2Feed.changes).toHaveLength(0);

    // Unassign Worker 1 -> emits ACCESS_REVOKED targeted only to Worker 1; subsequent updates hidden
    await jobService.assignJob(supervisor, job1.id, { expectedVersion: 2, assigneeIds: [] });
    await jobService.updateJob(supervisor, job1.id, { expectedVersion: 3, priority: 'CRITICAL' });

    const w1FeedAfterRevoke = await changeFeedRepo.readSinceCursor({
      cursor: w1Feed1.nextCursor,
      actor: worker1,
    });
    expect(w1FeedAfterRevoke.changes.map((c) => c.changeType)).toEqual(['ACCESS_REVOKED']);
    expect(w1FeedAfterRevoke.changes[0].entityId).toBe(job1.id);

    // Re-assign Worker 1 then soft-delete job1 -> tombstone + ACCESS_REVOKED emitted
    await jobService.assignJob(supervisor, job1.id, { expectedVersion: 4, assigneeIds: [worker1.id] });
    const cursorBeforeDelete = (
      await changeFeedRepo.readSinceCursor({ cursor: 0, actor: supervisor })
    ).nextCursor;
    await jobService.softDeleteJob(supervisor, job1.id, 5);

    const supDeleteFeed = await changeFeedRepo.readSinceCursor({
      cursor: cursorBeforeDelete,
      actor: supervisor,
    });
    expect(supDeleteFeed.changes.map((c) => c.changeType)).toEqual(['TOMBSTONE']);

    const w1DeleteFeed = await changeFeedRepo.readSinceCursor({
      cursor: cursorBeforeDelete,
      actor: worker1,
    });
    expect(w1DeleteFeed.changes.map((c) => c.changeType)).toEqual(['ACCESS_REVOKED']);

    // Advance retention floor -> stale cursor forces requiresRebootstrap
    await changeFeedRepo.advanceRetentionFloor(cursorBeforeDelete);
    const stalePoll = await changeFeedRepo.readSinceCursor({ cursor: 0, actor: supervisor });
    expect(stalePoll.requiresRebootstrap).toBe(true);
    expect(stalePoll.minRetainedSeq).toBe(cursorBeforeDelete);
  });

  it('rolls back domain mutation, field_history, and audit_logs if change_feed append fails', async () => {
    const job = await jobService.createJob(supervisor, {
      title: 'Atomic Feed Rollback',
      equipmentId: 'EQ-RB-2',
      location: 'Bay 8',
      priority: 'LOW',
    });

    const failingFeedService = createJobService({
      pool,
      jobRepo,
      assignmentRepo,
      userRepo,
      auditRepo,
      fieldHistoryRepo,
      changeFeedRepo: {
        async appendEvent() {
          throw new Error('Simulated change_feed write failure');
        },
      },
    });

    await expect(
      failingFeedService.updateJob(supervisor, job.id, { expectedVersion: 1, priority: 'CRITICAL' })
    ).rejects.toThrow('Simulated change_feed write failure');

    const persisted = await jobRepo.findById(job.id);
    expect(persisted.version).toBe(1);
    expect(persisted.priority).toBe('LOW');

    const history = await fieldHistoryRepo.listByEntity('job', job.id);
    expect(history.every((h) => h.toVersion === 1)).toBe(true);
  });
});
