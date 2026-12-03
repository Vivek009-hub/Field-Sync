export function createAuditRepository(pool) {
  return {
    async insert({ userId, entityType, entityId, operationId = null, action, oldData = null, newData = null }, client = pool) {
      const { rows } = await client.query(
        `INSERT INTO audit_logs (user_id, entity_type, entity_id, operation_id, action, old_data, new_data)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
         RETURNING id, user_id, entity_type, entity_id, operation_id, action, old_data, new_data, created_at`,
        [
          userId,
          entityType,
          entityId,
          operationId,
          action,
          oldData === null ? null : JSON.stringify(oldData),
          newData === null ? null : JSON.stringify(newData),
        ]
      );
      return rows[0];
    },

    async findByEntity(entityType, entityId, client = pool) {
      const { rows } = await client.query(
        `SELECT id, user_id, entity_type, entity_id, operation_id, action, old_data, new_data, created_at
         FROM audit_logs
         WHERE entity_type = $1 AND entity_id = $2
         ORDER BY created_at ASC`,
        [entityType, entityId]
      );
      return rows;
    },
  };
}
