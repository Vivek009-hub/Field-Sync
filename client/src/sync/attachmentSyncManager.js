import { getOrCreateDeviceId } from '../db/database.js';
import { createAttachmentQueueRepository } from './attachmentQueueRepo.js';
import { AuthRequiredError, PermanentSyncError, RetryableSyncError } from './httpSyncTransport.js';
import { computeBackoffDelayMs } from './queueRunner.js';

export async function processPendingAttachments({
  db,
  transport,
  nowFn = Date.now,
  backoffOptions = {},
  retentionMs = 24 * 60 * 60 * 1000,
}) {
  const queueRepo = createAttachmentQueueRepository(db);
  await queueRepo.recoverInterruptedUploads();
  const ready = await queueRepo.resolveDependenciesAndGetDispatchable(nowFn());
  const deviceId = getOrCreateDeviceId();
  const outcomes = [];

  for (const att of ready) {
    const blobRecord = await db.attachmentBlobs.get(att.id);
    if (!blobRecord?.blob) {
      await queueRepo.markFailed(att.id, {
        errorMessage: 'Local attachment binary data is missing from IndexedDB.',
      });
      outcomes.push({ id: att.id, status: 'FAILED' });
      continue;
    }

    try {
      const marked = await queueRepo.markUploading(att.id, 15);
      const attemptCount = marked?.attemptCount ?? 1;

      let statusInfo = null;
      try {
        statusInfo = await transport.getAttachmentStatus(att.id);
      } catch (statusErr) {
        if (!(statusErr instanceof PermanentSyncError && statusErr.status === 404)) {
          throw statusErr;
        }
      }

      if (statusInfo?.attachment?.uploadStatus === 'VERIFIED') {
        await queueRepo.markUploaded(att.id, {
          verifiedAt: statusInfo.attachment.verifiedAt || new Date(nowFn()).toISOString(),
          retentionMs,
        });
        outcomes.push({ id: att.id, status: 'UPLOADED', recoveredFromStatus: true });
        continue;
      }

      if (!statusInfo) {
        await transport.initiateAttachment({
          attachmentId: att.id,
          operationId: att.operationId,
          jobId: att.jobId,
          fileName: att.fileName,
          mimeType: att.mimeType,
          fileSize: att.fileSize,
          checksumSha256: att.checksumSha256,
        });
      }

      await queueRepo.markProgress(att.id, 45);

      if (!statusInfo?.canFinalize) {
        await transport.uploadAttachmentBinary(att.id, blobRecord.blob, {
          mimeType: att.mimeType,
          checksumSha256: att.checksumSha256,
        });
      }

      await queueRepo.markProgress(att.id, 80);

      const finalRes = await transport.finalizeAttachment(att.id, {
        operationId: att.operationId,
        deviceId,
      });

      if (finalRes?.attachment?.uploadStatus === 'VERIFIED') {
        await queueRepo.markUploaded(att.id, {
          verifiedAt: finalRes.attachment.verifiedAt || new Date(nowFn()).toISOString(),
          retentionMs,
        });
        outcomes.push({ id: att.id, status: 'UPLOADED', attemptCount });
      } else {
        throw new RetryableSyncError('Server did not confirm VERIFIED status for attachment.', {
          status: 500,
        });
      }
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        await queueRepo.resetToPending(att.id);
        throw err;
      }
      if (err instanceof PermanentSyncError) {
        await queueRepo.markFailed(att.id, {
          errorMessage: err.message || 'Attachment rejected by server.',
        });
        outcomes.push({ id: att.id, status: 'FAILED', code: err.code });
        continue;
      }

      const current = await queueRepo.getById(att.id);
      const computedDelay = computeBackoffDelayMs(current?.attemptCount ?? 1, backoffOptions);
      const delayMs =
        err instanceof RetryableSyncError && err.retryAfterMs !== null
          ? Math.max(err.retryAfterMs, computedDelay)
          : computedDelay;
      await queueRepo.markRetryWait(att.id, {
        errorMessage: err?.message || 'Upload interrupted; scheduled for retry.',
        nextAttemptAt: new Date(nowFn() + delayMs).toISOString(),
      });
      outcomes.push({ id: att.id, status: 'RETRY_WAIT' });
    }
  }

  return outcomes;
}
