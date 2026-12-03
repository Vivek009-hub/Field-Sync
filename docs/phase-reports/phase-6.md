# Phase 6 Completion Report — Conflict Detection, Field-History Merge, Resolution & Idempotency Hardening

## Scope Delivered
Phase 6 hardens idempotency and conflict uniqueness at the database and service layers, implements explicit `field_history`-backed merge policies, exposes Supervisor/Admin conflict review and resolution endpoints, propagates resolved conflicts safely through sync pull without blindly unblocking unsafe dependents, and delivers a three-way Supervisor Conflict Review UI (`ConflictPanel`).

## Key Deliverables

### 1. Database Migration & Uniqueness Hardening
- **`server/migrations/003_phase6_conflict_hardening.sql`** (and rollback **`server/migrations/rollback/003_phase6_conflict_hardening_down.sql`**):
  - Enforces one conflict per operation via unique index `conflicts_operation_id_uk ON conflicts (operation_id)`.
  - Adds nullable `resolution_operation_id UUID` to `conflicts` with partial unique index `conflicts_resolution_op_id_uk` for replay-safe resolution idempotency.

### 2. Server Conflict & Field-History Merge Engine
- **`server/src/repositories/fieldHistoryRepo.js`**: Added `listChangesBetweenVersions` and `reconstructBaseData` to prove whether a target field was touched between `baseVersion` and current server `version` and reconstruct `baseData`.
- **`server/src/repositories/conflictRepo.js`**: Added `ON CONFLICT (operation_id) DO NOTHING` in `createConflict`, lookup helpers (`findByOperationId`, `findByResolutionOperationId`, `findResolvedByActor`), and `resolutionOperationId` persistence in `resolveConflict`.
- **`server/src/services/syncService.js`**:
  - Disjoint job/checklist edits (`priority` vs `status`, independent `job_checklist_items` rows, and append-only `ADD_NOTE` records) merge cleanly (`outcome: 'APPLIED'`, `autoMerged: true`) when `field_history` confirms no competing edit on the target field and `validateStatusTransition` + actor role checks pass against latest server state; logs `OP_AUTO_MERGED` to `audit_logs`.
  - Competing edits on the same field, invalid status transitions against latest state, or missing `field_history` between `baseVersion` and server `version` fall back safely to durable conflicts (`SAME_FIELD_CONFLICT`, `STATE_TRANSITION_CONFLICT`, `STALE_BASE_VERSION`, `ASSIGNMENT_CONFLICT`) storing `baseData`, `serverData`, and `incomingData`.
  - Soft-deleted jobs (`deletedAt !== null`) record `DELETE_CONFLICT` without resurrecting deleted rows.
  - Revoked workers (`NOT_ASSIGNED_TO_JOB`) are rejected permanently without exposing current `serverData`, and pulls emit `ACCESS_REVOKED` without post-unassignment snapshots.
  - `pullChanges` returns `resolvedOperations` (`conflictId`, `operationId`, `resolutionAction`, `resolutionData`, `resolvedAt`, `resolvedBy`).
- **`server/src/services/conflictService.js`** & **`server/src/routes/conflictRoutes.js`**:
  - Supervisor/Admin-only routes: `GET /api/conflicts`, `GET /api/conflicts/:id`, `POST /api/conflicts/:id/resolve` (CSRF + RBAC protected).
  - Serializes concurrent resolution via `pg_advisory_xact_lock` on `resolutionOperationId` and row locking (`findByIdForUpdate`, `findByIdIncludingDeletedForUpdate`).
  - Validates `expectedServerVersion` (returning `409 STALE_RESOLUTION_VERSION` on mismatch), rejects non-`ACCEPT_SERVER` resolutions on `DELETE_CONFLICT` (`422`), claims `resolutionOperationId` (`operation_type = 'RESOLVE_CONFLICT'`) leaving the original worker `operations` receipt immutable, updates domain entity + `change_feed`, and logs `CONFLICT_RESOLVED` to `audit_logs`.

### 3. Client Queue Propagation, Safe Dependent Review & Supervisor UI
- **`client/src/sync/syncEngine.js`**: `applyPullPageAtomically` applies `resolvedOperations` to transition resolved local `CONFLICT` operations to `ACKNOWLEDGED`, while intentionally keeping dependent `BLOCKED` operations in `BLOCKED` with review guidance (`Parent conflict resolved via <action>; review against latest server state and Retry or Discard.`).
- **`client/src/sync/queueRepo.js`**: Added `discardOperation(operationId)` (cleans queue, updates projection, and prunes tombstoned/revoked local cache entries once active operations reach zero) and updated `retryOperation(operationId)` so reviewed `BLOCKED` dependents re-link cleanly to the latest canonical version when `!payloadLocked`.
- **`client/src/features/conflicts/ConflictPanel.jsx`**, **`client/src/features/jobs/JobDetail.jsx`**, **`client/src/services/apiClient.js`**, **`client/src/App.jsx`**: Added Supervisor-only three-way comparison UI (`Base`, `Server`, `Incoming`), `Accept Server`, `Accept Incoming` (disabled for `DELETE_CONFLICT`), `Manual Override`, stable `resolutionOperationId` reuse across failed retries, and per-operation `Discard` / `Review & Retry` queue controls.

## Verification Results
- **Server Migrations:** `npm run migrate` and `npm run migrate:test` applied `003_phase6_conflict_hardening.sql` cleanly; fresh-DB forward/rollback verification (`003` down -> `002` down -> re-apply) passed inside `server/tests/phase2.integration.test.js`.
- **Server Integration Suite (`cd server && npm test` against PostgreSQL 17 `TEST_DATABASE_URL`):** **4/4 test files passed (27/27 tests)**:
  - `tests/phase1.integration.test.js`: 12 passed
  - `tests/phase2.integration.test.js`: 7 passed
  - `tests/phase5.sync.integration.test.js`: 5 passed
  - `tests/phase6.conflicts.integration.test.js`: 3 passed
- **Client Unit Suite (`cd client && npm test`):** **4/4 test files passed (16/16 tests)**:
  - `tests/localPersistence.test.js`: 5 passed
  - `tests/syncEngine.test.js`: 3 passed
  - `tests/operationQueue.test.js`: 6 passed
  - `tests/conflicts.test.js`: 2 passed
- **Client Production Build (`cd client && npm run build`):** Built `dist/` cleanly in 3.08s (exit code `0`).
- **Playwright Full-Stack E2E (`cd client && npm run test:e2e`):** **2/2 tests passed**:
  - `tests/e2e/offline-persistence.spec.js`: passed (3.1s)
  - `tests/e2e/sync-engine.spec.js`: passed (4.4s) — verified offline edits, lost-ACK idempotent replay, disjoint `priority` + `status` auto-merge via `field_history`, competing `STATE_TRANSITION_CONFLICT`, Supervisor three-way `ConflictPanel` `MANUAL_OVERRIDE` resolution, and Worker pull convergence.
