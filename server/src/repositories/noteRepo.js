function mapNoteRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    authorId: row.author_id,
    body: row.body,
    clientNoteId: row.client_note_id,
    version: row.version,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  };
}

/**
 * Notes are strictly append-only (no body mutation methods exposed).
 */
export function createNoteRepository(pool) {
  return {
    async listByJobId(jobId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM notes
         WHERE job_id = $1 AND deleted_at IS NULL
         ORDER BY created_at ASC`,
        [jobId]
      );
      return rows.map(mapNoteRow);
    },

    async findById(id, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM notes WHERE id = $1 AND deleted_at IS NULL`,
        [id]
      );
      return mapNoteRow(rows[0]);
    },

    async findByClientNoteId(clientNoteId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM notes WHERE client_note_id = $1`,
        [clientNoteId]
      );
      return mapNoteRow(rows[0]);
    },

    async createAppendOnly({ id = null, jobId, authorId, body, clientNoteId = null }, client) {
      const { rows } = await client.query(
        `INSERT INTO notes (id, job_id, author_id, body, client_note_id, version)
         VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, 1)
         RETURNING *`,
        [id, jobId, authorId, body, clientNoteId]
      );
      return mapNoteRow(rows[0]);
    },
  };
}
