import Dexie from 'dexie';

const userDbCache = new Map();
let deviceMetaDb = null;

/**
 * Non-secret device registry storing only the last active user's public profile
 * (userId, name, email, role) so offline browser restarts can reopen the
 * user's partitioned IndexedDB workspace. Never stores tokens or credentials.
 */
export function getDeviceMetaDb() {
  if (!deviceMetaDb) {
    deviceMetaDb = new Dexie('fieldsync_device_meta');
    deviceMetaDb.version(1).stores({
      state: 'key',
    });
  }
  return deviceMetaDb;
}

export async function getActiveAccountProfile() {
  const db = getDeviceMetaDb();
  const record = await db.state.get('activeAccount');
  return record?.value ?? null;
}

export async function setActiveAccountProfile(user) {
  const db = getDeviceMetaDb();
  await db.state.put({
    key: 'activeAccount',
    value: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      bootstrappedAt: new Date().toISOString(),
    },
  });
}

export async function clearActiveAccountProfile() {
  const db = getDeviceMetaDb();
  await db.state.delete('activeAccount');
}

export function getOrCreateDeviceId() {
  const storageKey = 'fieldsync_device_id';
  try {
    let existing = window.localStorage.getItem(storageKey);
    if (!existing) {
      existing = `dev-${crypto.randomUUID()}`;
      window.localStorage.setItem(storageKey, existing);
    }
    return existing;
  } catch {
    return `dev-ephemeral-${crypto.randomUUID()}`;
  }
}

/**
 * Returns an account-partitioned Dexie database: fieldsync_db_<userId>.
 * Version 2 adds syncLocks (for transactional multi-tab lease fallback),
 * queue state indexing (predecessorOperationId, nextAttemptAt), and upgrades
 * any Phase 3 PENDING_SYNC draft operations to PENDING.
 */
export function getUserDatabase(userId) {
  if (!userId) {
    throw new Error('userId is required to open a partitioned FieldSync database.');
  }
  if (userDbCache.has(userId)) {
    return userDbCache.get(userId);
  }

  const db = new Dexie(`fieldsync_db_${userId}`);
  db.version(1).stores({
    canonicalJobs: 'id, status, priority, updatedAt',
    jobProjections: 'id, status, priority, localUpdatedAt',
    operations: 'operationId, entityId, jobId, entityType, syncStatus, localSeq, createdAt',
    attachments: 'id, jobId, operationId, uploadStatus, createdAt',
    metadata: 'key',
  });

  db.version(2)
    .stores({
      canonicalJobs: 'id, status, priority, updatedAt',
      jobProjections: 'id, status, priority, localUpdatedAt',
      operations:
        'operationId, entityId, jobId, entityType, syncStatus, predecessorOperationId, nextAttemptAt, localSeq, createdAt',
      attachments: 'id, jobId, operationId, uploadStatus, createdAt',
      metadata: 'key',
      syncLocks: 'key',
    })
    .upgrade(async (tx) => {
      await tx
        .table('operations')
        .toCollection()
        .modify((op) => {
          if (op.syncStatus === 'PENDING_SYNC' || !op.syncStatus) {
            op.syncStatus = 'PENDING';
          }
          if (op.attemptCount === undefined) op.attemptCount = 0;
          if (op.nextAttemptAt === undefined) op.nextAttemptAt = null;
          if (op.payloadLocked === undefined) op.payloadLocked = false;
          if (op.lastError === undefined) op.lastError = null;
        });
    });

  db.version(3).stores({
    canonicalJobs: 'id, status, priority, updatedAt',
    jobProjections: 'id, status, priority, localUpdatedAt',
    operations:
      'operationId, entityId, jobId, entityType, syncStatus, predecessorOperationId, nextAttemptAt, localSeq, createdAt',
    attachments: 'id, jobId, operationId, uploadStatus, localSeq, nextAttemptAt, createdAt',
    attachmentBlobs: 'id, jobId',
    metadata: 'key',
    syncLocks: 'key',
  });

  userDbCache.set(userId, db);
  return db;
}

export async function requestStoragePersistence() {
  let persisted = false;
  let usageBytes = null;
  let quotaBytes = null;
  const persistSupported = Boolean(navigator?.storage?.persist);

  try {
    if (navigator?.storage?.persisted) {
      persisted = await navigator.storage.persisted();
    }
    if (!persisted && persistSupported) {
      persisted = await navigator.storage.persist();
    }
    if (navigator?.storage?.estimate) {
      const estimate = await navigator.storage.estimate();
      usageBytes = estimate.usage ?? null;
      quotaBytes = estimate.quota ?? null;
    }
  } catch {
    // Graceful fallback when browser blocks storage API in private contexts
  }

  return { persisted, persistSupported, usageBytes, quotaBytes };
}

export function resetDbCacheForTests() {
  for (const db of userDbCache.values()) {
    db.close();
  }
  userDbCache.clear();
  if (deviceMetaDb) {
    deviceMetaDb.close();
    deviceMetaDb = null;
  }
}
