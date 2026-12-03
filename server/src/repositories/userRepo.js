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
  };
}
