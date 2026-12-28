import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { hashCanonicalPayload } from '../utils/canonicalHash.js';
import { AppError } from '../utils/errors.js';
import { validateStatusTransition } from './jobService.js';

export const MAX_SYNC_BATCH_SIZE = 25;
export const MAX_PULL_LIMIT = 100;

const syncEnvelopeSchema = z
  .object({
    operationId: z.string().uuid('operationId must be a valid UUID'),
    schemaVersion: z.literal(1),
    entityType: z.enum(['job', 'checklist_item', 'note']),
    entityId: z.string().uuid('entityId must be a valid UUID'),
    jobId: z.string().uuid('jobId must be a valid UUID').optional(),
    operationType: z.enum([
      'UPDATE_STATUS',
      'UPDATE_PRIORITY',
      'ASSIGN_WORKER',
      'UPDATE_CHECKLIST_ITEM',
      'ADD_NOTE',
    ]),
    payload: z.record(z.string(), z.any()),
    baseVersion: z.number().int().min(0),
    predecessorOperationId: z.string().uuid().nullable().optional().default(null),
    deviceId: z.string().trim().min(1).max(128),
    localSeq: z.number().int().min(1).optional(),
    createdAt: z.string().optional(),
    userId: z.string().uuid().optional(),
  })
  .passthrough();

function buildAppliedOutcome({ operationId, entityType, entityId, resultVersion, processedAt, duplicate }) {
  return {
    operationId,
    outcome: 'APPLIED',
    duplicate,
    entityType,
    entityId,
    resultVersion,
    processedAt,
  };
}

function buildConflictOutcome({
  operationId,
  entityType,
  entityId,
  conflictId,
  conflictType,
  serverVersion,
  serverData,
  reason,
  duplicate,
}) {
  return {
    operationId,
    outcome: 'CONFLICT',
    duplicate,
    entityType,
    entityId,
    conflictId,
    conflictType,
    serverVersion,
    serverData,
    reason,
  };
}

function buildRejectedOutcome({ operationId, entityType, entityId, code, message, duplicate }) {
  return {
    operationId,
    outcome: 'REJECTED_PERMANENT',
    duplicate,
    entityType,
    entityId,
    code,
    message,
  };
}

