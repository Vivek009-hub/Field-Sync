// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { getUserDatabase, resetDbCacheForTests } from '../src/db/database.js';
import { captureLocalAttachment } from '../src/services/attachmentService.js';
import {
  bootstrapSnapshotsIntoDb,
  createLocalEditService,
} from '../src/services/localEditService.js';
import {
  ATTACHMENT_STATES,
  createAttachmentQueueRepository,
} from '../src/sync/attachmentQueueRepo.js';
import { PermanentSyncError } from '../src/sync/httpSyncTransport.js';
import { ACTIVE_UNACKNOWLEDGED_STATES, QUEUE_STATES } from '../src/sync/queueRepo.js';
import { createSyncEngine } from '../src/sync/syncEngine.js';
import {
  computePercentiles,
  createFaultInjectingTransport,
  createSeededRng,
} from './helpers/faultHarness.js';

const WORKER = { id: 'w-rel-1', name: 'Rel Worker', email: 'wrel@local', role: 'FIELD_WORKER' };

function createInitialServerJob() {
  return {
    id: 'job-rel-1',
    title: 'Phase 8 Chaos Pump',
    description: 'Stress and recovery turbine',
    equipmentId: 'EQ-REL-100',
    location: 'Vault 8',
    priority: 'MEDIUM',
    status: 'ASSIGNED',
    version: 2,
    updatedAt: '2026-12-03T10:00:00.000Z',
    assignees: [{ userId: WORKER.id }],
    checklistItems: [
      { id: 'chk-r1', jobId: 'job-rel-1', description: 'Step 1', sortOrder: 1, isCompleted: false, version: 1 },
      { id: 'chk-r2', jobId: 'job-rel-1', description: 'Step 2', sortOrder: 2, isCompleted: false, version: 1 },
    ],
    notes: [],
    attachments: [],
  };
}

