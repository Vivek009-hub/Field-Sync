function mapUserRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createUserRepository(pool) {
  return {
    async findById(id, client = pool) {
      const { rows } = await client.query(
        `SELECT id, name, email, role, is_active, created_at, updated_at
         FROM users
         WHERE id = $1`,
        [id]
      );
      return mapUserRow(rows[0]);
    },

    async findByEmailForAuth(email, client = pool) {
      const { rows } = await client.query(
        `SELECT id, name, email, password_hash, role, is_active, created_at, updated_at
         FROM users
         WHERE LOWER(email) = LOWER($1)`,
        [email]
      );
      if (!rows[0]) return null;
      return {
        ...mapUserRow(rows[0]),
        passwordHash: rows[0].password_hash,
      };
    },

    async create({ name, email, passwordHash, role }, client = pool) {
      const { rows } = await client.query(
        `INSERT INTO users (name, email, password_hash, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, email, role, is_active, created_at, updated_at`,
        [name, email, passwordHash, role]
      );
      return mapUserRow(rows[0]);
    },

    async findActiveByIds(ids, client = pool) {
      if (!ids.length) return [];
      const { rows } = await client.query(
        `SELECT id, name, email, role, is_active, created_at, updated_at
         FROM users
         WHERE id = ANY($1::uuid[]) AND is_active = true`,
        [ids]
      );
      return rows.map(mapUserRow);
    },

    async listUsers({ role = null, activeOnly = false } = {}, client = pool) {
      const conditions = [];
      const params = [];
      if (role) {
        params.push(role);
        conditions.push(`role = $${params.length}`);
      }
      if (activeOnly) {
        conditions.push(`is_active = true`);
      }
      const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await client.query(
        `SELECT id, name, email, role, is_active, created_at, updated_at
         FROM users
         ${whereClause}
         ORDER BY created_at ASC`,
        params
      );
      return rows.map(mapUserRow);
    },

    async updateRoleAndStatus(id, { role, isActive }, client = pool) {
      const { rows } = await client.query(
        `UPDATE users
         SET role = COALESCE($2, role),
             is_active = COALESCE($3, is_active),
             updated_at = now()
         WHERE id = $1
         RETURNING id, name, email, role, is_active, created_at, updated_at`,
        [id, role ?? null, isActive ?? null]
      );
      return mapUserRow(rows[0]);
    },
  };
}
