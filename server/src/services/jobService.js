import { withTransaction } from '../db/pool.js';
import { createChangeFeedRepository } from '../repositories/changeFeedRepo.js';
import { createFieldHistoryRepository } from '../repositories/fieldHistoryRepo.js';
import {
  ConflictError,
  ForbiddenError,
  InvalidTransitionError,
  NotFoundError,
  ValidationError,
} from '../utils/errors.js';

const WORKER_UPDATABLE_FIELDS = new Set(['status', 'expectedVersion']);
const TRACKED_JOB_FIELDS = [
  'title',
  'description',
  'equipmentId',
  'equipmentName',
  'location',
  'priority',
  'status',
  'dueDate',
];

function serializeFieldValue(val) {
  return val instanceof Date ? val.toISOString() : val;
}

export function validateStatusTransition({ currentStatus, nextStatus, actorRole }) {
  if (!nextStatus || nextStatus === currentStatus) {
    return;
  }

  if (currentStatus === 'CREATED' && nextStatus === 'ASSIGNED') {
    if (actorRole === 'FIELD_WORKER') {
      throw new ForbiddenError('Field workers cannot transition a job to ASSIGNED.');
    }
    return;
  }

  if (currentStatus === 'ASSIGNED' && nextStatus === 'IN_PROGRESS') {
    return;
  }

  if (currentStatus === 'IN_PROGRESS' && nextStatus === 'COMPLETED') {
    return;
  }

  if (currentStatus === 'COMPLETED' && nextStatus === 'IN_PROGRESS') {
    if (actorRole !== 'ADMIN' && actorRole !== 'SUPERVISOR') {
      throw new ForbiddenError(
        'Only supervisors or administrators may reopen a completed job.',
        'REOPEN_REQUIRES_SUPERVISOR'
      );
    }
    return;
  }

  throw new InvalidTransitionError(
    `Invalid job status transition from ${currentStatus} to ${nextStatus}.`,
    [{ field: 'status', issue: `Transition ${currentStatus} -> ${nextStatus} is not allowed` }]
  );
}

