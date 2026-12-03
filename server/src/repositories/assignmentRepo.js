export function createAssignmentRepository(pool) {
  return {
    async isUserAssigned(jobId, userId, client = pool) {
      const { rows } = await client.query(
        `SELECT 1 FROM job_assignments
         WHERE job_id = $1 AND user_id = $2 AND is_active = true
         LIMIT 1`,
        [jobId, userId]
      );
      return rows.length > 0;
    },

    async listActiveByJobId(jobId, client = pool) {
      const { rows } = await client.query(
        `SELECT ja.user_id, u.name, u.email, ja.assigned_at
         FROM job_assignments ja
         JOIN users u ON u.id = ja.user_id
         WHERE ja.job_id = $1 AND ja.is_active = true
         ORDER BY ja.assigned_at ASC`,
        [jobId]
      );
      return rows.map((r) => ({
        userId: r.user_id,
        name: r.name,
        email: r.email,
        assignedAt: r.assigned_at,
      }));
    },

    async replaceActiveAssignments(jobId, userIds, assignedBy, client) {
      await client.query(
        `UPDATE job_assignments
         SET is_active = false, unassigned_at = now(), version = version + 1
         WHERE job_id = $1 AND is_active = true AND NOT (user_id = ANY($2::uuid[]))`,
        [jobId, userIds]
      );

      for (const userId of userIds) {
        await client.query(
          `INSERT INTO job_assignments (job_id, user_id, assigned_by, is_active, version)
           VALUES ($1, $2, $3, true, 1)
           ON CONFLICT (job_id, user_id) WHERE is_active = true
           DO NOTHING`,
          [jobId, userId, assignedBy]
        );
      }

      return this.listActiveByJobId(jobId, client);
    },

    async deactivateAllForJob(jobId, client) {
      await client.query(
        `UPDATE job_assignments
         SET is_active = false, unassigned_at = now(), version = version + 1
         WHERE job_id = $1 AND is_active = true`,
        [jobId]
      );
    },
  };
}
