function mapFieldHistoryRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    fieldName: row.field_name,
    fromVersion: row.from_version,
    toVersion: row.to_version,
    oldValue: row.old_value,
    newValue: row.new_value,
    changedBy: row.changed_by,
    operationId: row.operation_id,
    changedAt: row.changed_at,
  };
}

export function createFieldHistoryRepository(pool) {
  return {
    async recordFieldChanges(changes, client) {
      if (!changes.length) return [];
      const inserted = [];
      for (const ch of changes) {
        const { rows } = await client.query(
          `INSERT INTO field_history (
             entity_type, entity_id, field_name, from_version, to_version,
             old_value, new_value, changed_by, operation_id
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
           RETURNING *`,
          [
            ch.entityType,
            ch.entityId,
            ch.fieldName,
            ch.fromVersion,
            ch.toVersion,
            ch.oldValue === undefined ? null : JSON.stringify(ch.oldValue),
            ch.newValue === undefined ? null : JSON.stringify(ch.newValue),
            ch.changedBy,
            ch.operationId ?? null,
          ]
        );
        inserted.push(mapFieldHistoryRow(rows[0]));
      }
      return inserted;
    },

    /**
     * Returns distinct field names modified in versions (afterVersion, upToVersion].
     * Used to prove whether a stale baseVersion edit overlaps with intervening server changes.
     */
    async getChangedFieldsBetweenVersions(entityType, entityId, afterVersion, upToVersion, client = pool) {
      const { rows } = await client.query(
        `SELECT DISTINCT field_name
         FROM field_history
         WHERE entity_type = $1
           AND entity_id = $2
           AND to_version > $3
           AND to_version <= $4
         ORDER BY field_name ASC`,
        [entityType, entityId, afterVersion, upToVersion]
      );
      return rows.map((r) => r.field_name);
    },

    async listChangesBetweenVersions(entityType, entityId, afterVersion, upToVersion, client = pool) {
      const { rows } = await client.query(
        `SELECT *
         FROM field_history
         WHERE entity_type = $1
           AND entity_id = $2
           AND to_version > $3
           AND to_version <= $4
         ORDER BY to_version ASC, changed_at ASC`,
        [entityType, entityId, afterVersion, upToVersion]
      );
      return rows.map(mapFieldHistoryRow);
    },

    /**
     * Reconstructs field values at afterVersion (baseVersion) using the earliest
     * recorded old_value for each modified field in (afterVersion, upToVersion].
     */
    async reconstructBaseData(entityType, entityId, afterVersion, upToVersion, currentSnapshot, client = pool) {
      const rows = await this.listChangesBetweenVersions(
        entityType,
        entityId,
        afterVersion,
        upToVersion,
        client
      );
      if (rows.length === 0) {
        return { historyAvailable: false, changedFields: [], baseData: null };
      }

      const baseData = { ...currentSnapshot };
      const seenField = new Set();
      for (const row of rows) {
        if (!seenField.has(row.fieldName)) {
          seenField.add(row.fieldName);
          if (row.fieldName in baseData) {
            baseData[row.fieldName] = row.oldValue;
          }
        }
      }

      return {
        historyAvailable: true,
        changedFields: [...seenField].sort(),
        baseData,
      };
    },

    async listByEntity(entityType, entityId, client = pool) {
      const { rows } = await client.query(
        `SELECT * FROM field_history
         WHERE entity_type = $1 AND entity_id = $2
         ORDER BY to_version ASC, changed_at ASC`,
        [entityType, entityId]
      );
      return rows.map(mapFieldHistoryRow);
    },
  };
}
