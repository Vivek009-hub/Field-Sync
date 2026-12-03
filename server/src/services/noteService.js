import { withTransaction } from '../db/pool.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';

export function createNoteService({
  pool,
  jobRepo,
  assignmentRepo,
  noteRepo,
  auditRepo,
  fieldHistoryRepo,
  changeFeedRepo,
}) {
  async function assertCanAccessJobNotes(client, actor, jobId) {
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
      await assertCanAccessJobNotes(pool, actor, jobId);
      return noteRepo.listByJobId(jobId);
    },

    /**
     * Append-only note creation. Idempotent on clientNoteId when supplied.
     */
    async addNoteTx(client, actor, jobId, { id = null, body, clientNoteId = null }, operationId = null) {
      if (!body || !String(body).trim()) {
        throw new ValidationError('Note body is required.', [{ field: 'body', issue: 'Must be non-empty' }]);
      }

      const job = await jobRepo.findByIdForUpdate(jobId, client);
      if (!job) {
        throw new NotFoundError('Job not found.', 'JOB_NOT_FOUND');
      }

      if (actor.role === 'FIELD_WORKER') {
        const assigned = await assignmentRepo.isUserAssigned(jobId, actor.id, client);
        if (!assigned) {
          throw new ForbiddenError('You are not assigned to this job.', 'NOT_ASSIGNED_TO_JOB');
        }
      }

      if (clientNoteId) {
        const existing = await noteRepo.findByClientNoteId(clientNoteId, client);
        if (existing) {
          return existing;
        }
      }

      const note = await noteRepo.createAppendOnly(
        { id, jobId, authorId: actor.id, body: String(body).trim(), clientNoteId },
        client
      );

      await fieldHistoryRepo.recordFieldChanges(
        [
          {
            entityType: 'note',
            entityId: note.id,
            fieldName: 'body',
            fromVersion: 0,
            toVersion: note.version,
            oldValue: null,
            newValue: note.body,
            changedBy: actor.id,
            operationId,
          },
        ],
        client
      );

      await auditRepo.insert(
        {
          userId: actor.id,
          entityType: 'note',
          entityId: note.id,
          operationId,
          action: 'NOTE_APPENDED',
          oldData: null,
          newData: { jobId, body: note.body, clientNoteId: note.clientNoteId, version: note.version },
        },
        client
      );

      await changeFeedRepo.appendEvent(
        {
          entityType: 'note',
          entityId: note.id,
          jobId,
          changeType: 'UPSERT',
          newVersion: note.version,
          sourceOperationId: operationId,
        },
        client
      );

      return note;
    },

    async addNote(actor, jobId, input) {
      return withTransaction(pool, (client) => this.addNoteTx(client, actor, jobId, input));
    },
  };
}
