// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getUserDatabase, resetDbCacheForTests } from '../src/db/database.js';
import { AttachmentSection } from '../src/features/attachments/AttachmentSection.jsx';
import {
  AttachmentValidationError,
  captureLocalAttachment,
} from '../src/services/attachmentService.js';
import {
  PersistenceError,
  bootstrapSnapshotsIntoDb,
  createLocalEditService,
} from '../src/services/localEditService.js';
import {
  ATTACHMENT_STATES,
  createAttachmentQueueRepository,
} from '../src/sync/attachmentQueueRepo.js';
import { processPendingAttachments } from '../src/sync/attachmentSyncManager.js';
import { PermanentSyncError, RetryableSyncError } from '../src/sync/httpSyncTransport.js';
import { createQueueRepository } from '../src/sync/queueRepo.js';

const USER = { id: 'u-att-1', name: 'Worker Att', email: 'att@local', role: 'FIELD_WORKER' };

const JOB_SNAPSHOT = {
  id: 'job-att-1',
  title: 'Inspection Attachment Check',
  description: 'Verify valve photo capture',
  equipmentId: 'EQ-A7',
  location: 'Plant C',
  priority: 'MEDIUM',
  status: 'ASSIGNED',
  version: 2,
  updatedAt: '2026-12-03T12:00:00.000Z',
  assignees: [{ userId: USER.id }],
  checklistItems: [],
  notes: [],
  attachments: [],
};

function makeFakeFile(name = 'valve.png', type = 'image/png', bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 65, 66]) {
  const uint8 = new Uint8Array(bytes);
  return new File([uint8], name, { type });
}

