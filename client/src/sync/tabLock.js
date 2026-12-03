const LOCK_KEY = 'queue_drain';

export function createTabId() {
  return `tab-${crypto.randomUUID()}`;
}

export async function acquireIdbLease(db, { tabId, leaseTtlMs = 15000, nowFn = Date.now }) {
  return db.transaction('rw', db.syncLocks, async () => {
    const nowMs = nowFn();
    const existing = await db.syncLocks.get(LOCK_KEY);

    if (!existing || existing.ownerTabId === tabId || existing.expiresAtMs <= nowMs) {
      const fencingToken = (existing?.fencingToken ?? 0) + 1;
      const lease = {
        key: LOCK_KEY,
        ownerTabId: tabId,
        fencingToken,
        acquiredAtMs: nowMs,
        expiresAtMs: nowMs + leaseTtlMs,
      };
      await db.syncLocks.put(lease);
      return { acquired: true, fencingToken, lease };
    }

    return { acquired: false, fencingToken: null, heldBy: existing.ownerTabId };
  });
}

export async function renewIdbLease(db, { tabId, fencingToken, leaseTtlMs = 15000, nowFn = Date.now }) {
  return db.transaction('rw', db.syncLocks, async () => {
    const existing = await db.syncLocks.get(LOCK_KEY);
    if (!existing || existing.ownerTabId !== tabId || existing.fencingToken !== fencingToken) {
      return false;
    }
    const nowMs = nowFn();
    await db.syncLocks.put({
      ...existing,
      expiresAtMs: nowMs + leaseTtlMs,
    });
    return true;
  });
}

export async function releaseIdbLease(db, { tabId, fencingToken }) {
  return db.transaction('rw', db.syncLocks, async () => {
    const existing = await db.syncLocks.get(LOCK_KEY);
    if (existing && existing.ownerTabId === tabId && existing.fencingToken === fencingToken) {
      await db.syncLocks.delete(LOCK_KEY);
      return true;
    }
    return false;
  });
}

/**
 * Coordinates queue drainage across tabs:
 * 1. Uses Web Locks API (`navigator.locks.request`) when available.
 * 2. Falls back to a transactional IndexedDB lease with expiry + fencing token.
 *
 * Limitations documented: Web Locks release immediately on tab crash; the IndexedDB
 * lease fallback relies on TTL expiry if a tab terminates abruptly without running `finally`.
 */
export async function acquireAndRunWithTabLock(
  { db, userId, tabId, leaseTtlMs = 15000, mode = 'auto', nowFn = Date.now },
  fn
) {
  const canUseWebLocks =
    mode !== 'lease' && typeof navigator !== 'undefined' && Boolean(navigator?.locks?.request);

  if (canUseWebLocks) {
    let lockResult = null;
    await navigator.locks.request(
      `fieldsync-queue-${userId}`,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) {
          lockResult = { acquired: false, mechanism: 'web-locks', result: null };
          return;
        }
        const result = await fn({
          mechanism: 'web-locks',
          fencingToken: null,
          renew: async () => true,
        });
        lockResult = { acquired: true, mechanism: 'web-locks', result };
      }
    );
    return lockResult;
  }

  const attempt = await acquireIdbLease(db, { tabId, leaseTtlMs, nowFn });
  if (!attempt.acquired) {
    return { acquired: false, mechanism: 'idb-lease', result: null };
  }

  try {
    const result = await fn({
      mechanism: 'idb-lease',
      fencingToken: attempt.fencingToken,
      renew: () => renewIdbLease(db, { tabId, fencingToken: attempt.fencingToken, leaseTtlMs, nowFn }),
    });
    return {
      acquired: true,
      mechanism: 'idb-lease',
      fencingToken: attempt.fencingToken,
      result,
    };
  } finally {
    await releaseIdbLease(db, { tabId, fencingToken: attempt.fencingToken });
  }
}
