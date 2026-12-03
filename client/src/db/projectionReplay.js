/**
 * Applies a single acknowledged operation onto a canonical server snapshot.
 * Used when an operation transitions to ACKNOWLEDGED so canonicalJobs advances
 * to the acknowledged server version without erasing remaining queued work.
 */
export function applyOperationToSnapshot(canonicalJob, op, resultVersion) {
  const next = {
    ...canonicalJob,
    checklistItems: (canonicalJob.checklistItems || []).map((item) => ({ ...item })),
    notes: (canonicalJob.notes || []).map((note) => ({ ...note })),
    assignees: (canonicalJob.assignees || []).map((a) => ({ ...a })),
    attachments: (canonicalJob.attachments || []).map((a) => ({ ...a })),
  };

  if (op.operationType === 'UPDATE_STATUS' && op.payload?.status) {
    next.status = op.payload.status;
    if (typeof resultVersion === 'number') {
      next.version = resultVersion;
    }
  } else if (op.operationType === 'UPDATE_PRIORITY' && op.payload?.priority) {
    next.priority = op.payload.priority;
    if (typeof resultVersion === 'number') {
      next.version = resultVersion;
    }
  } else if (op.operationType === 'ASSIGN_WORKER' && Array.isArray(op.payload?.assigneeIds)) {
    next.assignees = op.payload.assigneeIds.map((userId) => ({ userId }));
    if (next.status === 'CREATED' && next.assignees.length > 0) {
      next.status = 'ASSIGNED';
    }
    if (typeof resultVersion === 'number') {
      next.version = resultVersion;
    }
  } else if (op.operationType === 'UPDATE_CHECKLIST_ITEM') {
    const target = next.checklistItems.find((item) => item.id === op.entityId);
    if (target) {
      target.isCompleted = Boolean(op.payload?.isCompleted);
      target.completedAt = target.isCompleted ? op.acknowledgedAt || op.createdAt : null;
      if (typeof resultVersion === 'number') {
        target.version = resultVersion;
      }
    }
  } else if (op.operationType === 'ADD_NOTE' && op.payload?.body) {
    const exists = next.notes.some(
      (n) => n.clientNoteId && n.clientNoteId === op.payload.clientNoteId
    );
    if (!exists) {
      next.notes.push({
        id: op.entityId,
        jobId: next.id,
        authorId: op.userId || null,
        body: op.payload.body,
        clientNoteId: op.payload.clientNoteId,
        version: typeof resultVersion === 'number' ? resultVersion : 1,
        createdAt: op.createdAt,
      });
    }
  }

  return next;
}

function deriveJobSyncStatus(activeOps) {
  if (activeOps.length === 0) return 'SYNCED';
  if (activeOps.some((o) => o.syncStatus === 'CONFLICT')) return 'CONFLICT_DETECTED';
  if (activeOps.some((o) => o.syncStatus === 'FAILED' || o.syncStatus === 'BLOCKED' || o.syncStatus === 'RETRY_WAIT')) {
    return 'SYNC_FAILED';
  }
  if (activeOps.some((o) => o.syncStatus === 'IN_FLIGHT')) return 'SYNCING';
  return 'PENDING_SYNC';
}

/**
 * Computes the local UI job projection by replaying all unacknowledged operations
 * on top of the authoritative canonical server snapshot.
 * Keeps `serverVersion` strictly separate from optimistic local state.
 */
export function computeJobProjection(canonicalJob, activeOps = []) {
  const orderedOps = [...activeOps].sort((a, b) => a.localSeq - b.localSeq);

  const checklistItems = (canonicalJob.checklistItems || []).map((item) => ({
    ...item,
    serverVersion: item.version,
    hasPendingChange: false,
  }));

  const notes = (canonicalJob.notes || []).map((note) => ({
    ...note,
    isPending: false,
  }));

  let status = canonicalJob.status;
  let priority = canonicalJob.priority;
  let assignees = (canonicalJob.assignees || []).map((a) => ({ ...a }));
  let lastLocalEditAt = null;

  for (const op of orderedOps) {
    lastLocalEditAt = op.createdAt;

    if (op.operationType === 'UPDATE_STATUS' && op.payload?.status) {
      status = op.payload.status;
    } else if (op.operationType === 'UPDATE_PRIORITY' && op.payload?.priority) {
      priority = op.payload.priority;
    } else if (op.operationType === 'ASSIGN_WORKER' && Array.isArray(op.payload?.assigneeIds)) {
      assignees = op.payload.assigneeIds.map((userId) => ({ userId }));
      if (status === 'CREATED' && assignees.length > 0) {
        status = 'ASSIGNED';
      }
    } else if (op.operationType === 'UPDATE_CHECKLIST_ITEM') {
      const target = checklistItems.find((item) => item.id === op.entityId);
      if (target) {
        target.isCompleted = Boolean(op.payload?.isCompleted);
        target.completedAt = target.isCompleted ? op.createdAt : null;
        target.completedBy = target.isCompleted ? op.userId || null : null;
        target.hasPendingChange = true;
      }
    } else if (op.operationType === 'ADD_NOTE' && op.payload?.body) {
      const alreadyPresent = notes.some(
        (n) => n.clientNoteId && n.clientNoteId === op.payload.clientNoteId
      );
      if (!alreadyPresent) {
        notes.push({
          id: op.entityId,
          jobId: canonicalJob.id,
          authorId: op.userId || null,
          body: op.payload.body,
          clientNoteId: op.payload.clientNoteId,
          version: 1,
          createdAt: op.createdAt,
          isPending: true,
        });
      }
    }
  }

  return {
    id: canonicalJob.id,
    title: canonicalJob.title,
    description: canonicalJob.description,
    equipmentId: canonicalJob.equipmentId,
    equipmentName: canonicalJob.equipmentName ?? null,
    location: canonicalJob.location,
    priority,
    status, // Business job status (strictly separate from syncStatus)
    dueDate: canonicalJob.dueDate ?? null,
    assignees,
    checklistItems,
    notes,
    attachments: (canonicalJob.attachments || []).map((a) => ({ ...a })),
    // Optimistic & sync metadata kept distinct from serverVersion
    serverVersion: canonicalJob.version,
    serverUpdatedAt: canonicalJob.updatedAt,
    localUpdatedAt: lastLocalEditAt || canonicalJob.updatedAt,
    pendingOpCount: orderedOps.length,
    syncStatus: deriveJobSyncStatus(orderedOps),
    serverTombstone: Boolean(canonicalJob.serverTombstone),
  };
}
