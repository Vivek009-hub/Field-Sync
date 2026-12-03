function mapConflictRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    jobId: row.job_id,
    operationId: row.operation_id,
    serverVersion: row.server_version,
    incomingVersion: row.incoming_version,
    conflictType: row.conflict_type,
    fieldName: row.field_name,
    reason: row.reason,
    baseData: row.base_data,
    serverData: row.server_data,
    incomingData: row.incoming_data,
    status: row.status,
    resolvedBy: row.resolved_by,
    resolutionAction: row.resolution_action,
    resolutionData: row.resolution_data,
    resolutionOperationId: row.resolution_operation_id ?? null,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

export function createConflictRepository(pool) {
  return {
    async createConflict(
      {
        entityType,
        entityId,
        jobId = null,
        operationId,
        serverVersion,
        incomingVersion,
        conflictType,
        fieldName = null,
        reason,
        baseData = null,
        serverData,
        incomingData,
      },
      client
    ) {
      const { rows } = await client.query(
        `INSERT INTO conflicts (
           entity_type, entity_id, job_id, operation_id,
           server_version, incoming_version, conflict_type, field_name,
           reason, base_data, server_data, incoming_data, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, 'OPEN')
         ON CONFLICT (operation_id) DO NOTHING
         RETURNING *`,
        [
          entityType,
          entityId,
          jobId,
          operationId,
          serverVersion,
          incomingVersion,
          conflictType,
          fieldName,
          reason,
          baseData === null ? null : JSON.stringify(baseData),
          JSON.stringify(serverData),
          JSON.stringify(incomingData),
        ]
      );
      if (rows[0]) {
        return mapConflictRow(rows[0]);
      }
      return this.findByOperationId(operationId, client);
    },

    async findByOperationId(operationId, client = pool) {
      const { rows } = await client.query(`SELECT * FROM conflicts WHERE operation_id = $1`, [operationId]);
      return mapConflictRow(rows[0]);
    },

    async findByResolutionOperationId(resolutionOperationId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM conflicts WHERE resolution_operation_id = $1`,
        [resolutionOperationId]
      );
      return mapConflictRow(rows[0]);
    },

    async findResolvedByActor(userId, client = pool) {
      const { rows } = await client.query(
        `SELECT c.id, c.operation_id, c.resolution_action, c.resolution_data, c.resolved_at, c.resolved_by
         FROM conflicts c
         JOIN operations o ON o.operation_id = c.operation_id
         WHERE o.user_id = $1 AND c.status = 'RESOLVED'
         ORDER BY c.resolved_at ASC`,
        [userId]
      );
      return rows.map((r) => ({
        conflictId: r.id,
        operationId: r.operation_id,
        resolutionAction: r.resolution_action,
        resolutionData: r.resolution_data,
        resolvedAt: r.resolved_at,
        resolvedBy: r.resolved_by,
      }));
    },

    async findById(id, client = pool) {
      const { rows } = await client.query(`SELECT * FROM conflicts WHERE id = $1`, [id]);
      return mapConflictRow(rows[0]);
    },

    async findByIdForUpdate(id, client) {
      const { rows } = await client.query(`SELECT * FROM conflicts WHERE id = $1 FOR UPDATE`, [id]);
      return mapConflictRow(rows[0]);
    },

    async listByStatus({ status = 'OPEN', jobId = null }, client = pool) {
      const params = [status];
      let jobFilter = '';
      if (jobId) {
        params.push(jobId);
        jobFilter = `AND job_id = $${params.length}`;
      }
      const { rows } = await client.query(
        `SELECT * FROM conflicts
         WHERE status = $1 ${jobFilter}
         ORDER BY created_at ASC`,
        params
      );
      return rows.map(mapConflictRow);
    },

    async resolveConflict(
      id,
      { resolvedBy, resolutionAction, resolutionData = null, resolutionOperationId = null },
      client
    ) {
      const { rows } = await client.query(
        `UPDATE conflicts
         SET status = 'RESOLVED',
             resolved_by = $2,
             resolution_action = $3,
             resolution_data = $4::jsonb,
             resolution_operation_id = $5,
             resolved_at = now()
         WHERE id = $1 AND status IN ('OPEN', 'UNDER_REVIEW')
         RETURNING *`,
        [
          id,
          resolvedBy,
          resolutionAction,
          resolutionData === null ? null : JSON.stringify(resolutionData),
          resolutionOperationId,
        ]
      );
      return mapConflictRow(rows[0]);
    },
  };
}
