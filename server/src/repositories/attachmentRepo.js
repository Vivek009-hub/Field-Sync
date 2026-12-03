function mapAttachmentRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    uploadedBy: row.uploaded_by,
    operationId: row.operation_id,
    fileName: row.file_name,
    storageKey: row.storage_key,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size),
    checksumSha256: row.checksum_sha256,
    uploadStatus: row.upload_status,
    version: row.version,
    createdAt: row.created_at,
    verifiedAt: row.verified_at,
    deletedAt: row.deleted_at,
  };
}

export function createAttachmentRepository(pool) {
  return {
    async createPending(
      {
        jobId,
        uploadedBy,
        operationId = null,
        fileName,
        storageKey,
        mimeType,
        fileSize,
        checksumSha256,
      },
      client
    ) {
      const { rows } = await client.query(
        `INSERT INTO attachments (
           job_id, uploaded_by, operation_id, file_name, storage_key,
           mime_type, file_size, checksum_sha256, upload_status, version
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING_UPLOAD', 1)
         RETURNING *`,
        [jobId, uploadedBy, operationId, fileName, storageKey, mimeType, fileSize, checksumSha256]
      );
      return mapAttachmentRow(rows[0]);
    },

    async findById(id, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM attachments WHERE id = $1 AND deleted_at IS NULL`,
        [id]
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

    async listByJobId(jobId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM attachments
         WHERE job_id = $1 AND deleted_at IS NULL
         ORDER BY created_at ASC`,
        [jobId]
      );
      return rows.map(mapAttachmentRow);
    },

    async updateUploadStatus(id, expectedVersion, uploadStatus, client) {
      const verifiedAtClause = uploadStatus === 'VERIFIED' ? 'now()' : 'verified_at';
      const { rows } = await client.query(
        `UPDATE attachments
         SET upload_status = $3,
             verified_at = ${verifiedAtClause},
             version = version + 1
         WHERE id = $1 AND version = $2 AND deleted_at IS NULL
         RETURNING *`,
        [id, expectedVersion, uploadStatus]
      );
      return mapAttachmentRow(rows[0]);
    },
  };
}
