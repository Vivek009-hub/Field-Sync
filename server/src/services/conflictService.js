import { withTransaction } from '../db/pool.js';
import { hashCanonicalPayload } from '../utils/canonicalHash.js';
import {
  ConflictError,
  ForbiddenError,
  InvalidTransitionError,
  NotFoundError,
  ValidationError,
} from '../utils/errors.js';

export function createConflictService({
  pool,
  conflictRepo,
  operationRepo,
  jobRepo,
  checklistRepo,
  auditRepo,
  changeFeedRepo,
  jobService,
  checklistService,
}) {
  function assertSupervisorOrAdmin(actor) {
    if (!actor || (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR')) {
      throw new ForbiddenError(
        'Only supervisors or administrators may view or resolve conflicts.',
        'SUPERVISOR_REQUIRED'
      );
    }
  }

  return {
    async listConflicts(actor, { status = 'OPEN', jobId = null }) {
      assertSupervisorOrAdmin(actor);
      return conflictRepo.listByStatus({ status, jobId });
    },

    async getConflictById(actor, conflictId) {
      assertSupervisorOrAdmin(actor);
      const conflict = await conflictRepo.findById(conflictId);
      if (!conflict) {
        throw new NotFoundError('Conflict record not found.', 'CONFLICT_NOT_FOUND');
      }
      return conflict;
    },

    async resolveConflict(
      actor,
      conflictId,
      { expectedServerVersion, resolutionOperationId, resolutionAction, resolvedValues = null }
    ) {
      assertSupervisorOrAdmin(actor);

      const resolutionPayload = {
        conflictId,
        expectedServerVersion,
        resolutionAction,
        resolvedValues,
      };
      const incomingHash = hashCanonicalPayload(resolutionPayload);

      return withTransaction(pool, async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [
          resolutionOperationId,
        ]);

        const existingOp = await operationRepo.findByOperationId(resolutionOperationId, client);
        if (existingOp) {
          if (existingOp.userId !== actor.id) {
            throw new ForbiddenError(
              'Resolution operation ID belongs to a different user.',
              'OPERATION_ID_ACTOR_MISMATCH'
            );
          }
          if (existingOp.payloadHash !== incomingHash) {
            throw new ConflictError(
              'Resolution operation ID reuse with changed payload is forbidden.',
              [],
              'OPERATION_ID_PAYLOAD_MISMATCH'
            );
          }
          const existingConflict = await conflictRepo.findByResolutionOperationId(
            resolutionOperationId,
            client
          );
          return {
            ...existingOp.outcomePayload,
            conflict: existingConflict || existingOp.outcomePayload.conflict,
            duplicate: true,
          };
        }

        const conflict = await conflictRepo.findByIdForUpdate(conflictId, client);
        if (!conflict) {
          throw new NotFoundError('Conflict record not found.', 'CONFLICT_NOT_FOUND');
        }

        if (conflict.status === 'RESOLVED') {
          throw new ConflictError(
            'Conflict has already been resolved.',
            [{ field: 'status', currentStatus: conflict.status }],
            'CONFLICT_ALREADY_RESOLVED'
          );
        }

        let currentEntity = null;
        if (conflict.entityType === 'job') {
          currentEntity = await jobRepo.findByIdIncludingDeletedForUpdate(conflict.entityId, client);
        } else if (conflict.entityType === 'checklist_item') {
          currentEntity = await checklistRepo.findByIdIncludingDeletedForUpdate(
            conflict.entityId,
            client
          );
        } else {
          throw new ValidationError(`Unsupported conflict entityType: ${conflict.entityType}`);
        }

        if (!currentEntity) {
          throw new NotFoundError('Target entity no longer exists.', 'ENTITY_NOT_FOUND');
        }

        if (currentEntity.version !== expectedServerVersion) {
          throw new ConflictError(
            `Stale conflict resolution: expected entity version ${expectedServerVersion}, current server version is ${currentEntity.version}.`,
            [
              {
                field: 'expectedServerVersion',
                expectedServerVersion,
                currentServerVersion: currentEntity.version,
              },
            ],
            'STALE_RESOLUTION_VERSION'
          );
        }

        if (conflict.conflictType === 'DELETE_CONFLICT' && resolutionAction !== 'ACCEPT_SERVER') {
          throw new InvalidTransitionError(
            'Deleted entities cannot be silently resurrected via conflict resolution; accept the server tombstone or create a new job.',
            [{ field: 'resolutionAction', issue: 'Only ACCEPT_SERVER is permitted for DELETE_CONFLICT' }]
          );
        }

        // Claim resolution operationId in operations before domain/audit writes (satisfies FK & idempotency)
        const resolvedJobId =
          conflict.entityType === 'job' ? conflict.entityId : conflict.jobId || currentEntity.jobId;

        await operationRepo.recordOutcome(
          {
            operationId: resolutionOperationId,
            userId: actor.id,
            deviceId: 'supervisor-console',
            schemaVersion: 1,
            entityType: conflict.entityType,
            entityId: conflict.entityId,
            jobId: resolvedJobId,
            operationType: 'RESOLVE_CONFLICT',
            payload: resolutionPayload,
            baseVersion: expectedServerVersion,
            resultVersion: null,
            predecessorOperationId: null,
            status: 'APPLIED',
            outcomePayload: {},
          },
          client
        );

        let updatedEntity = currentEntity;
        let finalResolutionData = resolvedValues ?? conflict.serverData;

        if (resolutionAction === 'ACCEPT_SERVER') {
          await changeFeedRepo.appendEvent(
            {
              entityType: conflict.entityType,
              entityId: conflict.entityId,
              jobId: resolvedJobId,
              changeType: currentEntity.deletedAt ? 'TOMBSTONE' : 'UPSERT',
              newVersion: currentEntity.version,
              sourceOperationId: resolutionOperationId,
            },
            client
          );
          finalResolutionData = conflict.serverData;
        } else {
          const patchSource =
            resolutionAction === 'ACCEPT_INCOMING' ? conflict.incomingData : resolvedValues || {};

          if (conflict.entityType === 'job') {
            if (patchSource.assigneeIds !== undefined && Object.keys(patchSource).length === 1) {
              updatedEntity = await jobService.assignJobTx(
                client,
                actor,
                conflict.entityId,
                {
                  expectedVersion: currentEntity.version,
                  assigneeIds: patchSource.assigneeIds,
                },
                resolutionOperationId
              );
            } else {
              const jobPatch = { expectedVersion: currentEntity.version };
              for (const field of [
                'title',
                'description',
                'equipmentId',
                'equipmentName',
                'location',
                'priority',
                'status',
                'dueDate',
              ]) {
                if (patchSource[field] !== undefined) {
                  jobPatch[field] = patchSource[field];
                }
              }
              updatedEntity = await jobService.updateJobTx(
                client,
                actor,
                conflict.entityId,
                jobPatch,
                resolutionOperationId
              );
            }
          } else if (conflict.entityType === 'checklist_item') {
            updatedEntity = await checklistService.updateChecklistItemTx(
              client,
              actor,
              conflict.entityId,
              {
                expectedVersion: currentEntity.version,
                isCompleted: patchSource.isCompleted,
                description: patchSource.description,
                sortOrder: patchSource.sortOrder,
              },
              resolutionOperationId
            );
          }
          finalResolutionData = patchSource;
        }

        const resolvedConflict = await conflictRepo.resolveConflict(
          conflictId,
          {
            resolvedBy: actor.id,
            resolutionAction,
            resolutionData: finalResolutionData,
            resolutionOperationId,
          },
          client
        );

        await auditRepo.insert(
          {
            userId: actor.id,
            entityType: conflict.entityType,
            entityId: conflict.entityId,
            operationId: resolutionOperationId,
            action: 'CONFLICT_RESOLVED',
            oldData: {
              conflictId: conflict.id,
              originalOperationId: conflict.operationId,
              serverVersion: currentEntity.version,
              serverData: conflict.serverData,
            },
            newData: {
              conflictId: conflict.id,
              resolutionAction,
              resolutionData: finalResolutionData,
              newVersion: updatedEntity.version,
            },
          },
          client
        );

        const resultPayload = {
          conflict: resolvedConflict,
          entity: updatedEntity,
          duplicate: false,
        };

        await client.query(
          `UPDATE operations
           SET result_version = $2, outcome_payload = $3::jsonb
           WHERE operation_id = $1`,
          [resolutionOperationId, updatedEntity.version, JSON.stringify(resultPayload)]
        );

        return resultPayload;
      });
    },
  };
}
