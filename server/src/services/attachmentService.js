import { withTransaction } from '../db/pool.js';
import { buildStorageKey } from '../storage/objectStorageAdapter.js';
import { hashCanonicalPayload } from '../utils/canonicalHash.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../utils/errors.js';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  sanitizeFileName,
  validateAttachmentBinary,
} from '../utils/fileInspection.js';
import { sanitizeErrorForLog } from '../utils/logger.js';

export function createAttachmentService({
  pool,
  config,
  attachmentRepo,
  jobRepo,
  assignmentRepo,
  operationRepo,
  auditRepo,
  fieldHistoryRepo,
  changeFeedRepo,
  objectStorage,
  logger = null,
}) {
  async function invokeStorage(operation, fn, context = {}) {
    try {
      return await fn();
    } catch (err) {
      logger?.error('object_storage_operation_failed', {
        operation,
        storageProvider: objectStorage?.provider || 'unknown',
        ...context,
        error: sanitizeErrorForLog(err),
      });
      throw err;
    }
  }
  async function assertJobAccess(client, actor, jobId, { allowDeleted = false } = {}) {
    const job = allowDeleted
      ? await jobRepo.findByIdIncludingDeletedForUpdate(jobId, client)
      : await jobRepo.findByIdIncludingDeletedForUpdate(jobId, client);

    if (!job) {
      throw new NotFoundError('Target job does not exist.', 'JOB_NOT_FOUND');
    }

    if (actor.role === 'FIELD_WORKER') {
      const assigned = await assignmentRepo.isUserAssigned(jobId, actor.id, client);
      if (!assigned) {
        if (!allowDeleted && job.deletedAt) {
          const { rows: wasAssignedRows } = await client.query(
            `SELECT 1 FROM job_assignments
             WHERE job_id = $1 AND user_id = $2
               AND unassigned_at >= $3::timestamptz - interval '5 seconds'
             LIMIT 1`,
            [jobId, actor.id, job.deletedAt]
          );
          if (wasAssignedRows.length > 0) {
            throw new ConflictError('Target job was deleted and cannot accept attachments.', [], 'JOB_DELETED');
          }
        }
        throw new ForbiddenError('You are not assigned to this job.', 'NOT_ASSIGNED_TO_JOB');
      }
    }

    if (!allowDeleted && job.deletedAt) {
      throw new ConflictError('Target job was deleted and cannot accept attachments.', [], 'JOB_DELETED');
    }

    return job;
  }

  return {
    async initiateUpload(
      actor,
      { attachmentId, operationId, jobId, fileName, mimeType, fileSize, checksumSha256 }
    ) {
      if (!ALLOWED_ATTACHMENT_MIME_TYPES.includes(mimeType)) {
        throw new ValidationError(
          `Unsupported MIME type: ${mimeType}. Allowed types: ${ALLOWED_ATTACHMENT_MIME_TYPES.join(', ')}`,
          [{ field: 'mimeType', value: mimeType }],
          'UNSUPPORTED_MIME_TYPE'
        );
      }
      if (!Number.isInteger(fileSize) || fileSize <= 0 || fileSize > config.attachmentMaxBytes) {
        throw new ValidationError(
          `Attachment fileSize must be between 1 and ${config.attachmentMaxBytes} bytes.`,
          [{ field: 'fileSize', maxBytes: config.attachmentMaxBytes, fileSize }],
          'INVALID_ATTACHMENT_SIZE'
        );
      }

      const normalizedChecksum = String(checksumSha256 || '').toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(normalizedChecksum)) {
        throw new ValidationError(
          'checksumSha256 must be a 64-character lowercase SHA-256 hex digest.',
          [{ field: 'checksumSha256', issue: 'Invalid SHA-256 hex digest' }],
          'INVALID_CHECKSUM'
        );
      }

      const safeFileName = sanitizeFileName(fileName);

      return withTransaction(pool, async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [operationId]);

        const existingByInitOp = await attachmentRepo.findByInitiatedOperationId(operationId, client);
        if (existingByInitOp) {
          if (existingByInitOp.uploadedBy !== actor.id) {
            throw new ForbiddenError('Operation ID belongs to a different user.', 'OPERATION_ID_ACTOR_MISMATCH');
          }
          if (
            existingByInitOp.id !== attachmentId ||
            existingByInitOp.jobId !== jobId ||
            existingByInitOp.checksumSha256 !== normalizedChecksum ||
            existingByInitOp.fileSize !== fileSize ||
            existingByInitOp.mimeType !== mimeType
          ) {
            throw new ConflictError(
              'Operation ID reuse with modified attachment metadata is forbidden.',
              [],
              'OPERATION_ID_PAYLOAD_MISMATCH'
            );
          }

          await assertJobAccess(client, actor, existingByInitOp.jobId);
          return {
            attachment: existingByInitOp,
            uploadUrl: `/api/attachments/${existingByInitOp.id}/upload`,
            method: 'PUT',
            duplicate: true,
          };
        }

        await assertJobAccess(client, actor, jobId);

        const existingById = await attachmentRepo.findByIdIncludingDeletedForUpdate(attachmentId, client);
        if (existingById) {
          throw new ConflictError(
            'Attachment ID already exists with a different initiation operation.',
            [],
            'ATTACHMENT_ALREADY_EXISTS'
          );
        }

        const storageKey = buildStorageKey(jobId, attachmentId);
        const attachment = await attachmentRepo.createPending(
          {
            id: attachmentId,
            jobId,
            uploadedBy: actor.id,
            initiatedOperationId: operationId,
            fileName: safeFileName,
            storageKey,
            storageProvider: objectStorage.provider,
            mimeType,
            fileSize,
            checksumSha256: normalizedChecksum,
          },
          client
        );

        await auditRepo.insert(
          {
            userId: actor.id,
            entityType: 'attachment',
            entityId: attachment.id,
            operationId: null,
            action: 'ATTACHMENT_INITIATED',
            oldData: null,
            newData: {
              jobId,
              fileName: attachment.fileName,
              mimeType: attachment.mimeType,
              fileSize: attachment.fileSize,
              checksumSha256: attachment.checksumSha256,
              initiatedOperationId: operationId,
            },
          },
          client
        );

        return {
          attachment,
          uploadUrl: `/api/attachments/${attachment.id}/upload`,
          method: 'PUT',
          duplicate: false,
        };
      });
    },

    async uploadBinary(actor, attachmentId, { buffer, declaredMimeType = null, headerChecksumSha256 = null }) {
      const attachment = await withTransaction(pool, async (client) => {
        const current = await attachmentRepo.findByIdIncludingDeletedForUpdate(attachmentId, client);
        if (!current || current.deletedAt) {
          throw new NotFoundError('Attachment record not found.', 'ATTACHMENT_NOT_FOUND');
        }

        await assertJobAccess(client, actor, current.jobId);

        if (
          actor.role === 'FIELD_WORKER' &&
          current.uploadedBy !== actor.id
        ) {
          throw new ForbiddenError('You cannot upload binary bytes for another user attachment.', 'ATTACHMENT_OWNER_MISMATCH');
        }

        if (current.uploadStatus !== 'VERIFIED') {
          await attachmentRepo.updateUploadStatus(
            current.id,
            { uploadStatus: 'UPLOADING', failureReason: null },
            client
          );
        }
        return current;
      });

      if (attachment.uploadStatus === 'VERIFIED') {
        const validation = validateAttachmentBinary({
          buffer,
          expectedMimeType: attachment.mimeType,
          expectedSize: attachment.fileSize,
          expectedChecksumSha256: attachment.checksumSha256,
          maxBytes: config.attachmentMaxBytes,
        });
        return {
          attachment,
          alreadyVerified: true,
          checksumSha256: validation.actualChecksum,
          sizeBytes: validation.sizeBytes,
        };
      }

      try {
        if (headerChecksumSha256 && headerChecksumSha256.toLowerCase() !== attachment.checksumSha256) {
          throw new ValidationError(
            'Upload header SHA-256 checksum does not match initiated attachment.',
            [{ field: 'x-attachment-sha256' }],
            'CHECKSUM_MISMATCH'
          );
        }
        if (declaredMimeType && declaredMimeType !== 'application/octet-stream' && declaredMimeType !== attachment.mimeType) {
          throw new ValidationError(
            `Upload Content-Type (${declaredMimeType}) does not match initiated MIME type (${attachment.mimeType}).`,
            [{ field: 'content-type' }],
            'MIME_CONTENT_MISMATCH'
          );
        }

        const verified = validateAttachmentBinary({
          buffer,
          expectedMimeType: attachment.mimeType,
          expectedSize: attachment.fileSize,
          expectedChecksumSha256: attachment.checksumSha256,
          maxBytes: config.attachmentMaxBytes,
        });

        await invokeStorage(
          'putObject',
          () =>
            objectStorage.putObject(attachment.storageKey, buffer, {
              mimeType: attachment.mimeType,
            }),
          { attachmentId: attachment.id, jobId: attachment.jobId }
        );

        const updated = await attachmentRepo.updateUploadStatus(attachment.id, {
          uploadStatus: 'UPLOADING',
          failureReason: null,
        });

        return {
          attachment: updated || attachment,
          alreadyVerified: false,
          checksumSha256: verified.actualChecksum,
          sizeBytes: verified.sizeBytes,
        };
      } catch (err) {
        if (err instanceof AppError) {
          logger?.warn('attachment_upload_rejected', {
            attachmentId: attachment.id,
            jobId: attachment.jobId,
            errorCode: err.code,
            error: sanitizeErrorForLog(err),
          });
        }
        await attachmentRepo.updateUploadStatus(attachment.id, {
          uploadStatus: 'UPLOAD_FAILED',
          failureReason: err?.message || 'Attachment binary upload failed.',
        });
        throw err;
      }
    },

    async finalizeUpload(actor, attachmentId, { operationId, deviceId = 'web-client' }) {
      return withTransaction(pool, async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [operationId]);

        const attachment = await attachmentRepo.findByIdIncludingDeletedForUpdate(attachmentId, client);
        const existingOp = await operationRepo.findByOperationId(operationId, client);
        if (existingOp) {
          if (existingOp.userId !== actor.id) {
            throw new ForbiddenError('Operation ID belongs to another user.', 'OPERATION_ID_ACTOR_MISMATCH');
          }
          if (existingOp.entityId !== attachmentId || existingOp.operationType !== 'ADD_ATTACHMENT') {
            throw new ConflictError(
              'Operation ID already used for another operation.',
              [],
              'OPERATION_ID_PAYLOAD_MISMATCH'
            );
          }
          return {
            ...existingOp.outcomePayload,
            attachment: attachment || existingOp.outcomePayload.attachment,
            duplicate: true,
          };
        }

        if (!attachment || attachment.deletedAt) {
          throw new NotFoundError('Attachment record not found.', 'ATTACHMENT_NOT_FOUND');
        }

        let job;
        try {
          job = await assertJobAccess(client, actor, attachment.jobId);
        } catch (err) {
          if (err instanceof ConflictError && err.code === 'JOB_DELETED') {
            await attachmentRepo.markCleanedOrphan(
              attachment.id,
              'Parent job deleted before finalization',
              client
            );
            await objectStorage.deleteObject(attachment.storageKey).catch(() => {});
          }
          throw err;
        }

        if (actor.role === 'FIELD_WORKER' && attachment.uploadedBy !== actor.id) {
          throw new ForbiddenError('You cannot finalize another user attachment.', 'ATTACHMENT_OWNER_MISMATCH');
        }

        if (attachment.uploadStatus === 'VERIFIED') {
          return {
            attachment,
            uploadStatus: 'VERIFIED',
            duplicate: true,
          };
        }

        const head = await invokeStorage(
          'headObject',
          () => objectStorage.headObject(attachment.storageKey),
          { attachmentId: attachment.id, jobId: attachment.jobId }
        );
        if (!head.exists) {
          await attachmentRepo.updateUploadStatus(
            attachment.id,
            { uploadStatus: 'UPLOAD_FAILED', failureReason: 'Uploaded binary object not found in storage.' },
            client
          );
          throw new ValidationError(
            'Binary object missing from storage; upload bytes before finalizing.',
            [{ field: 'attachmentId', attachmentId }],
            'OBJECT_MISSING_IN_STORAGE'
          );
        }

        if (head.sizeBytes !== attachment.fileSize) {
          await attachmentRepo.updateUploadStatus(
            attachment.id,
            { uploadStatus: 'UPLOAD_FAILED', failureReason: 'Stored object size mismatch.' },
            client
          );
          throw new ValidationError('Stored object size does not match metadata.', [], 'SIZE_MISMATCH');
        }

        if (head.checksumSha256 && head.checksumSha256.toLowerCase() !== attachment.checksumSha256) {
          await attachmentRepo.updateUploadStatus(
            attachment.id,
            { uploadStatus: 'UPLOAD_FAILED', failureReason: 'Stored object SHA-256 checksum mismatch.' },
            client
          );
          throw new ValidationError('Stored object checksum mismatch.', [], 'CHECKSUM_MISMATCH');
        }

        // Re-inspect stored object content integrity before committing VERIFIED
        const storedBuffer = await invokeStorage(
          'getObjectBuffer',
          () => objectStorage.getObjectBuffer(attachment.storageKey),
          { attachmentId: attachment.id, jobId: attachment.jobId }
        );
        validateAttachmentBinary({
          buffer: storedBuffer,
          expectedMimeType: attachment.mimeType,
          expectedSize: attachment.fileSize,
          expectedChecksumSha256: attachment.checksumSha256,
          maxBytes: config.attachmentMaxBytes,
        });

        const payload = {
          jobId: job.id,
          attachmentId: attachment.id,
          fileName: attachment.fileName,
          mimeType: attachment.mimeType,
          fileSize: attachment.fileSize,
          checksumSha256: attachment.checksumSha256,
        };

        const outcomePayload = {
          attachment: {
            ...attachment,
            operationId,
            uploadStatus: 'VERIFIED',
            verifiedSize: head.sizeBytes,
            verifiedChecksumSha256: attachment.checksumSha256,
          },
          uploadStatus: 'VERIFIED',
          duplicate: false,
        };

        await operationRepo.recordOutcome(
          {
            operationId,
            userId: actor.id,
            deviceId,
            schemaVersion: 1,
            entityType: 'attachment',
            entityId: attachment.id,
            jobId: attachment.jobId,
            operationType: 'ADD_ATTACHMENT',
            payload,
            baseVersion: 0,
            resultVersion: 1,
            predecessorOperationId: null,
            status: 'APPLIED',
            outcomePayload,
          },
          client
        );

        const verifiedAttachment = await attachmentRepo.markVerified(
          attachment.id,
          {
            operationId,
            verifiedSize: head.sizeBytes,
            verifiedChecksumSha256: attachment.checksumSha256,
          },
          client
        );

        outcomePayload.attachment = verifiedAttachment;
        await client.query(
          `UPDATE operations SET outcome_payload = $2::jsonb WHERE operation_id = $1`,
          [operationId, JSON.stringify(outcomePayload)]
        );

        await fieldHistoryRepo.recordFieldChanges(
          [
            {
              entityType: 'attachment',
              entityId: attachment.id,
              fieldName: 'uploadStatus',
              fromVersion: 0,
              toVersion: verifiedAttachment.version,
              oldValue: attachment.uploadStatus,
              newValue: 'VERIFIED',
              changedBy: actor.id,
              operationId,
            },
          ],
          client
        );

        await auditRepo.insert(
          {
            userId: actor.id,
            entityType: 'attachment',
            entityId: attachment.id,
            operationId,
            action: 'ATTACHMENT_VERIFIED',
            oldData: { uploadStatus: attachment.uploadStatus },
            newData: {
              jobId: attachment.jobId,
              fileName: verifiedAttachment.fileName,
              checksumSha256: verifiedAttachment.checksumSha256,
              fileSize: verifiedAttachment.fileSize,
              uploadStatus: 'VERIFIED',
            },
          },
          client
        );

        await changeFeedRepo.appendEvent(
          {
            entityType: 'attachment',
            entityId: attachment.id,
            jobId: attachment.jobId,
            changeType: 'UPSERT',
            newVersion: verifiedAttachment.version,
            sourceOperationId: operationId,
          },
          client
        );

        return outcomePayload;
      });
    },

    async getStatus(actor, attachmentId) {
      const attachment = await attachmentRepo.findById(attachmentId);
      if (!attachment) {
        throw new NotFoundError('Attachment record not found.', 'ATTACHMENT_NOT_FOUND');
      }

      await withTransaction(pool, async (client) => {
        await assertJobAccess(client, actor, attachment.jobId);
      });

      const head = await objectStorage.headObject(attachment.storageKey);
      const sizeMatches =
        head.exists &&
        typeof head.sizeBytes === 'number' &&
        head.sizeBytes === attachment.fileSize;
      const headChecksumPresent = Boolean(head.checksumSha256);
      const headChecksumVerified =
        headChecksumPresent &&
        head.checksumSha256.toLowerCase() === attachment.checksumSha256;
      const objectMatches = sizeMatches && (!headChecksumPresent || headChecksumVerified);

      return {
        attachment,
        objectExists: head.exists,
        objectMatches,
        headChecksumVerified,
        canFinalize: attachment.uploadStatus !== 'VERIFIED' && objectMatches,
      };
    },

    async listForJob(actor, jobId) {
      await withTransaction(pool, async (client) => {
        await assertJobAccess(client, actor, jobId);
      });
      return attachmentRepo.listVerifiedByJobId(jobId);
    },

    async downloadAttachment(actor, attachmentId) {
      const attachment = await attachmentRepo.findById(attachmentId);
      if (!attachment) {
        throw new NotFoundError('Attachment not found.', 'ATTACHMENT_NOT_FOUND');
      }
      if (attachment.uploadStatus !== 'VERIFIED') {
        throw new ConflictError(
          'Attachment has not been verified yet and cannot be downloaded.',
          [],
          'ATTACHMENT_NOT_VERIFIED'
        );
      }

      await withTransaction(pool, async (client) => {
        await assertJobAccess(client, actor, attachment.jobId);
      });

      const buffer = await invokeStorage(
        'getObjectBuffer',
        () => objectStorage.getObjectBuffer(attachment.storageKey),
        { attachmentId: attachment.id, jobId: attachment.jobId }
      );
      return {
        attachment,
        buffer,
        safeFileName: sanitizeFileName(attachment.fileName),
      };
    },

    async reconcileOrphans(actor, { staleOlderThanMs = config.attachmentOrphanTtlMs } = {}) {
      if (actor && actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR') {
        throw new ForbiddenError('Only administrators or supervisors may run attachment orphan cleanup.');
      }

      const cutoffDate =
        staleOlderThanMs === 0
          ? new Date(Date.now() + 1000)
          : new Date(Date.now() - staleOlderThanMs);
      let cleanedStaleRows = 0;
      let removedOrphanObjects = 0;

      const staleRows = await attachmentRepo.listStaleOrDeletedJobUnverified(cutoffDate);
      for (const row of staleRows) {
        await objectStorage.deleteObject(row.storageKey).catch(() => {});
        await withTransaction(pool, async (client) => {
          await attachmentRepo.markCleanedOrphan(row.id, 'Stale or deleted-job unverified upload cleaned up', client);
        });
        cleanedStaleRows += 1;
      }

      const storedKeys = await invokeStorage('listKeys', () => objectStorage.listKeys());
      for (const key of storedKeys) {
        const dbRow = await attachmentRepo.findByStorageKey(key);
        if (!dbRow || dbRow.deletedAt !== null) {
          const deleted = await objectStorage.deleteObject(key);
          if (deleted) removedOrphanObjects += 1;
        }
      }

      return { cleanedStaleRows, removedOrphanObjects };
    },
  };
}
