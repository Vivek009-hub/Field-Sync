function mapJobRow(row, assignees = [], checklistItems = [], notes = [], attachments = []) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    equipmentId: row.equipment_id,
    equipmentName: row.equipment_name ?? null,
    location: row.location,
    priority: row.priority,
    status: row.status,
    dueDate: row.due_date,
    version: row.version,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
    assignees,
    checklistItems,
    notes,
    attachments,
  };
}

export function createJobRepository(pool) {
  return {
    async findAll({ assignedUserId = null, status = null, priority = null, limit = 50, offset = 0 }, client = pool) {
      const conditions = ['j.deleted_at IS NULL'];
      const params = [];

      if (assignedUserId) {
        params.push(assignedUserId);
        conditions.push(
          `EXISTS (
             SELECT 1 FROM job_assignments ja_filter
             WHERE ja_filter.job_id = j.id
               AND ja_filter.user_id = $${params.length}
               AND ja_filter.is_active = true
           )`
        );
      }

      if (status) {
        params.push(status);
        conditions.push(`j.status = $${params.length}`);
      }

      if (priority) {
        params.push(priority);
        conditions.push(`j.priority = $${params.length}`);
      }

      params.push(limit);
      const limitIdx = params.length;
      params.push(offset);
      const offsetIdx = params.length;

      const { rows } = await client.query(
        `SELECT j.*,
                COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'userId', u.id,
                        'name', u.name,
                        'email', u.email,
                        'assignedAt', ja.assigned_at
                      )
                      ORDER BY ja.assigned_at ASC
                    )
                    FROM job_assignments ja
                    JOIN users u ON u.id = ja.user_id
                    WHERE ja.job_id = j.id AND ja.is_active = true
                  ),
                  '[]'::json
                ) AS assignees,
                COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'id', jci.id,
                        'jobId', jci.job_id,
                        'description', jci.description,
                        'sortOrder', jci.sort_order,
                        'isCompleted', jci.is_completed,
                        'completedBy', jci.completed_by,
                        'completedAt', jci.completed_at,
                        'version', jci.version,
                        'updatedAt', jci.updated_at
                      )
                      ORDER BY jci.sort_order ASC, jci.created_at ASC
                    )
                    FROM job_checklist_items jci
                    WHERE jci.job_id = j.id AND jci.deleted_at IS NULL
                  ),
                  '[]'::json
                ) AS checklist_items,
                COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'id', n.id,
                        'jobId', n.job_id,
                        'authorId', n.author_id,
                        'body', n.body,
                        'clientNoteId', n.client_note_id,
                        'version', n.version,
                        'createdAt', n.created_at
                      )
                      ORDER BY n.created_at ASC
                    )
                    FROM notes n
                    WHERE n.job_id = j.id AND n.deleted_at IS NULL
                  ),
                  '[]'::json
                ) AS notes,
                COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'id', a.id,
                        'jobId', a.job_id,
                        'uploadedBy', a.uploaded_by,
                        'fileName', a.file_name,
                        'mimeType', a.mime_type,
                        'fileSize', a.file_size,
                        'checksumSha256', a.checksum_sha256,
                        'uploadStatus', a.upload_status,
                        'version', a.version,
                        'verifiedAt', a.verified_at,
                        'createdAt', a.created_at
                      )
                      ORDER BY a.verified_at ASC, a.created_at ASC
                    )
                    FROM attachments a
                    WHERE a.job_id = j.id AND a.upload_status = 'VERIFIED' AND a.deleted_at IS NULL
                  ),
                  '[]'::json
                ) AS attachments
         FROM jobs j
         WHERE ${conditions.join(' AND ')}
         ORDER BY j.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );

      return rows.map((r) =>
        mapJobRow(r, r.assignees || [], r.checklist_items || [], r.notes || [], r.attachments || [])
      );
    },

    async findById(id, client = pool) {
      const { rows } = await client.query(
        `SELECT j.*,
                COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'userId', u.id,
                        'name', u.name,
                        'email', u.email,
                        'assignedAt', ja.assigned_at
                      )
                      ORDER BY ja.assigned_at ASC
                    )
                    FROM job_assignments ja
                    JOIN users u ON u.id = ja.user_id
                    WHERE ja.job_id = j.id AND ja.is_active = true
                  ),
                  '[]'::json
                ) AS assignees,
                COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'id', jci.id,
                        'jobId', jci.job_id,
                        'description', jci.description,
                        'sortOrder', jci.sort_order,
                        'isCompleted', jci.is_completed,
                        'completedBy', jci.completed_by,
                        'completedAt', jci.completed_at,
                        'version', jci.version,
                        'updatedAt', jci.updated_at
                      )
                      ORDER BY jci.sort_order ASC, jci.created_at ASC
                    )
                    FROM job_checklist_items jci
                    WHERE jci.job_id = j.id AND jci.deleted_at IS NULL
                  ),
                  '[]'::json
                ) AS checklist_items,
                COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'id', n.id,
                        'jobId', n.job_id,
                        'authorId', n.author_id,
                        'body', n.body,
                        'clientNoteId', n.client_note_id,
                        'version', n.version,
                        'createdAt', n.created_at
                      )
                      ORDER BY n.created_at ASC
                    )
                    FROM notes n
                    WHERE n.job_id = j.id AND n.deleted_at IS NULL
                  ),
                  '[]'::json
                ) AS notes,
                COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'id', a.id,
                        'jobId', a.job_id,
                        'uploadedBy', a.uploaded_by,
                        'fileName', a.file_name,
                        'mimeType', a.mime_type,
                        'fileSize', a.file_size,
                        'checksumSha256', a.checksum_sha256,
                        'uploadStatus', a.upload_status,
                        'version', a.version,
                        'verifiedAt', a.verified_at,
                        'createdAt', a.created_at
                      )
                      ORDER BY a.verified_at ASC, a.created_at ASC
                    )
                    FROM attachments a
                    WHERE a.job_id = j.id AND a.upload_status = 'VERIFIED' AND a.deleted_at IS NULL
                  ),
                  '[]'::json
                ) AS attachments
         FROM jobs j
         WHERE j.id = $1 AND j.deleted_at IS NULL`,
        [id]
      );
      if (!rows[0]) return null;
      return mapJobRow(
        rows[0],
        rows[0].assignees || [],
        rows[0].checklist_items || [],
        rows[0].notes || [],
        rows[0].attachments || []
      );
    },

    async findByIdIncludingDeletedForUpdate(id, client) {
      const { rows } = await client.query(
        `SELECT * FROM jobs WHERE id = $1 FOR UPDATE`,
        [id]
      );
      return rows[0] ? mapJobRow(rows[0], []) : null;
    },

    async findByIdForUpdate(id, client) {
      const { rows } = await client.query(
        `SELECT * FROM jobs WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id]
      );
      return rows[0] ? mapJobRow(rows[0], []) : null;
    },

    async create({ title, description, equipmentId, equipmentName = null, location, priority, dueDate, createdBy }, client) {
      const { rows } = await client.query(
        `INSERT INTO jobs (title, description, equipment_id, equipment_name, location, priority, status, due_date, version, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'CREATED', $7, 1, $8)
         RETURNING *`,
        [title, description ?? '', equipmentId, equipmentName, location, priority ?? 'MEDIUM', dueDate ?? null, createdBy]
      );
      return mapJobRow(rows[0], []);
    },

    async updateWithVersion(
      id,
      expectedVersion,
      { title, description, equipmentId, equipmentName = null, location, priority, status, dueDate },
      client
    ) {
      const { rows } = await client.query(
        `UPDATE jobs
         SET title = $3,
             description = $4,
             equipment_id = $5,
             equipment_name = $6,
             location = $7,
             priority = $8,
             status = $9,
             due_date = $10,
             version = version + 1,
             updated_at = now()
         WHERE id = $1 AND version = $2 AND deleted_at IS NULL
         RETURNING *`,
        [id, expectedVersion, title, description, equipmentId, equipmentName, location, priority, status, dueDate]
      );
      return rows[0] ? mapJobRow(rows[0], []) : null;
    },

    async softDeleteWithVersion(id, expectedVersion, deletedBy, client) {
      const { rows } = await client.query(
        `UPDATE jobs
         SET deleted_at = now(),
             deleted_by = $3,
             version = version + 1,
             updated_at = now()
         WHERE id = $1 AND version = $2 AND deleted_at IS NULL
         RETURNING *`,
        [id, expectedVersion, deletedBy]
      );
      return rows[0] ? mapJobRow(rows[0], []) : null;
    },
  };
}
