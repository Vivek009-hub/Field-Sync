import { hashCanonicalPayload } from '../utils/canonicalHash.js';

function mapOperationRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    operationId: row.operation_id,
    userId: row.user_id,
    deviceId: row.device_id,
    schemaVersion: row.schema_version,
    entityType: row.entity_type,
    entityId: row.entity_id,
    jobId: row.job_id,
    operationType: row.operation_type,
    payload: row.payload,
    payloadHash: row.payload_hash,
    baseVersion: row.base_version,
    resultVersion: row.result_version,
    predecessorOperationId: row.predecessor_operation_id,
    status: row.status,
    outcomePayload: row.outcome_payload,
    clientCreatedAt: row.client_created_at,
    processedAt: row.processed_at,
  };
}

export function createOperationRepository(pool) {
  return {
    async findByOperationId(operationId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM operations WHERE operation_id = $1`,
        [operationId]
      );
      return mapOperationRow(rows[0]);
    },

    async recordOutcome(
      {
        operationId,
        userId,
        deviceId,
        schemaVersion,
        entityType,
        entityId,
        jobId = null,
        operationType,
        payload,
        baseVersion,
        resultVersion = null,
        predecessorOperationId = null,
        status,
        outcomePayload,
        clientCreatedAt = null,
      },
      client
    ) {
      const payloadHash = hashCanonicalPayload(payload);
      const { rows } = await client.query(
        `INSERT INTO operations (
           operation_id, user_id, device_id, schema_version,
           entity_type, entity_id, job_id, operation_type,
           payload, payload_hash, base_version, result_version,
           predecessor_operation_id, status, outcome_payload, client_created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15::jsonb, $16)
         ON CONFLICT (operation_id) DO NOTHING
         RETURNING *`,
        [
          operationId,
          userId,
          deviceId,
          schemaVersion,
          entityType,
          entityId,
          jobId,
          operationType,
          JSON.stringify(payload),
          payloadHash,
          baseVersion,
          resultVersion,
          predecessorOperationId,
          status,
          JSON.stringify(outcomePayload),
          clientCreatedAt,
        ]
      );

      if (rows[0]) {
        return { inserted: true, operation: mapOperationRow(rows[0]) };
      }

      const existing = await this.findByOperationId(operationId, client);
      return { inserted: false, operation: existing, payloadHashMismatch: existing?.payloadHash !== payloadHash };
    },

    async listByEntity(entityType, entityId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM operations
         WHERE entity_type = $1 AND entity_id = $2
         ORDER BY processed_at ASC`,
        [entityType, entityId]
      );
      return rows.map(mapOperationRow);
    },

    async pruneReceiptsBefore(cutoffTimestamp, client = pool) {
      // Only prune receipts not referenced by unresolved conflicts or audit logs if retention policy enables pruning
      const { rowCount } = await client.query(
        `DELETE FROM operations o
         WHERE o.processed_at < $1
           AND NOT EXISTS (SELECT 1 FROM conflicts c WHERE c.operation_id = o.operation_id)
           AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.operation_id = o.operation_id)
           AND NOT EXISTS (SELECT 1 FROM field_history fh WHERE fh.operation_id = o.operation_id)
           AND NOT EXISTS (SELECT 1 FROM attachments att WHERE att.operation_id = o.operation_id)
           AND NOT EXISTS (SELECT 1 FROM change_feed cf WHERE cf.source_operation_id = o.operation_id)`,
        [cutoffTimestamp]
      );
      return rowCount;
    },
  };
}
