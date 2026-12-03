# Phase 5 Report — Bidirectional Synchronization Engine

**Status:** Completed  
**Date:** 2026-12-03

---

## 1. Summary of Implemented Scope

Phase 5 implements the end-to-end bidirectional synchronization engine across both `server/` and `client/`: transactional server idempotency (`pg_advisory_xact_lock` + `operations` unique claim before domain/audit inserts), `POST /api/sync/push` (and `/api/sync` alias), `GET /api/sync/pull` (and `/api/sync/changes` alias), consistent `REPEATABLE READ` `GET /api/sync/bootstrap`, conservative conflict recording into `conflicts`, client HTTP transport with timeouts/backoff/`Retry-After`/`401` pause, atomic pull cursor + pending-op replay, and full-stack multi-client convergence & lost-ACK verification. Phase 6 field-history safe auto-merges and Conflict Resolution UI remain deferred.

---

## 2. Changed & Created Files

### Server (`server/`)
- `server/src/services/syncService.js` — Per-operation ACID transactions claiming unique `operationId` via `pg_advisory_xact_lock` + `operations` insert before domain mutations (eliminating check-then-insert races and satisfying `audit_logs_operation_id_fk`), verifying actor & canonical `payload_hash` on replay, enforcing `predecessorOperationId`, creating conservative `conflicts` on stale versions/tombstones, returning `APPLIED`/`CONFLICT`/`REJECTED_PERMANENT`, `REPEATABLE READ` `bootstrap()`, and hydrated `pullChanges()`.
- `server/src/routes/syncRoutes.js` — `POST /api/sync/push` (`/api/sync`), `GET /api/sync/pull` (`/api/sync/changes`), `GET /api/sync/bootstrap` with CSRF and bounded batch (`<= 25`) / pull (`<= 100`) validation.
- `server/src/services/jobService.js` — Extracted `assignJobTx` so sync `ASSIGN_WORKER` shares identical transaction/audit/revocation invariants.
- `server/src/repositories/jobRepo.js`, `checklistRepo.js`, `changeFeedRepo.js` — Added `findByIdIncludingDeletedForUpdate` (distinguishing missing entities from tombstones) and `hasMore` pagination in `readSinceCursor`.
- `server/src/app.js` — Wired `syncService` and `/api/sync` routes.

### Client (`client/`)
- `client/src/sync/httpSyncTransport.js` — Timeout (`AbortController`), `Retry-After` parsing, and `AuthRequiredError` (`401`) vs `RetryableSyncError` (`429`/`5xx`/network) vs `PermanentSyncError` (`4xx`).
- `client/src/sync/syncEngine.js` — Locked bidirectional `pull -> push -> pull` orchestrator, `applyPullPageAtomically` with pending-op replay, `requiresRebootstrap` recovery preserving pending ops, missing/malformed ACK retry recovery, and `401` auth-pause handling.
- `client/src/services/localEditService.js`, `apiClient.js`, `client/src/hooks/useFieldSyncDb.js`, `client/src/features/sync/StatusBar.jsx`, `client/src/App.jsx` — Wired startup, `online`, post-edit, manual `Sync Now`, and 30s active-app sync triggers plus `lastSyncAt` status display.

### Tests & Documentation
- `server/tests/phase5.sync.integration.test.js` — 5 Supertest + PostgreSQL integration tests.
- `client/tests/syncEngine.test.js` — 3 Vitest client sync engine unit tests (`fake-indexeddb`).
- `client/tests/e2e/sync-engine.spec.js` & `client/tests/e2e/offline-persistence.spec.js` — Playwright full-stack E2E tests against live Express + PostgreSQL 17.
- `README.md`, `client/README.md`, `server/README.md`, `docs/api-conventions.md`, `docs/sync-protocol.md` — Updated implemented sync endpoints, batch limits, retention/rebootstrap, and security guarantees.

---

## 3. Architecture Decisions Made in Phase 5

1. **Zero-Race Idempotency Claim Before Domain Audit Inserts:** Acquiring `pg_advisory_xact_lock(hashtextextended(operationId, 0))` and claiming `operations` (`ON CONFLICT DO NOTHING`) inside the transaction *before* calling `jobService`/`checklistService`/`noteService` eliminates check-then-insert races across concurrent duplicate deliveries AND satisfies `audit_logs.operation_id` foreign-key integrity atomically. Transient DB errors roll back the entire transaction so failed infrastructure attempts never leave terminal receipts in `operations`.
2. **Actor & Payload Fingerprint Enforcement:** Reusing an `operationId` by a different authenticated actor (`OPERATION_ID_ACTOR_MISMATCH`) or with a mutated canonical payload (`OPERATION_ID_PAYLOAD_MISMATCH`) is rejected permanently without leaking prior outcomes.
3. **Conservative Phase 5 Conflicts:** Any `baseVersion` mismatch or soft-deleted tombstone writes a durable `conflicts` (`OPEN`) row and returns `CONFLICT`, blocking chained dependents until Phase 6 resolution/safe-merge logic is added.

---

## 4. Verification Evidence

- `server/` `npm test` (`vitest run`) — exited `0`: **3 test files passed, 24/24 integration tests passed (`21.71s`)** against PostgreSQL 17 (`fieldsync_test`):
  - `phase5.sync.integration.test.js` (**5/5 passed**): consistent bootstrap cursor & batch limits + lost-ACK replay with zero duplicate domain/note/audit side effects; 4x concurrent duplicate `operationId` serialization + changed-payload/wrong-actor rejection; stale version `conflicts` + `DELETE_CONFLICT` + `PREDECESSOR_NOT_APPLIED` + unassigned worker `403`; paginated `pull` + `ACCESS_REVOKED` + retention floor `requiresRebootstrap`; transient DB failure leaves zero rows in `operations` and succeeds on retry.
  - `phase1.integration.test.js` (**12/12 passed**) & `phase2.integration.test.js` (**7/7 passed**).
- `client/` `npm run build` (`vite build`) — exited `0` (`2.63s`).
- `client/` `npm test` (`vitest run`) — exited `0`: **3 test files passed, 14/14 unit tests passed (`2.95s`)** (`localPersistence.test.js` 5/5, `operationQueue.test.js` 6/6, `syncEngine.test.js` 3/3).
- `client/` `npm run test:e2e` (`playwright test`) — exited `0`: **2/2 E2E tests passed (`14.5s`)** against live Express + PostgreSQL 17 + built Vite preview PWA (`offline-persistence.spec.js` and `sync-engine.spec.js` verifying two-client convergence, intercepted lost-ACK replay, and concurrent stale-version `CONFLICT_DETECTED`).

---

## 5. Limitations & Next Steps

- **Limitations:** Conflict detection in Phase 5 is intentionally conservative (non-overlapping field edits on the same job version still raise `CONFLICT`); no Conflict Resolution UI or `field_history` auto-merge runs yet. Closed-app background sync is not guaranteed by browser PWAs.
- **Next Phase:** **Phase 6 — Conflict Detection Hardening & Resolution Interface** (`field_history` safe non-overlapping merges, supervisor conflict review & resolution endpoints and UI).
