import crypto from 'node:crypto';

function mapAttachmentRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    uploadedBy: row.uploaded_by,
    operationId: row.operation_id ?? null,
    initiatedOperationId: row.initiated_operation_id ?? null,
    fileName: row.file_name,
    storageKey: row.storage_key,
    storageProvider: row.storage_provider || 'local',
    mimeType: row.mime_type,
    fileSize: Number(row.file_size),
    checksumSha256: row.checksum_sha256,
    uploadStatus: row.upload_status,
    failureReason: row.failure_reason ?? null,
    verifiedSize: row.verified_size !== null && row.verified_size !== undefined ? Number(row.verified_size) : null,
    verifiedChecksumSha256: row.verified_checksum_sha256 ?? null,
    version: row.version,
    createdAt: row.created_at,
    verifiedAt: row.verified_at ?? null,
    updatedAt: row.updated_at ?? row.created_at,
    deletedAt: row.deleted_at ?? null,
  };
}

export function createAttachmentRepository(pool) {
  return {
    async findById(id, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM attachments WHERE id = $1 AND deleted_at IS NULL`,
        [id]
      );
      return mapAttachmentRow(rows[0]);
    },

    async findByIdIncludingDeletedForUpdate(id, client) {
      const { rows } = await client.query(
        `SELECT * FROM attachments WHERE id = $1 FOR UPDATE`,
        [id]
      );
      return mapAttachmentRow(rows[0]);
    },

    async findByInitiatedOperationId(operationId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM attachments WHERE initiated_operation_id = $1`,
        [operationId]
      );
      return mapAttachmentRow(rows[0]);
    },

    async findByOperationId(operationId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM attachments WHERE operation_id = $1`,
        [operationId]
      );
      return mapAttachmentRow(rows[0]);
    },

    async findByStorageKey(storageKey, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM attachments WHERE storage_key = $1`,
        [storageKey]
      );
      return mapAttachmentRow(rows[0]);
    },

    async listVerifiedByJobId(jobId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM attachments
         WHERE job_id = $1 AND upload_status = 'VERIFIED' AND deleted_at IS NULL
         ORDER BY verified_at ASC, created_at ASC`,
        [jobId]
      );
      return rows.map(mapAttachmentRow);
    },

    async createPending(
      {
        id = crypto.randomUUID(),
        jobId,
        uploadedBy,
        operationId = null,
        initiatedOperationId = null,
        fileName,
        storageKey,
        storageProvider = 'local',
        mimeType,
        fileSize,
        checksumSha256,
      },
      client
    ) {
      const { rows } = await client.query(
        `INSERT INTO attachments (
           id, job_id, uploaded_by, operation_id, initiated_operation_id, file_name,
           storage_key, storage_provider, mime_type, file_size, checksum_sha256,
           upload_status, version, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'PENDING_UPLOAD', 1, now())
         RETURNING *`,
        [
          id,
          jobId,
          uploadedBy,
          operationId,
          initiatedOperationId,
          fileName,
          storageKey,
          storageProvider,
          mimeType,
          fileSize,
          checksumSha256.toLowerCase(),
        ]
      );
      return mapAttachmentRow(rows[0]);
    },

    async updateUploadStatus(id, { uploadStatus, failureReason = null }, client = pool) {
      const { rows } = await client.query(
        `UPDATE attachments
         SET upload_status = $2,
             failure_reason = $3,
             updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL
         RETURNING *`,
        [id, uploadStatus, failureReason]
      );
      return mapAttachmentRow(rows[0]);
    },

    async markVerified(id, { operationId, verifiedSize, verifiedChecksumSha256 }, client) {
      const { rows } = await client.query(
        `UPDATE attachments
         SET operation_id = $2,
             upload_status = 'VERIFIED',
             verified_size = $3,
             verified_checksum_sha256 = $4,
             failure_reason = NULL,
             verified_at = now(),
             updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL AND upload_status <> 'VERIFIED'
         RETURNING *`,
        [id, operationId, verifiedSize, verifiedChecksumSha256.toLowerCase()]
      );
      return mapAttachmentRow(rows[0]);
    },

    async listStaleOrDeletedJobUnverified(cutoffDate, client = pool) {
      const { rows } = await client.query(
        `SELECT a.*
         FROM attachments a
         JOIN jobs j ON j.id = a.job_id
         WHERE a.deleted_at IS NULL
           AND a.upload_status IN ('PENDING_UPLOAD', 'UPLOADING', 'UPLOAD_FAILED')
           AND (a.updated_at <= $1 OR j.deleted_at IS NOT NULL)`,
        [cutoffDate.toISOString()]
      );
      return rows.map(mapAttachmentRow);
    },

    async markCleanedOrphan(id, reason, client) {
      const { rows } = await client.query(
        `UPDATE attachments
         SET upload_status = 'UPLOAD_FAILED',
             failure_reason = $2,
             deleted_at = now(),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [id, reason]
      );
      return mapAttachmentRow(rows[0]);
    },
  };
}
