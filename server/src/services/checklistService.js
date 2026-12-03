import { withTransaction } from '../db/pool.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../utils/errors.js';

export function createChecklistService({
  pool,
  jobRepo,
  assignmentRepo,
  checklistRepo,
  auditRepo,
  fieldHistoryRepo,
  changeFeedRepo,
}) {
  async function assertCanMutateChecklist(client, actor, jobId) {
    const job = await jobRepo.findById(jobId, client);
    if (!job) {
      throw new NotFoundError('Job not found.', 'JOB_NOT_FOUND');
    }
    if (actor.role === 'FIELD_WORKER') {
      const assigned = await assignmentRepo.isUserAssigned(jobId, actor.id, client);
      if (!assigned) {
        throw new ForbiddenError('You are not assigned to this job.', 'NOT_ASSIGNED_TO_JOB');
      }
    }
    return job;
  }

  return {
    async listForJob(actor, jobId) {
      await assertCanMutateChecklist(pool, actor, jobId);
      return checklistRepo.listByJobId(jobId);
    },

    async addChecklistItemTx(client, actor, jobId, { id = null, description, sortOrder = 0 }, operationId = null) {
      if (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR') {
        throw new ForbiddenError('Only supervisors or administrators may add checklist items.');
      }
      const job = await jobRepo.findByIdForUpdate(jobId, client);
      if (!job) {
        throw new NotFoundError('Job not found.', 'JOB_NOT_FOUND');
      }

      const item = await checklistRepo.create({ id, jobId, description, sortOrder }, client);

      await fieldHistoryRepo.recordFieldChanges(
        [
          {
            entityType: 'checklist_item',
            entityId: item.id,
            fieldName: 'description',
            fromVersion: 0,
            toVersion: item.version,
            oldValue: null,
            newValue: item.description,
            changedBy: actor.id,
            operationId,
          },
        ],
        client
      );

      await auditRepo.insert(
        {
          userId: actor.id,
          entityType: 'checklist_item',
          entityId: item.id,
          operationId,
          action: 'CHECKLIST_ITEM_CREATED',
          oldData: null,
          newData: { jobId, description: item.description, version: item.version },
        },
        client
      );

      await changeFeedRepo.appendEvent(
        {
          entityType: 'checklist_item',
          entityId: item.id,
          jobId,
          changeType: 'UPSERT',
          newVersion: item.version,
          sourceOperationId: operationId,
        },
        client
      );

      return item;
    },

    async addChecklistItem(actor, jobId, input) {
      return withTransaction(pool, (client) => this.addChecklistItemTx(client, actor, jobId, input));
    },

    async updateChecklistItemTx(client, actor, itemId, input, operationId = null) {
      const current = await checklistRepo.findByIdForUpdate(itemId, client);
      if (!current) {
        throw new NotFoundError('Checklist item not found.', 'CHECKLIST_ITEM_NOT_FOUND');
      }

      await assertCanMutateChecklist(client, actor, current.jobId);

      if (actor.role === 'FIELD_WORKER') {
        if (input.description !== undefined || input.sortOrder !== undefined) {
          throw new ForbiddenError(
            'Field workers may only toggle completion on checklist items.',
            'RESTRICTED_CHECKLIST_FIELDS'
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

      const nextIsCompleted = input.isCompleted ?? current.isCompleted;
      const completionChanged = nextIsCompleted !== current.isCompleted;
      const nextCompletedBy = completionChanged
        ? nextIsCompleted
          ? actor.id
          : null
        : current.completedBy;
      const nextCompletedAt = completionChanged
        ? nextIsCompleted
          ? new Date().toISOString()
          : null
        : current.completedAt;

      const updated = await checklistRepo.updateWithVersion(
        itemId,
        input.expectedVersion,
        {
          description: input.description ?? current.description,
          sortOrder: input.sortOrder ?? current.sortOrder,
          isCompleted: nextIsCompleted,
          completedBy: nextCompletedBy,
          completedAt: nextCompletedAt,
        },
        client
      );

      if (!updated) {
        throw new ConflictError('Concurrent checklist update conflict.', [], 'VERSION_CONFLICT');
      }

      const fieldChanges = [];
      for (const field of ['description', 'sortOrder', 'isCompleted']) {
        if (current[field] !== updated[field]) {
          fieldChanges.push({
            entityType: 'checklist_item',
            entityId: itemId,
            fieldName: field,
            fromVersion: current.version,
            toVersion: updated.version,
            oldValue: current[field],
            newValue: updated[field],
            changedBy: actor.id,
            operationId,
          });
        }
      }

      await fieldHistoryRepo.recordFieldChanges(fieldChanges, client);

      await auditRepo.insert(
        {
          userId: actor.id,
          entityType: 'checklist_item',
          entityId: itemId,
          operationId,
          action: 'CHECKLIST_ITEM_UPDATED',
          oldData: {
            description: current.description,
            sortOrder: current.sortOrder,
            isCompleted: current.isCompleted,
            version: current.version,
          },
          newData: {
            description: updated.description,
            sortOrder: updated.sortOrder,
            isCompleted: updated.isCompleted,
            version: updated.version,
          },
        },
        client
      );

      await changeFeedRepo.appendEvent(
        {
          entityType: 'checklist_item',
          entityId: itemId,
          jobId: current.jobId,
          changeType: 'UPSERT',
          newVersion: updated.version,
          sourceOperationId: operationId,
        },
        client
      );

      return updated;
    },

    async updateChecklistItem(actor, itemId, input) {
      return withTransaction(pool, (client) => this.updateChecklistItemTx(client, actor, itemId, input));
    },

    async softDeleteChecklistItemTx(client, actor, itemId, expectedVersion, operationId = null) {
      if (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR') {
        throw new ForbiddenError('Only supervisors or administrators may delete checklist items.');
      }

      const current = await checklistRepo.findByIdForUpdate(itemId, client);
      if (!current) {
        throw new NotFoundError('Checklist item not found.', 'CHECKLIST_ITEM_NOT_FOUND');
      }

      if (current.version !== expectedVersion) {
        throw new ConflictError(
          `Version mismatch: expected ${expectedVersion}, current server version is ${current.version}.`,
          [{ field: 'expectedVersion', expectedVersion, currentVersion: current.version }],
          'VERSION_CONFLICT'
        );
      }

      const deleted = await checklistRepo.softDeleteWithVersion(itemId, expectedVersion, client);
      if (!deleted) {
        throw new ConflictError('Concurrent checklist delete conflict.', [], 'VERSION_CONFLICT');
      }

      await fieldHistoryRepo.recordFieldChanges(
        [
          {
            entityType: 'checklist_item',
            entityId: itemId,
            fieldName: 'deletedAt',
            fromVersion: current.version,
            toVersion: deleted.version,
            oldValue: null,
            newValue: deleted.deletedAt,
            changedBy: actor.id,
            operationId,
          },
        ],
        client
      );

      await auditRepo.insert(
        {
          userId: actor.id,
          entityType: 'checklist_item',
          entityId: itemId,
          operationId,
          action: 'CHECKLIST_ITEM_SOFT_DELETED',
          oldData: { version: current.version, deletedAt: null },
          newData: { version: deleted.version, deletedAt: deleted.deletedAt },
        },
        client
      );

      await changeFeedRepo.appendEvent(
        {
          entityType: 'checklist_item',
          entityId: itemId,
          jobId: current.jobId,
          changeType: 'TOMBSTONE',
          newVersion: deleted.version,
          sourceOperationId: operationId,
        },
        client
      );

      return deleted;
    },
  };
}
