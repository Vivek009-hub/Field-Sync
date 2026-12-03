export const OPERATION_SCHEMA_VERSION = 1;

export const OPERATION_TYPES = Object.freeze({
  UPDATE_STATUS: 'UPDATE_STATUS',
  ADD_NOTE: 'ADD_NOTE',
  UPDATE_CHECKLIST_ITEM: 'UPDATE_CHECKLIST_ITEM',
  UPDATE_PRIORITY: 'UPDATE_PRIORITY',
  ASSIGN_WORKER: 'ASSIGN_WORKER',
});

export const ENTITY_TYPES = Object.freeze({
  JOB: 'job',
  CHECKLIST_ITEM: 'checklist_item',
  NOTE: 'note',
});

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

/**
 * Creates a versioned, targeted local operation record ready for durable storage.
 * Note: Client-supplied createdAt is informational only; server identity and ordering
 * come strictly from authenticated server sessions and server transactions.
 */
export function createOperationRecord({
  entityType,
  entityId,
  jobId,
  operationType,
  payload,
  baseVersion,
  predecessorOperationId = null,
  deviceId,
  localSeq,
  operationId = crypto.randomUUID(),
  createdAt = new Date().toISOString(),
}) {
  if (!entityType || !entityId || !jobId || !operationType) {
    throw new Error('Operation requires entityType, entityId, jobId, and operationType.');
  }
  if (!deviceId) {
    throw new Error('Operation requires a stable deviceId.');
  }
  if (predecessorOperationId === null && (typeof baseVersion !== 'number' || baseVersion < 0)) {
    throw new Error('Root operation requires a numeric baseVersion >= 0.');
  }

  const frozenPayload = deepFreeze(deepClone(payload));

  return {
    operationId,
    schemaVersion: OPERATION_SCHEMA_VERSION,
    entityType,
    entityId,
    jobId,
    operationType,
    payload: frozenPayload,
    // Materialized before first send if chained behind an unacknowledged predecessor
    baseVersion: predecessorOperationId ? null : baseVersion,
    predecessorOperationId,
    deviceId,
    localSeq,
    createdAt,
    // Queue state machine fields (separate from wire envelope)
    syncStatus: 'PENDING',
    attemptCount: 0,
    nextAttemptAt: null,
    lastAttemptAt: null,
    lastError: null,
    conflictDetails: null,
    blockedByOperationId: null,
    payloadLocked: false,
    firstSentAt: null,
    acknowledgedVersion: null,
    acknowledgedAt: null,
  };
}

/**
 * Projects a stored queue record into its immutable wire envelope for transmission.
 * Excludes local-only queue scheduling metadata.
 */
export function toWireEnvelope(op) {
  return deepFreeze({
    operationId: op.operationId,
    schemaVersion: op.schemaVersion,
    entityType: op.entityType,
    entityId: op.entityId,
    jobId: op.jobId,
    operationType: op.operationType,
    payload: deepClone(op.payload),
    baseVersion: op.baseVersion,
    predecessorOperationId: op.predecessorOperationId ?? null,
    deviceId: op.deviceId,
    localSeq: op.localSeq,
    createdAt: op.createdAt,
  });
}