describe('Phase 7 Client Offline Attachment Persistence, Quota Rollback, Recovery & Dependency Queue', () => {
  let db;
  let attQueue;

  beforeEach(async () => {
    await resetDbCacheForTests();
    db = getUserDatabase(USER.id);
    attQueue = createAttachmentQueueRepository(db);
    await bootstrapSnapshotsIntoDb(db, [structuredClone(JOB_SNAPSHOT)], 5);
  });

  it('rejects oversized or disallowed types cleanly and rolls back metadata+blob atomically on QuotaExceededError', async () => {
    const emptyFile = new File([], 'empty.png', { type: 'image/png' });
    await expect(captureLocalAttachment(db, USER, JOB_SNAPSHOT.id, emptyFile)).rejects.toThrow(
      AttachmentValidationError
    );

    const badMimeFile = new File(['hello'], 'script.html', { type: 'text/html' });
    await expect(captureLocalAttachment(db, USER, JOB_SNAPSHOT.id, badMimeFile)).rejects.toThrow(
      AttachmentValidationError
    );

    const largeFile = makeFakeFile('huge.png', 'image/png', new Array(2048).fill(65));
    await expect(
      captureLocalAttachment(db, USER, JOB_SNAPSHOT.id, largeFile, { maxBytes: 512 })
    ).rejects.toThrow(AttachmentValidationError);

    // Simulate IndexedDB QuotaExceededError mid-transaction
    const validFile = makeFakeFile();
    await expect(
      captureLocalAttachment(db, USER, JOB_SNAPSHOT.id, validFile, {
        faultHook: () => {
          const err = new Error('Storage full');
          err.name = 'QuotaExceededError';
          throw err;
        },
      })
    ).rejects.toThrow(PersistenceError);

    expect(await db.attachments.count()).toBe(0);
    expect(await db.attachmentBlobs.count()).toBe(0);
  });

  it('persists blob offline across DB restart, coordinates job operation dependency, recovers interrupted uploads & lost finalize responses, and preserves blob until verified retention', async () => {
    // 1. Worker edits job status offline BEFORE attaching photo -> attachment links dependsOnOperationId
    const localEdit = createLocalEditService(db);
    const opQueue = createQueueRepository(db);
    const statusEdit = await localEdit.updateJobStatus(USER, JOB_SNAPSHOT.id, 'IN_PROGRESS');

    const file = makeFakeFile('seal.png');
    const saved = await captureLocalAttachment(db, USER, JOB_SNAPSHOT.id, file);
    expect(saved.uploadStatus).toBe(ATTACHMENT_STATES.LOCAL);
    expect(saved.dependsOnOperationId).toBe(statusEdit.operation.operationId);
    expect(saved.checksumSha256).toMatch(/^[a-f0-9]{64}$/);

    // Simulate browser restart (close & reopen DB)
    resetDbCacheForTests();
    db = getUserDatabase(USER.id);
    attQueue = createAttachmentQueueRepository(db);

    const transport = {
      getAttachmentStatus: vi.fn(),
      initiateAttachment: vi.fn(),
      uploadAttachmentBinary: vi.fn(),
      finalizeAttachment: vi.fn(),
    };

    // While job operation is still active, attachment waits in LOCAL (zero upload calls!)
    let outcomes = await processPendingAttachments({ db, transport });
    expect(outcomes).toEqual([]);
    expect(transport.initiateAttachment).not.toHaveBeenCalled();

    // Job operation acknowledges -> attachment now eligible -> simulate interruption mid-UPLOADING + lost finalize response!
    await createQueueRepository(db).markInFlight([statusEdit.operation.operationId], new Date().toISOString());
    await createQueueRepository(db).markAcknowledged(statusEdit.operation.operationId, { resultVersion: 3 });

    // Pretend previous attempt crashed mid-UPLOADING
    await attQueue.markUploading(saved.id, 50);

    // Next sync queries authoritative status -> discovers server ALREADY finalized VERIFIED!
    transport.getAttachmentStatus.mockResolvedValueOnce({
      attachment: {
        id: saved.id,
        uploadStatus: 'VERIFIED',
        verifiedAt: '2026-12-03T12:15:00.000Z',
      },
      objectExists: true,
      canFinalize: false,
    });

    outcomes = await processPendingAttachments({ db, transport, retentionMs: 60000 });
    expect(outcomes).toEqual([{ id: saved.id, status: 'UPLOADED', recoveredFromStatus: true }]);
    expect(transport.uploadAttachmentBinary).not.toHaveBeenCalled();
    expect(transport.finalizeAttachment).not.toHaveBeenCalled();

    // Blob STILL preserved immediately after upload while retention window hasn't expired
    expect(await db.attachmentBlobs.get(saved.id)).toBeDefined();
    expect(await attQueue.pruneRetainedBlobs({ nowMs: Date.parse('2026-12-03T12:15:10.000Z') })).toBe(0);
    expect(await db.attachmentBlobs.get(saved.id)).toBeDefined();

    // After retention expires, blob is pruned cleanly
    expect(await attQueue.pruneRetainedBlobs({ nowMs: Date.parse('2026-12-03T12:17:00.000Z') })).toBe(1);
    expect(await db.attachmentBlobs.get(saved.id)).toBeUndefined();
  });

  it('never marks UPLOADED on permanent checksum rejection or retryable error and keeps local blob intact', async () => {
    const f1 = await captureLocalAttachment(db, USER, JOB_SNAPSHOT.id, makeFakeFile('retry.png'));
    const f2 = await captureLocalAttachment(db, USER, JOB_SNAPSHOT.id, makeFakeFile('fail.png'));

    const transport = {
      getAttachmentStatus: vi.fn().mockRejectedValue(new PermanentSyncError('Not found', { status: 404 })),
      initiateAttachment: vi.fn().mockResolvedValue({ attachment: { id: f1.id }, duplicate: false }),
      uploadAttachmentBinary: vi
        .fn()
        .mockRejectedValueOnce(new RetryableSyncError('Timeout', { status: 408 }))
        .mockRejectedValueOnce(new PermanentSyncError('Checksum mismatch', { status: 400, code: 'CHECKSUM_MISMATCH' })),
      finalizeAttachment: vi.fn(),
    };

    const outcomes = await processPendingAttachments({ db, transport });
    expect(outcomes).toEqual([
      { id: f1.id, status: 'RETRY_WAIT' },
      { id: f2.id, status: 'FAILED', code: 'CHECKSUM_MISMATCH' },
    ]);

    // Both local blobs MUST remain intact; neither marked UPLOADED!
    expect((await attQueue.getById(f1.id)).uploadStatus).toBe(ATTACHMENT_STATES.RETRY_WAIT);
    expect((await attQueue.getById(f2.id)).uploadStatus).toBe(ATTACHMENT_STATES.FAILED);
    expect(await db.attachmentBlobs.get(f1.id)).toBeDefined();
    expect(await db.attachmentBlobs.get(f2.id)).toBeDefined();
    expect(await attQueue.pruneRetainedBlobs({ forceAfterVerified: true })).toBe(0);
  });

  it('renders AttachmentSection states cleanly and triggers Retry and Discard callbacks', () => {
    const onRetry = vi.fn();
    const onDiscard = vi.fn();

    render(
      React.createElement(AttachmentSection, {
        jobId: JOB_SNAPSHOT.id,
        localAttachments: [
          {
            id: 'att-u',
            fileName: 'uploading.png',
            fileSize: 2048,
            checksumSha256: 'a'.repeat(64),
            uploadStatus: 'UPLOADING',
            progressPercent: 45,
            attemptCount: 1,
          },
          {
            id: 'att-f',
            fileName: 'failed.png',
            fileSize: 1024,
            checksumSha256: 'b'.repeat(64),
            uploadStatus: 'FAILED',
            attemptCount: 1,
            lastError: 'Checksum mismatch',
          },
        ],
        serverAttachments: [
          { id: 'att-v', fileName: 'verified.pdf', fileSize: 4096 },
        ],
        onCaptureFile: vi.fn(),
        onRetryAttachment: onRetry,
        onDiscardAttachment: onDiscard,
      })
    );

    expect(screen.getByText('UPLOADING')).toBeTruthy();
    expect(screen.getByText('FAILED')).toBeTruthy();
    expect(screen.getByText(/Checksum mismatch/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Download Verified File/i }).getAttribute('href')).toBe(
      '/api/attachments/att-v/download'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Retry Upload' }));
    expect(onRetry).toHaveBeenCalledWith('att-f');

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onDiscard).toHaveBeenCalledWith('att-f');
  });
});