function createDeterministicServerSimulator() {
  let seq = 1;
  const job = createInitialServerJob();
  const feed = [];
  const opReceipts = new Map();
  const stagedObjects = new Map();
  const attMeta = new Map();

  return {
    getJob() {
      return structuredClone(job);
    },
    getReceiptCount() {
      return opReceipts.size;
    },
    getVerifiedAttachmentCount() {
      return job.attachments.length;
    },
    transport: {
      async bootstrap() {
        return {
          serverTime: new Date().toISOString(),
          syncCursor: seq,
          minRetainedSeq: 0,
          jobs: [structuredClone(job)],
        };
      },

      async pullChanges(cursor = 0, limit = 50) {
        const changes = feed.filter((c) => c.seq > cursor).slice(0, limit);
        return {
          serverTime: new Date().toISOString(),
          requiresRebootstrap: false,
          nextCursor: Math.max(cursor, seq),
          hasMore: false,
          changes,
          snapshots: changes.length ? { [job.id]: structuredClone(job) } : {},
          resolvedOperations: [],
        };
      },

      async pushBatch(operations) {
        const results = [];
        for (const op of operations) {
          if (opReceipts.has(op.operationId)) {
            results.push({ ...opReceipts.get(op.operationId), duplicate: true });
            continue;
          }

          let outcome;
          if (op.operationType === 'UPDATE_STATUS') {
            job.status = op.payload.status;
            job.version += 1;
            seq += 1;
            feed.push({ seq, entityType: 'job', entityId: job.id, jobId: job.id, changeType: 'UPSERT', newVersion: job.version });
            outcome = {
              operationId: op.operationId,
              outcome: 'APPLIED',
              duplicate: false,
              entityType: 'job',
              entityId: job.id,
              resultVersion: job.version,
              processedAt: new Date().toISOString(),
            };
          } else if (op.operationType === 'UPDATE_CHECKLIST_ITEM') {
            const target = job.checklistItems.find((c) => c.id === op.entityId);
            target.isCompleted = Boolean(op.payload.isCompleted);
            target.version += 1;
            seq += 1;
            feed.push({ seq, entityType: 'checklist_item', entityId: target.id, jobId: job.id, changeType: 'UPSERT', newVersion: target.version });
            outcome = {
              operationId: op.operationId,
              outcome: 'APPLIED',
              duplicate: false,
              entityType: 'checklist_item',
              entityId: target.id,
              resultVersion: target.version,
              processedAt: new Date().toISOString(),
            };
          } else if (op.operationType === 'ADD_NOTE') {
            job.notes.push({
              id: op.entityId,
              jobId: job.id,
              authorId: WORKER.id,
              body: op.payload.body,
              clientNoteId: op.payload.clientNoteId || op.entityId,
              version: 1,
              createdAt: new Date().toISOString(),
            });
            seq += 1;
            feed.push({ seq, entityType: 'note', entityId: op.entityId, jobId: job.id, changeType: 'UPSERT', newVersion: 1 });
            outcome = {
              operationId: op.operationId,
              outcome: 'APPLIED',
              duplicate: false,
              entityType: 'note',
              entityId: op.entityId,
              resultVersion: 1,
              processedAt: new Date().toISOString(),
            };
          }

          opReceipts.set(op.operationId, outcome);
          results.push(outcome);
        }
        return { serverTime: new Date().toISOString(), results };
      },

      async getAttachmentStatus(attachmentId) {
        const meta = attMeta.get(attachmentId);
        if (!meta) {
          throw new PermanentSyncError('Not found', { status: 404, code: 'ATTACHMENT_NOT_FOUND' });
        }
        const staged = stagedObjects.get(attachmentId);
        return {
          attachment: meta,
          objectExists: Boolean(staged),
          canFinalize: meta.uploadStatus !== 'VERIFIED' && Boolean(staged),
        };
      },

      async initiateAttachment(payload) {
        if (!attMeta.has(payload.attachmentId)) {
          attMeta.set(payload.attachmentId, {
            id: payload.attachmentId,
            jobId: payload.jobId,
            fileName: payload.fileName,
            mimeType: payload.mimeType,
            fileSize: payload.fileSize,
            checksumSha256: payload.checksumSha256,
            uploadStatus: 'PENDING_UPLOAD',
            verifiedAt: null,
          });
        }
        return { attachment: attMeta.get(payload.attachmentId), duplicate: false };
      },

      async uploadAttachmentBinary(attachmentId, blob) {
        stagedObjects.set(attachmentId, { size: blob.size });
        const meta = attMeta.get(attachmentId);
        meta.uploadStatus = 'UPLOADING';
        return { attachment: meta };
      },

      async finalizeAttachment(attachmentId) {
        const meta = attMeta.get(attachmentId);
        if (meta.uploadStatus === 'VERIFIED') {
          return { attachment: meta, duplicate: true };
        }
        meta.uploadStatus = 'VERIFIED';
        meta.verifiedAt = new Date().toISOString();
        job.attachments.push({ ...meta });
        seq += 1;
        feed.push({ seq, entityType: 'attachment', entityId: attachmentId, jobId: job.id, changeType: 'UPSERT', newVersion: 1 });
        return { attachment: meta, duplicate: false };
      },
    },
  };
}

function makeTestPngFile(name, idx) {
  return new File(
    [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, idx & 0xff, 77])],
    name,
    { type: 'image/png' }
  );
}