export function createSyncService({
  pool,
  jobRepo,
  checklistRepo,
  assignmentRepo,
  operationRepo,
  conflictRepo,
  auditRepo,
  fieldHistoryRepo,
  changeFeedRepo,
  jobService,
  checklistService,
  noteService,
}) {
  /**
   * Atomically claims the unique operationId inside the current DB transaction before
   * running domain mutations so audit_logs / field_history / change_feed FK references
   * are satisfied and competing claims are serialized without check-then-insert races.
   * On any transient error, PostgreSQL ROLLBACK removes the uncommitted claim cleanly.
   */
  async function claimOperationTx(client, { actor, op, jobId }) {
    return operationRepo.recordOutcome(
      {
        operationId: op.operationId,
        userId: actor.id,
        deviceId: op.deviceId,
        schemaVersion: op.schemaVersion,
        entityType: op.entityType,
        entityId: op.entityId,
        jobId,
        operationType: op.operationType,
        payload: op.payload,
        baseVersion: op.baseVersion,
        resultVersion: null,
        predecessorOperationId: op.predecessorOperationId ?? null,
        status: 'APPLIED',
        outcomePayload: {},
        clientCreatedAt: op.createdAt ?? null,
      },
      client
    );
  }

  async function finalizeClaimedOperationTx(client, { opId, status, resultVersion, outcomePayload, jobId = undefined }) {
    const storedOutcome = { ...outcomePayload, duplicate: false };
    if (jobId !== undefined) {
      await client.query(
        `UPDATE operations
         SET status = $2, result_version = $3, outcome_payload = $4::jsonb, job_id = $5
         WHERE operation_id = $1`,
        [opId, status, resultVersion, JSON.stringify(storedOutcome), jobId]
      );
    } else {
      await client.query(
        `UPDATE operations
         SET status = $2, result_version = $3, outcome_payload = $4::jsonb
         WHERE operation_id = $1`,
        [opId, status, resultVersion, JSON.stringify(storedOutcome)]
      );
    }
    return storedOutcome;
  }

  async function finalizeRejectedTx(client, { actor, op, jobId, outcome, auditNewData }) {
    await finalizeClaimedOperationTx(client, {
      opId: op.operationId,
      status: 'REJECTED_PERMANENT',
      resultVersion: null,
      outcomePayload: outcome,
      jobId,
    });
    await auditRepo.insert(
      {
        userId: actor.id,
        entityType: op.entityType,
        entityId: op.entityId,
        operationId: op.operationId,
        action: 'OP_REJECTED',
        oldData: null,
        newData: auditNewData,
      },
      client
    );
    return outcome;
  }

  async function processSingleOperation(actor, rawOp) {
    const parsed = syncEnvelopeSchema.safeParse(rawOp);
    if (!parsed.success) {
      const opId = typeof rawOp?.operationId === 'string' ? rawOp.operationId : 'unknown';
      return buildRejectedOutcome({
        operationId: opId,
        entityType: rawOp?.entityType || 'unknown',
        entityId: rawOp?.entityId || 'unknown',
        code: 'INVALID_OPERATION_ENVELOPE',
        message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        duplicate: false,
      });
    }

    const op = parsed.data;
    const incomingHash = hashCanonicalPayload(op.payload);
    const resolvedJobId = op.entityType === 'job' ? op.entityId : op.jobId || op.payload?.jobId || null;

    return withTransaction(pool, async (client) => {
      // Serialize concurrent claims on the exact same operationId without check-then-insert races
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [op.operationId]);

      const claim = await claimOperationTx(client, { actor, op, jobId: null });
      if (!claim.inserted) {
        const existing = claim.operation;
        if (existing.userId !== actor.id) {
          return buildRejectedOutcome({
            operationId: op.operationId,
            entityType: op.entityType,
            entityId: op.entityId,
            code: 'OPERATION_ID_ACTOR_MISMATCH',
            message: 'Operation ID is already owned by a different user account.',
            duplicate: false,
          });
        }
        if (
          existing.payloadHash !== incomingHash ||
          existing.operationType !== op.operationType ||
          existing.entityType !== op.entityType ||
          existing.entityId !== op.entityId
        ) {
          return buildRejectedOutcome({
            operationId: op.operationId,
            entityType: op.entityType,
            entityId: op.entityId,
            code: 'OPERATION_ID_PAYLOAD_MISMATCH',
            message: 'Operation ID reuse with modified payload or target entity is forbidden.',
            duplicate: false,
          });
        }
        return {
          ...existing.outcomePayload,
          duplicate: true,
        };
      }

      // Verify predecessor dependency if declared
      if (op.predecessorOperationId) {
        const pred = await operationRepo.findByOperationId(op.predecessorOperationId, client);
        if (!pred || pred.userId !== actor.id || pred.status !== 'APPLIED') {
          const outcome = buildRejectedOutcome({
            operationId: op.operationId,
            entityType: op.entityType,
            entityId: op.entityId,
            code: 'PREDECESSOR_NOT_APPLIED',
            message: 'Predecessor operation has not been applied on the server.',
            duplicate: false,
          });
          return finalizeRejectedTx(client, {
            actor,
            op,
            jobId: null,
            outcome,
            auditNewData: { code: outcome.code, predecessorOperationId: op.predecessorOperationId },
          });
        }
      }

      if (!resolvedJobId) {
        const outcome = buildRejectedOutcome({
          operationId: op.operationId,
          entityType: op.entityType,
          entityId: op.entityId,
          code: 'MISSING_JOB_ID',
          message: 'Operation requires a valid jobId.',
          duplicate: false,
        });
        return finalizeRejectedTx(client, {
          actor,
          op,
          jobId: null,
          outcome,
          auditNewData: { code: outcome.code },
        });
      }

      const jobRow = await jobRepo.findByIdIncludingDeletedForUpdate(resolvedJobId, client);
      if (!jobRow) {
        const outcome = buildRejectedOutcome({
          operationId: op.operationId,
          entityType: op.entityType,
          entityId: op.entityId,
          code: 'JOB_NOT_FOUND',
          message: 'Target job does not exist.',
          duplicate: false,
        });
        return finalizeRejectedTx(client, {
          actor,
          op,
          jobId: null,
          outcome,
          auditNewData: { code: outcome.code, targetJobId: resolvedJobId },
        });
      }

      // Check worker assignment before revealing state or recording conflicts
      if (actor.role === 'FIELD_WORKER') {
        const assigned = await assignmentRepo.isUserAssigned(resolvedJobId, actor.id, client);
        if (!assigned && !jobRow.deletedAt) {
          const outcome = buildRejectedOutcome({
            operationId: op.operationId,
            entityType: op.entityType,
            entityId: op.entityId,
            code: 'NOT_ASSIGNED_TO_JOB',
            message: 'You are not currently assigned to this job.',
            duplicate: false,
          });
          return finalizeRejectedTx(client, {
            actor,
            op,
            jobId: resolvedJobId,
            outcome,
            auditNewData: { code: outcome.code },
          });
        }
      }

      // Delete vs offline edit -> tombstone conflict (never silently resurrect)
      if (jobRow.deletedAt) {
        const reason = 'Target job was deleted on the server while device was offline.';
        const serverData = { deletedAt: jobRow.deletedAt, status: jobRow.status, version: jobRow.version };

        const conflict = await conflictRepo.createConflict(
          {
            entityType: op.entityType,
            entityId: op.entityId,
            jobId: resolvedJobId,
            operationId: op.operationId,
            serverVersion: jobRow.version,
            incomingVersion: op.baseVersion,
            conflictType: 'DELETE_CONFLICT',
            fieldName: 'deletedAt',
            reason,
            baseData: null,
            serverData,
            incomingData: op.payload,
          },
          client
        );

        const outcome = buildConflictOutcome({
          operationId: op.operationId,
          entityType: op.entityType,
          entityId: op.entityId,
          conflictId: conflict.id,
          conflictType: 'DELETE_CONFLICT',
          serverVersion: jobRow.version,
          serverData,
          reason,
          duplicate: false,
        });

        await finalizeClaimedOperationTx(client, {
          opId: op.operationId,
          status: 'CONFLICT',
          resultVersion: null,
          outcomePayload: outcome,
          jobId: resolvedJobId,
        });
        await auditRepo.insert(
          {
            userId: actor.id,
            entityType: op.entityType,
            entityId: op.entityId,
            operationId: op.operationId,
            action: 'OP_CONFLICTED',
            oldData: null,
            newData: { conflictType: 'DELETE_CONFLICT', serverVersion: jobRow.version },
          },
          client
        );
        return outcome;
      }

      // Phase 6 field-history merge & conflict detection for job mutations
      if (op.entityType === 'job') {
        let effectiveExpectedVersion = op.baseVersion;
        let autoMerged = false;

        if (jobRow.version !== op.baseVersion) {
          const targetField =
            op.operationType === 'UPDATE_STATUS'
              ? 'status'
              : op.operationType === 'UPDATE_PRIORITY'
                ? 'priority'
                : op.operationType === 'ASSIGN_WORKER'
                  ? 'assignees'
                  : null;

          const serverSnapshot = {
            title: jobRow.title,
            priority: jobRow.priority,
            status: jobRow.status,
            version: jobRow.version,
          };

          const historyEval =
            op.baseVersion >= 1 && op.baseVersion < jobRow.version && fieldHistoryRepo
              ? await fieldHistoryRepo.reconstructBaseData(
                  'job',
                  op.entityId,
                  op.baseVersion,
                  jobRow.version,
                  serverSnapshot,
                  client
                )
              : { historyAvailable: false, changedFields: [], baseData: null };

          const canAttemptDisjointMerge =
            historyEval.historyAvailable &&
            targetField !== null &&
            !historyEval.changedFields.includes(targetField);

          let transitionValidAgainstLatest = true;
          let transitionReason = null;
          if (canAttemptDisjointMerge && op.operationType === 'UPDATE_STATUS') {
            try {
              validateStatusTransition({
                currentStatus: jobRow.status,
                nextStatus: op.payload.status,
                actorRole: actor.role,
              });
            } catch (err) {
              transitionValidAgainstLatest = false;
              transitionReason = err.message;
            }
          }

          if (canAttemptDisjointMerge && transitionValidAgainstLatest) {
            effectiveExpectedVersion = jobRow.version;
            autoMerged = true;
          } else {
            const conflictType =
              op.operationType === 'UPDATE_STATUS'
                ? 'STATE_TRANSITION_CONFLICT'
                : op.operationType === 'ASSIGN_WORKER'
                  ? 'ASSIGNMENT_CONFLICT'
                  : historyEval.historyAvailable
                    ? 'SAME_FIELD_CONFLICT'
                    : 'STALE_BASE_VERSION';

            const reason = !historyEval.historyAvailable
              ? `Field history unavailable between baseVersion (${op.baseVersion}) and server version (${jobRow.version}); conservative conflict created.`
              : !transitionValidAgainstLatest
                ? transitionReason
                : `Competing edit on field '${targetField}' between baseVersion (${op.baseVersion}) and server version (${jobRow.version}).`;

            const conflict = await conflictRepo.createConflict(
              {
                entityType: op.entityType,
                entityId: op.entityId,
                jobId: resolvedJobId,
                operationId: op.operationId,
                serverVersion: jobRow.version,
                incomingVersion: op.baseVersion,
                conflictType,
                fieldName: targetField,
                reason,
                baseData: historyEval.baseData,
                serverData: serverSnapshot,
                incomingData: op.payload,
              },
              client
            );

            const outcome = buildConflictOutcome({
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              conflictId: conflict.id,
              conflictType,
              serverVersion: jobRow.version,
              serverData: serverSnapshot,
              reason,
              duplicate: false,
            });

            await finalizeClaimedOperationTx(client, {
              opId: op.operationId,
              status: 'CONFLICT',
              resultVersion: null,
              outcomePayload: outcome,
              jobId: resolvedJobId,
            });
            await auditRepo.insert(
              {
                userId: actor.id,
                entityType: op.entityType,
                entityId: op.entityId,
                operationId: op.operationId,
                action: 'OP_CONFLICTED',
                oldData: historyEval.baseData,
                newData: { conflictType, serverVersion: jobRow.version, baseVersion: op.baseVersion },
              },
              client
            );
            return outcome;
          }
        }

        try {
          let updatedJob;
          if (op.operationType === 'UPDATE_STATUS') {
            updatedJob = await jobService.updateJobTx(
              client,
              actor,
              op.entityId,
              { expectedVersion: effectiveExpectedVersion, status: op.payload.status },
              op.operationId
            );
          } else if (op.operationType === 'UPDATE_PRIORITY') {
            updatedJob = await jobService.updateJobTx(
              client,
              actor,
              op.entityId,
              { expectedVersion: effectiveExpectedVersion, priority: op.payload.priority },
              op.operationId
            );
          } else if (op.operationType === 'ASSIGN_WORKER') {
            updatedJob = await jobService.assignJobTx(
              client,
              actor,
              op.entityId,
              { expectedVersion: effectiveExpectedVersion, assigneeIds: op.payload.assigneeIds || [] },
              op.operationId
            );
          } else {
            throw new AppError({
              statusCode: 400,
              code: 'UNSUPPORTED_JOB_OPERATION',
              message: `Unsupported job operationType: ${op.operationType}`,
            });
          }

          if (autoMerged) {
            await auditRepo.insert(
              {
                userId: actor.id,
                entityType: op.entityType,
                entityId: op.entityId,
                operationId: op.operationId,
                action: 'OP_AUTO_MERGED',
                oldData: { baseVersion: op.baseVersion },
                newData: { mergedOntoVersion: effectiveExpectedVersion, resultVersion: updatedJob.version },
              },
              client
            );
          }

          const outcome = {
            ...buildAppliedOutcome({
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              resultVersion: updatedJob.version,
              processedAt: new Date().toISOString(),
              duplicate: false,
            }),
            autoMerged,
          };

          await finalizeClaimedOperationTx(client, {
            opId: op.operationId,
            status: 'APPLIED',
            resultVersion: updatedJob.version,
            outcomePayload: outcome,
            jobId: resolvedJobId,
          });
          return outcome;
        } catch (err) {
          if (err instanceof AppError) {
            const rejectedOutcome = buildRejectedOutcome({
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              code: err.code,
              message: err.message,
              duplicate: false,
            });
            return finalizeRejectedTx(client, {
              actor,
              op,
              jobId: resolvedJobId,
              outcome: rejectedOutcome,
              auditNewData: { code: err.code, message: err.message },
            });
          }
          throw err;
        }
      }

      if (op.entityType === 'checklist_item') {
        const itemRow = await checklistRepo.findByIdIncludingDeletedForUpdate(op.entityId, client);
        if (!itemRow || itemRow.jobId !== resolvedJobId) {
          const outcome = buildRejectedOutcome({
            operationId: op.operationId,
            entityType: op.entityType,
            entityId: op.entityId,
            code: 'CHECKLIST_ITEM_NOT_FOUND',
            message: 'Checklist item does not exist on this job.',
            duplicate: false,
          });
          return finalizeRejectedTx(client, {
            actor,
            op,
            jobId: resolvedJobId,
            outcome,
            auditNewData: { code: outcome.code },
          });
        }

        let effectiveItemVersion = op.baseVersion;
        let autoMergedItem = false;

        if (itemRow.deletedAt || itemRow.version !== op.baseVersion) {
          const serverData = {
            isCompleted: itemRow.isCompleted,
            description: itemRow.description,
            sortOrder: itemRow.sortOrder,
            deletedAt: itemRow.deletedAt,
            version: itemRow.version,
          };

          const itemHistoryEval =
            !itemRow.deletedAt && op.baseVersion >= 1 && op.baseVersion < itemRow.version && fieldHistoryRepo
              ? await fieldHistoryRepo.reconstructBaseData(
                  'checklist_item',
                  op.entityId,
                  op.baseVersion,
                  itemRow.version,
                  serverData,
                  client
                )
              : { historyAvailable: false, changedFields: [], baseData: null };

          const canAutoMergeItem =
            !itemRow.deletedAt &&
            itemHistoryEval.historyAvailable &&
            !itemHistoryEval.changedFields.includes('isCompleted');

          if (canAutoMergeItem) {
            effectiveItemVersion = itemRow.version;
            autoMergedItem = true;
          } else {
            const conflictType = itemRow.deletedAt ? 'DELETE_CONFLICT' : 'SAME_FIELD_CONFLICT';
            const reason = itemRow.deletedAt
              ? 'Checklist item was deleted on the server.'
              : itemHistoryEval.historyAvailable
                ? `Competing edit on checklist item completion between baseVersion (${op.baseVersion}) and server version (${itemRow.version}).`
                : `Checklist item history unavailable between baseVersion (${op.baseVersion}) and server version (${itemRow.version}).`;

            const conflict = await conflictRepo.createConflict(
              {
                entityType: op.entityType,
                entityId: op.entityId,
                jobId: resolvedJobId,
                operationId: op.operationId,
                serverVersion: itemRow.version,
                incomingVersion: op.baseVersion,
                conflictType,
                fieldName: itemRow.deletedAt ? 'deletedAt' : 'isCompleted',
                reason,
                baseData: itemHistoryEval.baseData,
                serverData,
                incomingData: op.payload,
              },
              client
            );

            const outcome = buildConflictOutcome({
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              conflictId: conflict.id,
              conflictType,
              serverVersion: itemRow.version,
              serverData,
              reason,
              duplicate: false,
            });

            await finalizeClaimedOperationTx(client, {
              opId: op.operationId,
              status: 'CONFLICT',
              resultVersion: null,
              outcomePayload: outcome,
              jobId: resolvedJobId,
            });
            await auditRepo.insert(
              {
                userId: actor.id,
                entityType: op.entityType,
                entityId: op.entityId,
                operationId: op.operationId,
                action: 'OP_CONFLICTED',
                oldData: itemHistoryEval.baseData,
                newData: { conflictType, serverVersion: itemRow.version },
              },
              client
            );
            return outcome;
          }
        }

        try {
          const updatedItem = await checklistService.updateChecklistItemTx(
            client,
            actor,
            op.entityId,
            { expectedVersion: effectiveItemVersion, isCompleted: Boolean(op.payload.isCompleted) },
            op.operationId
          );

          if (autoMergedItem) {
            await auditRepo.insert(
              {
                userId: actor.id,
                entityType: op.entityType,
                entityId: op.entityId,
                operationId: op.operationId,
                action: 'OP_AUTO_MERGED',
                oldData: { baseVersion: op.baseVersion },
                newData: { mergedOntoVersion: effectiveItemVersion, resultVersion: updatedItem.version },
              },
              client
            );
          }

          const outcome = {
            ...buildAppliedOutcome({
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              resultVersion: updatedItem.version,
              processedAt: new Date().toISOString(),
              duplicate: false,
            }),
            autoMerged: autoMergedItem,
          };

          await finalizeClaimedOperationTx(client, {
            opId: op.operationId,
            status: 'APPLIED',
            resultVersion: updatedItem.version,
            outcomePayload: outcome,
            jobId: resolvedJobId,
          });
          return outcome;
        } catch (err) {
          if (err instanceof AppError) {
            const rejectedOutcome = buildRejectedOutcome({
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              code: err.code,
              message: err.message,
              duplicate: false,
            });
            return finalizeRejectedTx(client, {
              actor,
              op,
              jobId: resolvedJobId,
              outcome: rejectedOutcome,
              auditNewData: { code: err.code, message: err.message },
            });
          }
          throw err;
        }
      }

      if (op.entityType === 'note') {
        try {
          const note = await noteService.addNoteTx(
            client,
            actor,
            resolvedJobId,
            {
              id: op.entityId,
              body: op.payload.body,
              clientNoteId: op.payload.clientNoteId || op.entityId,
            },
            op.operationId
          );

          const outcome = buildAppliedOutcome({
            operationId: op.operationId,
            entityType: op.entityType,
            entityId: op.entityId,
            resultVersion: note.version,
            processedAt: new Date().toISOString(),
            duplicate: false,
          });

          await finalizeClaimedOperationTx(client, {
            opId: op.operationId,
            status: 'APPLIED',
            resultVersion: note.version,
            outcomePayload: outcome,
            jobId: resolvedJobId,
          });
          return outcome;
        } catch (err) {
          if (err instanceof AppError) {
            const rejectedOutcome = buildRejectedOutcome({
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              code: err.code,
              message: err.message,
              duplicate: false,
            });
            return finalizeRejectedTx(client, {
              actor,
              op,
              jobId: resolvedJobId,
              outcome: rejectedOutcome,
              auditNewData: { code: err.code, message: err.message },
            });
          }
          throw err;
        }
      }

      const fallbackOutcome = buildRejectedOutcome({
        operationId: op.operationId,
        entityType: op.entityType,
        entityId: op.entityId,
        code: 'UNSUPPORTED_ENTITY_TYPE',
        message: `Unsupported entityType: ${op.entityType}`,
        duplicate: false,
      });
      return finalizeRejectedTx(client, {
        actor,
        op,
        jobId: resolvedJobId,
        outcome: fallbackOutcome,
        auditNewData: { code: fallbackOutcome.code },
      });
    });
  }

  return {
    async pushBatch(actor, operations) {
      const results = [];
      for (const rawOp of operations) {
        const result = await processSingleOperation(actor, rawOp);
        results.push(result);
      }
      return {
        serverTime: new Date().toISOString(),
        results,
      };
    },

    async bootstrap(actor) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const { rows: stateRows } = await client.query(
          `SELECT last_seq, min_retained_seq FROM sync_cursor_state WHERE id = 1`
        );
        const syncCursor = Number(stateRows[0]?.last_seq ?? 0);
        const minRetainedSeq = Number(stateRows[0]?.min_retained_seq ?? 0);
        const assignedUserId = actor.role === 'FIELD_WORKER' ? actor.id : null;
        const jobs = await jobRepo.findAll(
          { assignedUserId, limit: 100, offset: 0 },
          client
        );
        await client.query('COMMIT');
        return {
          serverTime: new Date().toISOString(),
          syncCursor,
          minRetainedSeq,
          jobs,
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async pullChanges(actor, { cursor = 0, limit = 50 }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const feed = await changeFeedRepo.readSinceCursor({ cursor, actor, limit }, client);

        if (feed.requiresRebootstrap) {
          await client.query('COMMIT');
          return {
            serverTime: new Date().toISOString(),
            ...feed,
            snapshots: {},
          };
        }

        const upsertJobIds = [
          ...new Set(
            feed.changes
              .filter((c) => c.changeType === 'UPSERT')
              .map((c) => c.jobId)
          ),
        ];

        const snapshots = {};
        for (const jobId of upsertJobIds) {
          const job = await jobRepo.findById(jobId, client);
          if (job) {
            if (actor.role === 'FIELD_WORKER') {
              const assigned = await assignmentRepo.isUserAssigned(jobId, actor.id, client);
              if (assigned) {
                snapshots[jobId] = job;
              }
            } else {
              snapshots[jobId] = job;
            }
          }
        }

        const resolvedOperations = await conflictRepo.findResolvedByActor(actor.id, client);

        await client.query('COMMIT');
        return {
          serverTime: new Date().toISOString(),
          ...feed,
          snapshots,
          resolvedOperations,
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
