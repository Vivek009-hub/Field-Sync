import { ACTIVE_UNACKNOWLEDGED_STATES } from '../sync/queueRepo.js';
import { PersistenceError } from './localEditService.js';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

export const ALLOWED_ATTACHMENT_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'text/plain',
]);

export class AttachmentValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AttachmentValidationError';
  }
}

export async function readBlobAsArrayBuffer(blob) {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Failed to read attachment blob'));
    reader.readAsArrayBuffer(blob);
  });
}

export async function computeSha256Hex(blob) {
  const arrayBuffer = await readBlobAsArrayBuffer(blob);
  const nativeBytes = Uint8Array.from(new Uint8Array(arrayBuffer));
  const digestBuffer = await globalThis.crypto.subtle.digest('SHA-256', nativeBytes);
  return Array.from(new Uint8Array(digestBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function validateAttachmentSelection(file, { maxBytes = MAX_ATTACHMENT_BYTES } = {}) {
  if (!file) {
    throw new AttachmentValidationError('Please select a file to attach.');
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    throw new AttachmentValidationError('Attachment file cannot be empty.');
  }
  if (file.size > maxBytes) {
    throw new AttachmentValidationError(
      `Attachment "${file.name}" exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB maximum size limit.`
    );
  }
  const mimeType = file.type || '';
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.includes(mimeType)) {
    throw new AttachmentValidationError(
      `Unsupported file type "${mimeType || 'unknown'}". Allowed formats: JPG, PNG, WebP, PDF, TXT.`
    );
  }
  return mimeType;
}

function getInjectedFaultHook() {
  if (typeof window !== 'undefined' && typeof window.__FIELDSYNC_INJECT_IDB_ERROR__ === 'function') {
    return window.__FIELDSYNC_INJECT_IDB_ERROR__;
  }
  return null;
}

export async function captureLocalAttachment(
  db,
  user,
  jobId,
  file,
  { maxBytes = MAX_ATTACHMENT_BYTES, faultHook = null, initialStatus = 'PENDING' } = {}
) {
  const mimeType = validateAttachmentSelection(file, { maxBytes });
  const checksumSha256 = await computeSha256Hex(file);
  const attachmentId = globalThis.crypto.randomUUID();
  const operationId = globalThis.crypto.randomUUID();
  const now = new Date().toISOString();

  try {
    return await db.transaction(
      'rw',
      db.canonicalJobs,
      db.attachments,
      db.attachmentBlobs,
      db.operations,
      db.metadata,
      async () => {
        const canonicalJob = await db.canonicalJobs.get(jobId);
        if (!canonicalJob || canonicalJob.serverTombstone || canonicalJob.accessRevoked) {
          throw new Error('Cannot attach file: job is missing, deleted, or access was revoked.');
        }

        const activeJobOps = await db.operations
          .where('jobId')
          .equals(jobId)
          .and((op) => op.entityType === 'job' && ACTIVE_UNACKNOWLEDGED_STATES.has(op.syncStatus))
          .sortBy('localSeq');

        const latestJobOp = activeJobOps.length > 0 ? activeJobOps[activeJobOps.length - 1] : null;

        const seqRow = await db.metadata.get('attachmentSeqCounter');
        const localSeq = (seqRow?.value ?? 0) + 1;
        await db.metadata.put({ key: 'attachmentSeqCounter', value: localSeq });

        const record = {
          id: attachmentId,
          jobId,
          userId: user.id,
          operationId,
          fileName: file.name || 'attachment',
          mimeType,
          fileSize: file.size,
          checksumSha256,
          uploadStatus: latestJobOp ? 'LOCAL' : initialStatus,
          dependsOnOperationId: latestJobOp ? latestJobOp.operationId : null,
          progressPercent: 0,
          attemptCount: 0,
          nextAttemptAt: null,
          lastError: null,
          verifiedAt: null,
          blobRetainedUntil: null,
          localSeq,
          createdAt: now,
          updatedAt: now,
        };

        await db.attachments.add(record);
        await db.attachmentBlobs.put({
          id: attachmentId,
          jobId,
          blob: file,
          createdAt: now,
        });

        const activeHook = faultHook || getInjectedFaultHook();
        if (activeHook) {
          activeHook(record);
        }

        return record;
      }
    );
  } catch (err) {
    if (err instanceof PersistenceError) {
      throw err;
    }
    if (err?.name === 'QuotaExceededError') {
      throw new PersistenceError(
        'Device storage quota exceeded. Free space before saving attachments; your file was NOT stored.',
        err
      );
    }
    throw new PersistenceError(
      err?.message || 'Failed to persist attachment locally in IndexedDB.',
      err
    );
  }
}