describe('Phase 8 Client Seeded Chaos, Multi-Tab Lock Contention & Latency Metrics', () => {
  let db;
  let editService;

  beforeEach(async () => {
    await resetDbCacheForTests();
    db = getUserDatabase(WORKER.id);
    await db.syncLocks.clear();
    editService = createLocalEditService(db);
  });

  it('converges 100% under seeded chaotic faults (503, 429, timeouts, post-commit response drops, attachment aborts) with 0 lost ops and 0 duplicates', async () => {
    const sim = createDeterministicServerSimulator();
    const boot = await sim.transport.bootstrap();
    await bootstrapSnapshotsIntoDb(db, boot.jobs, boot.syncCursor);

    const rng = createSeededRng(88421);
    const TOTAL_NOTES = 30;
    const expectedOpIds = new Set();

    await editService.updateJobStatus(WORKER, 'job-rel-1', 'IN_PROGRESS');
    for (let i = 0; i < TOTAL_NOTES; i += 1) {
      const res = await editService.addNote(WORKER, 'job-rel-1', `Chaos Note #${i + 1}`);
      expectedOpIds.add(res.operation.operationId);
      if (i % 6 === 0) {
        const chk = await editService.toggleChecklistItem(WORKER, 'job-rel-1', 'chk-r1', rng() > 0.5);
        expectedOpIds.add(chk.operation.operationId);
      }
    }

    // Queue 3 offline attachments coordinated with pending job status
    const att1 = await captureLocalAttachment(db, WORKER, 'job-rel-1', makeTestPngFile('c1.png', 1));
    const att2 = await captureLocalAttachment(db, WORKER, 'job-rel-1', makeTestPngFile('c2.png', 2));
    const att3 = await captureLocalAttachment(db, WORKER, 'job-rel-1', makeTestPngFile('c3.png', 3));

    const chaosTransport = createFaultInjectingTransport(sim.transport, {
      seed: 88421,
      pushPreFailRate: 0.3,
      pushDropAfterCommitRate: 0.25,
      pullFailRate: 0.15,
      attachmentAbortRate: 0.35,
    });

    let simulatedNowMs = Date.parse('2026-12-03T12:00:00.000Z');
    const engine = createSyncEngine({
      db,
      userId: WORKER.id,
      transport: chaosTransport,
      lockMode: 'lease',
      nowFn: () => simulatedNowMs,
      backoffOptions: { baseDelayMs: 500, maxDelayMs: 10000, jitterFn: () => 0 },
    });

    // Run bounded recovery rounds advancing simulated clock past backoff windows
    for (let round = 0; round < 35; round += 1) {
      await engine.syncNow(`chaos-round-${round}`);
      simulatedNowMs += 15000;

      const remainingOps = await db.operations
        .filter((o) => ACTIVE_UNACKNOWLEDGED_STATES.has(o.syncStatus))
        .count();
      const remainingAtts = await db.attachments
        .filter((a) => a.uploadStatus !== ATTACHMENT_STATES.UPLOADED)
        .count();

      // Guarantee invariant: no unverified attachment ever claims UPLOADED
      const uploadedAtts = await db.attachments
        .where('uploadStatus')
        .equals(ATTACHMENT_STATES.UPLOADED)
        .toArray();
      expect(uploadedAtts.length).toBeLessThanOrEqual(sim.getVerifiedAttachmentCount());

      if (remainingOps === 0 && remainingAtts === 0) break;
    }

    // Final catch-up pull if needed
    await engine.syncNow('final-reconcile');

    const activeOpsAfter = await db.operations
      .filter((o) => ACTIVE_UNACKNOWLEDGED_STATES.has(o.syncStatus))
      .count();
    const ackedOps = await db.operations
      .where('syncStatus')
      .equals(QUEUE_STATES.ACKNOWLEDGED)
      .toArray();

    expect(activeOpsAfter).toBe(0);
    for (const opId of expectedOpIds) {
      expect(ackedOps.some((o) => o.operationId === opId)).toBe(true);
    }

    const finalAtts = await db.attachments.toArray();
    expect(finalAtts.every((a) => a.uploadStatus === ATTACHMENT_STATES.UPLOADED)).toBe(true);
    expect(await db.attachmentBlobs.get(att1.id)).toBeDefined();
    expect(await db.attachmentBlobs.get(att2.id)).toBeDefined();
    expect(await db.attachmentBlobs.get(att3.id)).toBeDefined();

    const serverJob = sim.getJob();
    expect(serverJob.notes).toHaveLength(TOTAL_NOTES);
    expect(serverJob.attachments).toHaveLength(3);

    const localProjection = await db.jobProjections.get('job-rel-1');
    expect(localProjection.status).toBe(serverJob.status);
    expect(localProjection.notes).toHaveLength(TOTAL_NOTES);
    expect(localProjection.syncStatus).toBe('SYNCED');
    expect(chaosTransport.stats.pushDropAfterCommitCount).toBeGreaterThan(0);
  }, 15000);

  it('prevents duplicate push across contending browser tabs via IDB lease locking', async () => {
    const sim = createDeterministicServerSimulator();
    const boot = await sim.transport.bootstrap();
    await bootstrapSnapshotsIntoDb(db, boot.jobs, boot.syncCursor);
    await editService.addNote(WORKER, 'job-rel-1', 'Multi-tab exclusive note');

    let pushCount = 0;
    const slowTransport = {
      ...sim.transport,
      async pushBatch(ops, clientSyncId) {
        pushCount += 1;
        await new Promise((r) => setTimeout(r, 40));
        return sim.transport.pushBatch(ops, clientSyncId);
      },
    };

    const tabA = createSyncEngine({ db, userId: WORKER.id, transport: slowTransport, lockMode: 'lease', tabId: 'tab-A' });
    const tabB = createSyncEngine({ db, userId: WORKER.id, transport: slowTransport, lockMode: 'lease', tabId: 'tab-B' });

    const [resA, resB] = await Promise.all([tabA.syncNow('tabA'), tabB.syncNow('tabB')]);
    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual(['LOCK_BUSY', 'SYNC_COMPLETE']);
    expect(pushCount).toBe(1);
    expect(sim.getJob().notes).toHaveLength(1);
  });

  it('measures local edit latency and 50-op batch queue drain throughput with 0 lost acks', async () => {
    const sim = createDeterministicServerSimulator();
    const boot = await sim.transport.bootstrap();
    await bootstrapSnapshotsIntoDb(db, boot.jobs, boot.syncCursor);

    const SAMPLE_N = 50;
    const localEditLatencies = [];

    for (let i = 0; i < SAMPLE_N; i += 1) {
      const t0 = performance.now();
      await editService.addNote(WORKER, 'job-rel-1', `Perf Note #${i + 1}`);
      localEditLatencies.push(performance.now() - t0);
    }

    const engine = createSyncEngine({
      db,
      userId: WORKER.id,
      transport: sim.transport,
      lockMode: 'lease',
      batchSize: 25,
    });

    const drainStart = performance.now();
    const drainResult = await engine.syncNow('benchmark');
    const totalDrainMs = performance.now() - drainStart;

    expect(drainResult.status).toBe('SYNC_COMPLETE');
    expect(sim.getJob().notes).toHaveLength(SAMPLE_N);
    expect(sim.getReceiptCount()).toBe(SAMPLE_N);

    const metrics = {
      environment: 'Node + Vitest + jsdom + fake-indexeddb',
      sampleSize: SAMPLE_N,
      localEditLatency: computePercentiles(localEditLatencies),
      totalDrainMs: Number(totalDrainMs.toFixed(2)),
      throughputOpsPerSec: Number(((SAMPLE_N * 1000) / totalDrainMs).toFixed(2)),
      duplicateSideEffects: sim.getJob().notes.length - SAMPLE_N,
      lostAcknowledgedOps: SAMPLE_N - sim.getReceiptCount(),
    };
    console.info('[PHASE8_CLIENT_METRICS]', JSON.stringify(metrics));

    expect(metrics.duplicateSideEffects).toBe(0);
    expect(metrics.lostAcknowledgedOps).toBe(0);
    await createAttachmentQueueRepository(db).pruneRetainedBlobs();
  });
});
