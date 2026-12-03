function mapJobRow(row, assignees = []) {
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
                  json_agg(
                    json_build_object(
                      'userId', u.id,
                      'name', u.name,
                      'email', u.email,
                      'assignedAt', ja.assigned_at
                    )
                    ORDER BY ja.assigned_at ASC
                  ) FILTER (WHERE ja.is_active = true AND u.id IS NOT NULL),
                  '[]'::json
                ) AS assignees
         FROM jobs j
         LEFT JOIN job_assignments ja ON ja.job_id = j.id AND ja.is_active = true
         LEFT JOIN users u ON u.id = ja.user_id
         WHERE ${conditions.join(' AND ')}
         GROUP BY j.id
         ORDER BY j.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );

      return rows.map((r) => mapJobRow(r, r.assignees || []));
    },

    async findById(id, client = pool) {
      const { rows } = await client.query(
        `SELECT j.*,
                COALESCE(
                  json_agg(
                    json_build_object(
                      'userId', u.id,
                      'name', u.name,
                      'email', u.email,
                      'assignedAt', ja.assigned_at
                    )
                    ORDER BY ja.assigned_at ASC
                  ) FILTER (WHERE ja.is_active = true AND u.id IS NOT NULL),
                  '[]'::json
                ) AS assignees
         FROM jobs j
         LEFT JOIN job_assignments ja ON ja.job_id = j.id AND ja.is_active = true
         LEFT JOIN users u ON u.id = ja.user_id
         WHERE j.id = $1 AND j.deleted_at IS NULL
         GROUP BY j.id`,
        [id]
      );
      if (!rows[0]) return null;
      return mapJobRow(rows[0], rows[0].assignees || []);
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
