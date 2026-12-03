export const ATTACHMENT_STATES = Object.freeze({
  LOCAL: 'LOCAL',
  PENDING: 'PENDING',
  UPLOADING: 'UPLOADING',
  RETRY_WAIT: 'RETRY_WAIT',
  UPLOADED: 'UPLOADED',
  FAILED: 'FAILED',
});

export const ACTIVE_ATTACHMENT_STATES = new Set([
  ATTACHMENT_STATES.LOCAL,
  ATTACHMENT_STATES.PENDING,
  ATTACHMENT_STATES.UPLOADING,
  ATTACHMENT_STATES.RETRY_WAIT,
  ATTACHMENT_STATES.FAILED,
]);

export function createAttachmentQueueRepository(db) {
  return {
    async listByJob(jobId) {
      return db.attachments.where('jobId').equals(jobId).sortBy('localSeq');
    },

    async getById(id) {
      return db.attachments.get(id);
    },

    async recoverInterruptedUploads() {
      const now = new Date().toISOString();
      return db.transaction('rw', db.attachments, async () => {
        const stuck = await db.attachments
          .where('uploadStatus')
          .equals(ATTACHMENT_STATES.UPLOADING)
          .toArray();
        const recovered = [];
        for (const item of stuck) {
          await db.attachments.update(item.id, {
            uploadStatus: ATTACHMENT_STATES.PENDING,
            progressPercent: 0,
            nextAttemptAt: null,
            updatedAt: now,
          });
          recovered.push(item.id);
        }
        return recovered;
      });
    },

    async resolveDependenciesAndGetDispatchable(nowMs = Date.now()) {
      const nowIso = new Date(nowMs).toISOString();
      return db.transaction('rw', db.attachments, db.operations, db.canonicalJobs, async () => {
        const all = await db.attachments.orderBy('localSeq').toArray();
        const dispatchable = [];

        for (const att of all) {
          if (att.uploadStatus === ATTACHMENT_STATES.UPLOADED) continue;

          const canonical = await db.canonicalJobs.get(att.jobId);
          if (!canonical || canonical.serverTombstone || canonical.accessRevoked) {
            if (att.uploadStatus !== ATTACHMENT_STATES.FAILED) {
              await db.attachments.update(att.id, {
                uploadStatus: ATTACHMENT_STATES.FAILED,
                lastError: 'Parent job was deleted or worker access was revoked.',
                updatedAt: nowIso,
              });
            }
            continue;
          }

          if (att.dependsOnOperationId) {
            const predOp = await db.operations.get(att.dependsOnOperationId);
            if (predOp && predOp.syncStatus !== 'ACKNOWLEDGED') {
              const blockingError =
                predOp.syncStatus === 'CONFLICT' || predOp.syncStatus === 'FAILED' || predOp.syncStatus === 'BLOCKED'
                  ? `Paused until job operation (${predOp.operationType}) conflict/error is resolved.`
                  : null;
              if (att.uploadStatus === ATTACHMENT_STATES.PENDING || blockingError !== att.lastError) {
                await db.attachments.update(att.id, {
                  uploadStatus: ATTACHMENT_STATES.LOCAL,
                  lastError: blockingError,
                  updatedAt: nowIso,
                });
              }
              continue;
            }
          }

          if (att.uploadStatus === ATTACHMENT_STATES.LOCAL) {
            await db.attachments.update(att.id, {
              uploadStatus: ATTACHMENT_STATES.PENDING,
              lastError: null,
              updatedAt: nowIso,
            });
            dispatchable.push(await db.attachments.get(att.id));
            continue;
          }

          if (att.uploadStatus === ATTACHMENT_STATES.PENDING) {
            dispatchable.push(att);
          } else if (
            att.uploadStatus === ATTACHMENT_STATES.RETRY_WAIT &&
            (!att.nextAttemptAt || Date.parse(att.nextAttemptAt) <= nowMs)
          ) {
            dispatchable.push(att);
          }
        }

        return dispatchable;
      });
    },

    async markUploading(id, progressPercent = 15) {
      const now = new Date().toISOString();
      return db.transaction('rw', db.attachments, async () => {
        const current = await db.attachments.get(id);
        if (!current) return null;
        await db.attachments.update(id, {
          uploadStatus: ATTACHMENT_STATES.UPLOADING,
          attemptCount: (current.attemptCount ?? 0) + 1,
          progressPercent,
          nextAttemptAt: null,
          updatedAt: now,
        });
        return db.attachments.get(id);
      });
    },

    async markProgress(id, progressPercent) {
      await db.attachments.update(id, {
        progressPercent,
        updatedAt: new Date().toISOString(),
      });
    },

    async markRetryWait(id, { errorMessage, nextAttemptAt }) {
      await db.attachments.update(id, {
        uploadStatus: ATTACHMENT_STATES.RETRY_WAIT,
        progressPercent: 0,
        lastError: errorMessage,
        nextAttemptAt,
        updatedAt: new Date().toISOString(),
      });
      return db.attachments.get(id);
    },

    async markFailed(id, { errorMessage }) {
      await db.attachments.update(id, {
        uploadStatus: ATTACHMENT_STATES.FAILED,
        progressPercent: 0,
        lastError: errorMessage,
        nextAttemptAt: null,
        updatedAt: new Date().toISOString(),
      });
      return db.attachments.get(id);
    },

    async resetToPending(id) {
      await db.attachments.update(id, {
        uploadStatus: ATTACHMENT_STATES.PENDING,
        progressPercent: 0,
        nextAttemptAt: null,
        updatedAt: new Date().toISOString(),
      });
    },

    async markUploaded(id, { verifiedAt = new Date().toISOString(), retentionMs = 24 * 60 * 60 * 1000 } = {}) {
      const retainedUntil = new Date(Date.parse(verifiedAt) + retentionMs).toISOString();
      await db.attachments.update(id, {
        uploadStatus: ATTACHMENT_STATES.UPLOADED,
        progressPercent: 100,
        verifiedAt,
        blobRetainedUntil: retainedUntil,
        lastError: null,
        nextAttemptAt: null,
        updatedAt: new Date().toISOString(),
      });
      return db.attachments.get(id);
    },

    async retryAttachment(id) {
      const current = await db.attachments.get(id);
      if (!current) return null;
      if (current.uploadStatus === ATTACHMENT_STATES.UPLOADED) return current;
      await db.attachments.update(id, {
        uploadStatus: ATTACHMENT_STATES.PENDING,
        progressPercent: 0,
        nextAttemptAt: null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      });
      return db.attachments.get(id);
    },

    async discardAttachment(id) {
      return db.transaction('rw', db.attachments, db.attachmentBlobs, async () => {
        const current = await db.attachments.get(id);
        if (!current) return false;
        if (current.uploadStatus === ATTACHMENT_STATES.UPLOADING || current.uploadStatus === ATTACHMENT_STATES.UPLOADED) {
          throw new Error(`Cannot discard attachment while status is ${current.uploadStatus}.`);
        }
        await db.attachmentBlobs.delete(id);
        await db.attachments.delete(id);
        return true;
      });
    },

    /**
     * Enforces Task 8 retention policy: NEVER deletes a local blob unless its
     * attachment record is UPLOADED (server VERIFIED) and its retention window elapsed
     * (or explicit post-verification cleanup was requested).
     */
    async pruneRetainedBlobs({ nowMs = Date.now(), forceAfterVerified = false } = {}) {
      return db.transaction('rw', db.attachments, db.attachmentBlobs, async () => {
        const allBlobs = await db.attachmentBlobs.toArray();
        let prunedCount = 0;

        for (const blobRow of allBlobs) {
          const meta = await db.attachments.get(blobRow.id);
          if (!meta) {
            await db.attachmentBlobs.delete(blobRow.id);
            prunedCount += 1;
            continue;
          }
          if (meta.uploadStatus !== ATTACHMENT_STATES.UPLOADED || !meta.verifiedAt) {
            continue;
          }
          const due =
            forceAfterVerified ||
            (meta.blobRetainedUntil && Date.parse(meta.blobRetainedUntil) <= nowMs);
          if (due) {
            await db.attachmentBlobs.delete(blobRow.id);
            prunedCount += 1;
          }
        }
        return prunedCount;
      });
    },
  };
}
