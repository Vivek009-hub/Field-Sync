# Phase 4 Report — Persistent Operation Queue

**Status:** Completed  
**Date:** 2026-12-03

---

## 1. Summary of Implemented Scope

Phase 4 formalizes the versioned operation envelope, targeted operations (`UPDATE_STATUS`, `ADD_NOTE`, `UPDATE_CHECKLIST_ITEM`, `UPDATE_PRIORITY`, `ASSIGN_WORKER`), the 7-state persistent queue state machine (`PENDING`, `IN_FLIGHT`, `RETRY_WAIT`, `ACKNOWLEDGED`, `CONFLICT`, `FAILED`, `BLOCKED`), immutable sent payloads after first transmission, per-entity FIFO ordering with predecessor dependency chaining and `baseVersion` materialization on predecessor ack, startup `IN_FLIGHT` recovery, Web Locks + transactional IndexedDB lease/fencing fallback, a trigger/fake-transport runner for tests, and queue inspection/manual retry UI. No real `/api/sync` HTTP transport was added.

---

## 2. Changed & Created Files

### Operation Factory, Queue Repo, Multi-Tab Lock & Runner
- `client/src/db/database.js` — Dexie `version(2)` schema adding `syncLocks` table, queue indexes (`predecessorOperationId`, `nextAttemptAt`), and safe upgrade of Phase 3 `PENDING_SYNC` draft records to `PENDING`.
- `client/src/sync/operationFactory.js` — Formalized `v1` operation envelope (`operationId`, `schemaVersion`, `entityType`, `entityId`, `jobId`, `operationType`, frozen `payload`, `baseVersion`, `predecessorOperationId`, `deviceId`, `localSeq`, `createdAt`) and `toWireEnvelope`.
- `client/src/sync/queueRepo.js` — Queue repository & state machine (`PENDING`, `IN_FLIGHT`, `RETRY_WAIT`, `ACKNOWLEDGED`, `CONFLICT`, `FAILED`, `BLOCKED`), `ImmutableOperationError`, `InvalidQueueTransitionError`, `recoverInterruptedInFlight()`, `getDispatchableHeadOperations()`, `markAcknowledged()` (advancing canonical snapshot + materializing un-sent successor `baseVersion`), cascade `BLOCKED` on conflict/failure, and `retryOperation()` (preserving `operationId`/`payload` and unblocking dependents).
- `client/src/sync/tabLock.js` — Multi-tab coordination using `navigator.locks` (`ifAvailable: true`) with transactional IndexedDB lease (`syncLocks`) + TTL expiry + monotonic `fencingToken` fallback.
- `client/src/sync/queueRunner.js` — Trigger interface (`manual`, `startup`, `reconnect`, `post_edit`), `computeBackoffDelayMs`, and `createFakeTransport` for tests without real network sync.

### Projection Replay, Local Edit Service, Hooks & UI
- `client/src/db/projectionReplay.js` — Added `applyOperationToSnapshot` and updated `computeJobProjection` for all active queue states plus `UPDATE_PRIORITY` and `ASSIGN_WORKER`.
- `client/src/services/localEditService.js` — Updated to create `operationFactory` records chained per `(entityType, entityId)` and added authorized `updateJobPriority` / `assignWorkers` methods.
- `client/src/hooks/useFieldSyncDb.js`, `client/src/features/jobs/JobList.jsx`, `client/src/features/jobs/JobDetail.jsx`, `client/src/App.jsx` — Startup `IN_FLIGHT` recovery, priority control for `SUPERVISOR`/`ADMIN`, and Operation Queue Inspector showing queue state, `baseVersion` / predecessor wait state, `attemptCount`, `payloadLocked`, `nextAttemptAt`, `lastError`, and manual **Retry** button.

### Tests & Documentation
- `client/tests/localPersistence.test.js` — Updated operation state check to `PENDING`.
- `client/tests/operationQueue.test.js` — 6 Vitest tests covering FIFO chaining & `baseVersion` materialization, immutable sent payloads & manual retry preservation, dependency blocking & independent entity progress, startup `IN_FLIGHT` recovery, multi-tab IDB lease expiry & fencing tokens, invalid transition rejection, and `RETRY_WAIT` backoff scheduling.
- `client/tests/e2e/offline-persistence.spec.js` — Extended E2E test to verify chained same-entity status edits (`ASSIGNED -> IN_PROGRESS -> COMPLETED`, `Pending predecessor ack`) across offline refresh and persistent browser restart.
- `README.md`, `client/README.md`, `docs/sync-protocol.md` — Updated Phase 4 status, multi-tab lock limits, and resolved head-of-line chaining decision.

---

## 3. Architecture Decisions Made in Phase 4

1. **Head-of-Line Per Entity + Deferred `baseVersion` Materialization:** Successor operations targeting the same `(entityType, entityId)` chain via `predecessorOperationId` with `baseVersion: null`. Only when the predecessor is `ACKNOWLEDGED` with `resultVersion` does `queueRepo.markAcknowledged` materialize `successor.baseVersion = resultVersion` before first dispatch (`payloadLocked === false`). This prevents both out-of-order server races and blind rebasing over remote edits.
2. **Strict Payload Immutability:** Setting `payloadLocked = true` on first `IN_FLIGHT` transition guarantees `operationId`, `payload`, and `baseVersion` never mutate across automatic `RETRY_WAIT` or manual `retryOperation()` retries.
3. **Web Locks + Fenced IndexedDB Lease:** `navigator.locks` is preferred when available because the browser automatically releases locks on tab crash; the IndexedDB `syncLocks` fallback uses TTL expiry (`15s`) and a monotonic `fencingToken` verified on renew/release so a slow/stale tab cannot clobber a newer tab's lease.

---

## 4. Verification Evidence

- `client/` `npm run build` (`vite build`) — exited `0` (`dist/assets/index-CCJEgWqB.js` built in `11.48s`).
- `client/` `npm test` (`vitest run`) — exited `0`: **2 test files passed, 11/11 unit tests passed**:
  - `tests/localPersistence.test.js` (**5/5 passed**, `154ms`)
  - `tests/operationQueue.test.js` (**6/6 passed**, `437ms`)
- `client/` `npm run test:e2e` (`playwright test`) — exited `0`: **1/1 E2E test passed (`16.7s`)** against live Express + PostgreSQL 17 + built Vite preview PWA, including chained offline status transitions (`4 Pending Changes`, `Pending predecessor ack`), offline Service Worker reload, `QuotaExceededError` atomic rollback, persistent browser restart while offline, and account isolation.

---

## 5. Limitations & Next Steps

- **Limitations:** Real HTTP sync (`POST /api/sync` and `GET /api/sync/changes`) is not wired yet; `queueRunner` operates against `createFakeTransport` in tests until Phase 5. IndexedDB lease fallback relies on TTL expiry if a tab terminates abruptly in environments without Web Locks.
- **Next Phase:** **Phase 5 — Synchronization Engine** (idempotent `POST /api/sync`, commit-safe `GET /api/sync/changes`, conservative conflict detection, and real client/server bidirectional sync integration).
