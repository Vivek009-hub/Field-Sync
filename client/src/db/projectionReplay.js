/**
 * Computes the local UI job projection by replaying unacknowledged pending operations
 * on top of the authoritative canonical server snapshot.
 * Keeps `serverVersion` strictly separate from optimistic local state.
 */
export function computeJobProjection(canonicalJob, pendingOps = []) {
  const orderedOps = [...pendingOps].sort((a, b) => a.localSeq - b.localSeq);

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
  let lastLocalEditAt = null;

  for (const op of orderedOps) {
    lastLocalEditAt = op.createdAt;

    if (op.operationType === 'UPDATE_STATUS' && op.payload?.status) {
      status = op.payload.status;
    } else if (op.operationType === 'UPDATE_PRIORITY' && op.payload?.priority) {
      priority = op.payload.priority;
    } else if (op.operationType === 'UPDATE_CHECKLIST_ITEM') {
      const target = checklistItems.find((item) => item.id === op.entityId);
      if (target) {
        target.isCompleted = Boolean(op.payload?.isCompleted);
        target.completedAt = target.isCompleted ? op.createdAt : null;
        target.completedBy = target.isCompleted ? op.userId : null;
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
          authorId: op.userId,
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
    assignees: canonicalJob.assignees || [],
    checklistItems,
    notes,
    // Optimistic & sync metadata kept distinct from serverVersion
    serverVersion: canonicalJob.version,
    serverUpdatedAt: canonicalJob.updatedAt,
    localUpdatedAt: lastLocalEditAt || canonicalJob.updatedAt,
    pendingOpCount: orderedOps.length,
    syncStatus: orderedOps.length > 0 ? 'PENDING_SYNC' : 'SYNCED',
    serverTombstone: Boolean(canonicalJob.serverTombstone),
  };
}
