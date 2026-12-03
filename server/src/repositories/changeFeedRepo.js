function mapFeedRow(row) {
  if (!row) return null;
  return {
    seq: Number(row.seq),
    entityType: row.entity_type,
    entityId: row.entity_id,
    jobId: row.job_id,
    changeType: row.change_type,
    newVersion: row.new_version,
    targetUserId: row.target_user_id,
    sourceOperationId: row.source_operation_id,
    committedAt: row.committed_at,
  };
}

export function createChangeFeedRepository(pool) {
  return {
    /**
     * Atomically allocates the next commit-safe sequence number from sync_cursor_state.
     * Because the UPDATE locks row id=1 until transaction COMMIT/ROLLBACK,
     * concurrent transactions cannot commit out-of-order seq values.
     */
    async appendEvent(
      {
        entityType,
        entityId,
        jobId,
        changeType,
        newVersion,
        targetUserId = null,
        sourceOperationId = null,
      },
      client
    ) {
      const { rows: seqRows } = await client.query(
        `UPDATE sync_cursor_state
         SET last_seq = last_seq + 1,
             updated_at = now()
         WHERE id = 1
         RETURNING last_seq`
      );
      const nextSeq = seqRows[0].last_seq;

      const { rows } = await client.query(
        `INSERT INTO change_feed (
           seq, entity_type, entity_id, job_id, change_type,
           new_version, target_user_id, source_operation_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [nextSeq, entityType, entityId, jobId, changeType, newVersion, targetUserId, sourceOperationId]
      );
      return mapFeedRow(rows[0]);
    },

    async readSinceCursor({ cursor = 0, actor, limit = 100 }, client = pool) {
      const { rows: stateRows } = await client.query(
        `SELECT last_seq, min_retained_seq FROM sync_cursor_state WHERE id = 1`
      );
      const lastSeq = Number(stateRows[0]?.last_seq ?? 0);
      const minRetainedSeq = Number(stateRows[0]?.min_retained_seq ?? 0);

      if (cursor < minRetainedSeq) {
        return {
          requiresRebootstrap: true,
          minRetainedSeq,
          nextCursor: lastSeq,
          hasMore: false,
          changes: [],
        };
      }

      const fetchLimit = limit + 1;

      if (actor.role === 'FIELD_WORKER') {
        const { rows } = await client.query(
          `SELECT cf.*
           FROM change_feed cf
           WHERE cf.seq > $1
             AND (
               (cf.change_type = 'ACCESS_REVOKED' AND cf.target_user_id = $2)
               OR (
                 cf.target_user_id IS NULL
                 AND cf.change_type <> 'ACCESS_REVOKED'
                 AND EXISTS (
                   SELECT 1 FROM job_assignments ja
                   WHERE ja.job_id = cf.job_id
                     AND ja.user_id = $2
                     AND ja.is_active = true
                 )
               )
             )
           ORDER BY cf.seq ASC
           LIMIT $3`,
          [cursor, actor.id, fetchLimit]
        );
        const hasMore = rows.length > limit;
        const pageRows = hasMore ? rows.slice(0, limit) : rows;
        const changes = pageRows.map(mapFeedRow);
        const nextCursor = hasMore ? changes[changes.length - 1].seq : Math.max(cursor, lastSeq);
        return { requiresRebootstrap: false, minRetainedSeq, nextCursor, hasMore, changes };
      }

      const { rows } = await client.query(
        `SELECT cf.*
         FROM change_feed cf
         WHERE cf.seq > $1
           AND cf.change_type <> 'ACCESS_REVOKED'
         ORDER BY cf.seq ASC
         LIMIT $2`,
        [cursor, fetchLimit]
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const changes = pageRows.map(mapFeedRow);
      const nextCursor = hasMore ? changes[changes.length - 1].seq : Math.max(cursor, lastSeq);
      return { requiresRebootstrap: false, minRetainedSeq, nextCursor, hasMore, changes };
    },

    async advanceRetentionFloor(newMinRetainedSeq, client = pool) {
      const { rows: stateRows } = await client.query(
        `UPDATE sync_cursor_state
         SET min_retained_seq = GREATEST(min_retained_seq, LEAST($1::bigint, last_seq)),
             updated_at = now()
         WHERE id = 1
         RETURNING min_retained_seq`,
        [newMinRetainedSeq]
      );
      const floor = Number(stateRows[0].min_retained_seq);
      const { rowCount } = await client.query(
        `DELETE FROM change_feed WHERE seq <= $1`,
        [floor]
      );
      return { minRetainedSeq: floor, prunedRows: rowCount };
    },
  };
}