export function createJobService({
  pool,
  jobRepo,
  assignmentRepo,
  userRepo,
  auditRepo,
  fieldHistoryRepo = createFieldHistoryRepository(pool),
  changeFeedRepo = createChangeFeedRepository(pool),
}) {
  return {
    async listJobs(actor, filters) {
      const assignedUserId = actor.role === 'FIELD_WORKER' ? actor.id : null;
      return jobRepo.findAll({
        assignedUserId,
        status: filters.status ?? null,
        priority: filters.priority ?? null,
        limit: filters.limit,
        offset: filters.offset,
      });
    },

    async getJobById(actor, jobId) {
      const job = await jobRepo.findById(jobId);
      if (!job) {
        throw new NotFoundError('Job not found.', 'JOB_NOT_FOUND');
      }

      if (actor.role === 'FIELD_WORKER') {
        const assigned = await assignmentRepo.isUserAssigned(jobId, actor.id);
        if (!assigned) {
          throw new ForbiddenError('You are not assigned to this job.', 'NOT_ASSIGNED_TO_JOB');
        }
      }

      return job;
    },

    async createJob(actor, input) {
      if (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR') {
        throw new ForbiddenError('Only supervisors or administrators may create jobs.');
      }

      return withTransaction(pool, async (client) => {
        const created = await jobRepo.create(
          {
            title: input.title,
            description: input.description,
            equipmentId: input.equipmentId,
            equipmentName: input.equipmentName ?? null,
            location: input.location,
            priority: input.priority,
            dueDate: input.dueDate,
            createdBy: actor.id,
          },
          client
        );

        await fieldHistoryRepo.recordFieldChanges(
          [
            {
              entityType: 'job',
              entityId: created.id,
              fieldName: 'status',
              fromVersion: 0,
              toVersion: created.version,
              oldValue: null,
              newValue: created.status,
              changedBy: actor.id,
            },
            {
              entityType: 'job',
              entityId: created.id,
              fieldName: 'priority',
              fromVersion: 0,
              toVersion: created.version,
              oldValue: null,
              newValue: created.priority,
              changedBy: actor.id,
            },
          ],
          client
        );

        await auditRepo.insert(
          {
            userId: actor.id,
            entityType: 'job',
            entityId: created.id,
            action: 'JOB_CREATED',
            oldData: null,
            newData: {
              title: created.title,
              equipmentId: created.equipmentId,
              equipmentName: created.equipmentName,
              priority: created.priority,
              status: created.status,
              version: created.version,
            },
          },
          client
        );

        await changeFeedRepo.appendEvent(
          {
            entityType: 'job',
            entityId: created.id,
            jobId: created.id,
            changeType: 'UPSERT',
            newVersion: created.version,
          },
          client
        );

        return created;
      });
    },

    /**
     * Shared domain mutation entry point for job updates.
     * Phase 5 sync engine will delegate here inside transactions to guarantee
     * identical RBAC, assignment, transition, version, field history, audit, and feed rules.
     */
    async updateJobTx(client, actor, jobId, input, operationId = null) {
      const current = await jobRepo.findByIdForUpdate(jobId, client);
      if (!current) {
        throw new NotFoundError('Job not found.', 'JOB_NOT_FOUND');
      }

      if (actor.role === 'FIELD_WORKER') {
        const assigned = await assignmentRepo.isUserAssigned(jobId, actor.id, client);
        if (!assigned) {
          throw new ForbiddenError('You are not assigned to this job.', 'NOT_ASSIGNED_TO_JOB');
        }

        const attemptedDisallowed = Object.entries(input)
          .filter(([key, val]) => val !== undefined && !WORKER_UPDATABLE_FIELDS.has(key))
          .map(([key]) => key);

        if (attemptedDisallowed.length > 0) {
          throw new ForbiddenError(
            `Field workers cannot modify restricted fields: ${attemptedDisallowed.join(', ')}.`,
            'RESTRICTED_JOB_FIELDS'
          );
        }
      }

      if (current.version !== input.expectedVersion) {
        throw new ConflictError(
          `Version mismatch: expected ${input.expectedVersion}, current server version is ${current.version}.`,
          [{ field: 'expectedVersion', expectedVersion: input.expectedVersion, currentVersion: current.version }],
          'VERSION_CONFLICT'
        );
      }

      const nextStatus = input.status ?? current.status;
      validateStatusTransition({
        currentStatus: current.status,
        nextStatus,
        actorRole: actor.role,
      });

      const nextValues = {
        title: input.title ?? current.title,
        description: input.description ?? current.description,
        equipmentId: input.equipmentId ?? current.equipmentId,
        equipmentName: input.equipmentName !== undefined ? input.equipmentName : current.equipmentName,
        location: input.location ?? current.location,
        priority: input.priority ?? current.priority,
        status: nextStatus,
        dueDate: input.dueDate !== undefined ? input.dueDate : current.dueDate,
      };

      const updated = await jobRepo.updateWithVersion(jobId, input.expectedVersion, nextValues, client);
      if (!updated) {
        throw new ConflictError('Concurrent update conflict detected.', [], 'VERSION_CONFLICT');
      }

      const assignees = await assignmentRepo.listActiveByJobId(jobId, client);
      updated.assignees = assignees;

      const fieldChanges = [];
      for (const fieldName of TRACKED_JOB_FIELDS) {
        const oldVal = serializeFieldValue(current[fieldName]);
        const newVal = serializeFieldValue(updated[fieldName]);
        if (oldVal !== newVal) {
          fieldChanges.push({
            entityType: 'job',
            entityId: jobId,
            fieldName,
            fromVersion: current.version,
            toVersion: updated.version,
            oldValue: oldVal,
            newValue: newVal,
            changedBy: actor.id,
            operationId,
          });
        }
      }

      await fieldHistoryRepo.recordFieldChanges(fieldChanges, client);

      await auditRepo.insert(
        {
          userId: actor.id,
          entityType: 'job',
          entityId: jobId,
          operationId,
          action: 'JOB_UPDATED',
          oldData: {
            title: current.title,
            description: current.description,
            equipmentId: current.equipmentId,
            equipmentName: current.equipmentName,
            location: current.location,
            priority: current.priority,
            status: current.status,
            dueDate: current.dueDate,
            version: current.version,
          },
          newData: {
            title: updated.title,
            description: updated.description,
            equipmentId: updated.equipmentId,
            equipmentName: updated.equipmentName,
            location: updated.location,
            priority: updated.priority,
            status: updated.status,
            dueDate: updated.dueDate,
            version: updated.version,
          },
        },
        client
      );

      await changeFeedRepo.appendEvent(
        {
          entityType: 'job',
          entityId: jobId,
          jobId,
          changeType: 'UPSERT',
          newVersion: updated.version,
          sourceOperationId: operationId,
        },
        client
      );

      return updated;
    },

    async updateJob(actor, jobId, input) {
      return withTransaction(pool, (client) => this.updateJobTx(client, actor, jobId, input));
    },

    async assignJob(actor, jobId, { expectedVersion, assigneeIds }, operationId = null) {
      if (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR') {
        throw new ForbiddenError('Only supervisors or administrators may assign workers.');
      }

      const uniqueAssigneeIds = [...new Set(assigneeIds)];

      return withTransaction(pool, async (client) => {
        const current = await jobRepo.findByIdForUpdate(jobId, client);
        if (!current) {
          throw new NotFoundError('Job not found.', 'JOB_NOT_FOUND');
        }

        if (current.version !== expectedVersion) {
          throw new ConflictError(
            `Version mismatch: expected ${expectedVersion}, current server version is ${current.version}.`,
            [{ field: 'expectedVersion', expectedVersion, currentVersion: current.version }],
            'VERSION_CONFLICT'
          );
        }

        if (uniqueAssigneeIds.length > 0) {
          const users = await userRepo.findActiveByIds(uniqueAssigneeIds, client);
          if (users.length !== uniqueAssigneeIds.length) {
            throw new ValidationError('One or more assigneeIds do not exist or are inactive.', [
              { field: 'assigneeIds', issue: 'Invalid or inactive user ID' },
            ]);
          }
          const nonWorkers = users.filter((u) => u.role !== 'FIELD_WORKER');
          if (nonWorkers.length > 0) {
            throw new ValidationError('Only active FIELD_WORKER accounts may be assigned to jobs.', [
              { field: 'assigneeIds', issue: 'Assignee must have role FIELD_WORKER' },
            ]);
          }
        }

        let nextStatus = current.status;
        if (current.status === 'CREATED' && uniqueAssigneeIds.length > 0) {
          nextStatus = 'ASSIGNED';
        } else if (current.status === 'ASSIGNED' && uniqueAssigneeIds.length === 0) {
          nextStatus = 'CREATED';
        } else if (
          (current.status === 'IN_PROGRESS' || current.status === 'COMPLETED') &&
          uniqueAssigneeIds.length === 0
        ) {
          throw new InvalidTransitionError(
            `Cannot remove all assignees while job is ${current.status}.`,
            [{ field: 'assigneeIds', issue: 'Active assignee required for IN_PROGRESS or COMPLETED job' }]
          );
        }

        const previousAssignees = await assignmentRepo.listActiveByJobId(jobId, client);
        const prevIds = previousAssignees.map((a) => a.userId);
        const nextAssignees = await assignmentRepo.replaceActiveAssignments(
          jobId,
          uniqueAssigneeIds,
          actor.id,
          client
        );

        const updated = await jobRepo.updateWithVersion(
          jobId,
          expectedVersion,
          {
            title: current.title,
            description: current.description,
            equipmentId: current.equipmentId,
            equipmentName: current.equipmentName,
            location: current.location,
            priority: current.priority,
            status: nextStatus,
            dueDate: current.dueDate,
          },
          client
        );

        if (!updated) {
          throw new ConflictError('Concurrent assignment conflict detected.', [], 'VERSION_CONFLICT');
        }

        updated.assignees = nextAssignees;

        const historyEntries = [
          {
            entityType: 'job',
            entityId: jobId,
            fieldName: 'assignees',
            fromVersion: current.version,
            toVersion: updated.version,
            oldValue: prevIds,
            newValue: uniqueAssigneeIds,
            changedBy: actor.id,
            operationId,
          },
        ];
        if (current.status !== updated.status) {
          historyEntries.push({
            entityType: 'job',
            entityId: jobId,
            fieldName: 'status',
            fromVersion: current.version,
            toVersion: updated.version,
            oldValue: current.status,
            newValue: updated.status,
            changedBy: actor.id,
            operationId,
          });
        }
        await fieldHistoryRepo.recordFieldChanges(historyEntries, client);

        await auditRepo.insert(
          {
            userId: actor.id,
            entityType: 'job',
            entityId: jobId,
            operationId,
            action: 'JOB_ASSIGNED',
            oldData: {
              status: current.status,
              version: current.version,
              assigneeIds: prevIds,
            },
            newData: {
              status: updated.status,
              version: updated.version,
              assigneeIds: nextAssignees.map((a) => a.userId),
            },
          },
          client
        );

        // Emit scoped access revocation events for workers who lost access
        const nextIdSet = new Set(uniqueAssigneeIds);
        for (const revokedUserId of prevIds) {
          if (!nextIdSet.has(revokedUserId)) {
            await changeFeedRepo.appendEvent(
              {
                entityType: 'job',
                entityId: jobId,
                jobId,
                changeType: 'ACCESS_REVOKED',
                newVersion: updated.version,
                targetUserId: revokedUserId,
                sourceOperationId: operationId,
              },
              client
            );
          }
        }

        await changeFeedRepo.appendEvent(
          {
            entityType: 'job',
            entityId: jobId,
            jobId,
            changeType: 'UPSERT',
            newVersion: updated.version,
            sourceOperationId: operationId,
          },
          client
        );

        return updated;
      });
    },

    async softDeleteJob(actor, jobId, expectedVersion, operationId = null) {
      if (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR') {
        throw new ForbiddenError('Only supervisors or administrators may delete jobs.');
      }

      return withTransaction(pool, async (client) => {
        const current = await jobRepo.findByIdForUpdate(jobId, client);
        if (!current) {
          throw new NotFoundError('Job not found.', 'JOB_NOT_FOUND');
        }

        if (current.version !== expectedVersion) {
          throw new ConflictError(
            `Version mismatch: expected ${expectedVersion}, current server version is ${current.version}.`,
            [{ field: 'expectedVersion', expectedVersion, currentVersion: current.version }],
            'VERSION_CONFLICT'
          );
        }

        const previousAssignees = await assignmentRepo.listActiveByJobId(jobId, client);
        const deleted = await jobRepo.softDeleteWithVersion(jobId, expectedVersion, actor.id, client);
        if (!deleted) {
          throw new ConflictError('Concurrent delete conflict detected.', [], 'VERSION_CONFLICT');
        }

        await assignmentRepo.deactivateAllForJob(jobId, client);

        await fieldHistoryRepo.recordFieldChanges(
          [
            {
              entityType: 'job',
              entityId: jobId,
              fieldName: 'deletedAt',
              fromVersion: current.version,
              toVersion: deleted.version,
              oldValue: null,
              newValue: serializeFieldValue(deleted.deletedAt),
              changedBy: actor.id,
              operationId,
            },
          ],
          client
        );

        await auditRepo.insert(
          {
            userId: actor.id,
            entityType: 'job',
            entityId: jobId,
            operationId,
            action: 'JOB_SOFT_DELETED',
            oldData: { status: current.status, version: current.version, deletedAt: null },
            newData: { status: deleted.status, version: deleted.version, deletedAt: deleted.deletedAt },
          },
          client
        );

        for (const assignee of previousAssignees) {
          await changeFeedRepo.appendEvent(
            {
              entityType: 'job',
              entityId: jobId,
              jobId,
              changeType: 'ACCESS_REVOKED',
              newVersion: deleted.version,
              targetUserId: assignee.userId,
              sourceOperationId: operationId,
            },
            client
          );
        }

        await changeFeedRepo.appendEvent(
          {
            entityType: 'job',
            entityId: jobId,
            jobId,
            changeType: 'TOMBSTONE',
            newVersion: deleted.version,
            sourceOperationId: operationId,
          },
          client
        );

        return deleted;
      });
    },
  };
}
