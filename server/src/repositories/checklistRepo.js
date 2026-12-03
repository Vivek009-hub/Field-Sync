function mapChecklistRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    description: row.description,
    sortOrder: row.sort_order,
    isCompleted: row.is_completed,
    completedBy: row.completed_by,
    completedAt: row.completed_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

export function createChecklistRepository(pool) {
  return {
    async listByJobId(jobId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM job_checklist_items
         WHERE job_id = $1 AND deleted_at IS NULL
         ORDER BY sort_order ASC, created_at ASC`,
        [jobId]
      );
      return rows.map(mapChecklistRow);
    },

    async findById(id, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM job_checklist_items WHERE id = $1 AND deleted_at IS NULL`,
        [id]
      );
      return mapChecklistRow(rows[0]);
    },

    async findByIdIncludingDeletedForUpdate(id, client) {
      const { rows } = await client.query(
        `SELECT * FROM job_checklist_items WHERE id = $1 FOR UPDATE`,
        [id]
      );
      return mapChecklistRow(rows[0]);
    },

    async findByIdForUpdate(id, client) {
      const { rows } = await client.query(
        `SELECT * FROM job_checklist_items WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id]
      );
      return mapChecklistRow(rows[0]);
    },

    async create({ id = null, jobId, description, sortOrder = 0 }, client) {
      const { rows } = await client.query(
        `INSERT INTO job_checklist_items (id, job_id, description, sort_order, is_completed, version)
         VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, false, 1)
         RETURNING *`,
        [id, jobId, description, sortOrder]
      );
      return mapChecklistRow(rows[0]);
    },

    async updateWithVersion(
      id,
      expectedVersion,
      { description, sortOrder, isCompleted, completedBy, completedAt },
      client
    ) {
      const { rows } = await client.query(
        `UPDATE job_checklist_items
         SET description = $3,
             sort_order = $4,
             is_completed = $5,
             completed_by = $6,
             completed_at = $7,
             version = version + 1,
             updated_at = now()
         WHERE id = $1 AND version = $2 AND deleted_at IS NULL
         RETURNING *`,
        [id, expectedVersion, description, sortOrder, isCompleted, completedBy, completedAt]
      );
      return mapChecklistRow(rows[0]);
    },

    async softDeleteWithVersion(id, expectedVersion, client) {
      const { rows } = await client.query(
        `UPDATE job_checklist_items
         SET deleted_at = now(),
             version = version + 1,
             updated_at = now()
         WHERE id = $1 AND version = $2 AND deleted_at IS NULL
         RETURNING *`,
        [id, expectedVersion]
      );
      return mapChecklistRow(rows[0]);
    },
  };
}
