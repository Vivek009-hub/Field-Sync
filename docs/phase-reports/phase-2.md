# Phase 2 Report — Extended Database Schema & Domain Model

**Status:** Completed  
**Date:** 2026-12-03

---

## 1. Summary of Implemented Scope

Phase 2 extends the PostgreSQL core schema forward without recreating Phase 1 tables, adds repository and shared domain service foundations for checklist items, append-only notes, operation idempotency receipts (with canonical SHA-256 payload hashing), conflicts, attachments metadata, per-field change history, and a commit-safe serialized `change_feed` with scoped `ACCESS_REVOKED` events and cursor retention watermarks. No sync HTTP endpoints or frontend components were started.

---

## 2. Changed & Created Files

### Migrations & Database Tooling
- `server/migrations/002_phase2_extended.sql` — Forward migration adding `jobs.equipment_name`, `job_checklist_items`, `notes`, `operations` (`UNIQUE(operation_id)`, `payload_hash`), `audit_logs_operation_id_fk`, `conflicts`, `attachments`, `field_history`, `sync_cursor_state`, and `change_feed`.
- `server/migrations/rollback/002_phase2_extended_down.sql` — Non-production dev/test rollback script preserving Phase 1 tables.
- `server/src/db/seed.js` — Extended idempotently with checklist items, append-only baseline note, `field_history`, and `change_feed` seed fixtures.

### Repositories, Utilities & Domain Services
- `server/src/utils/canonicalHash.js` — Deterministic sorted-key JSON canonicalizer + SHA-256 payload hashing.
- `server/src/repositories/checklistRepo.js`, `noteRepo.js`, `operationRepo.js`, `conflictRepo.js`, `attachmentRepo.js`, `fieldHistoryRepo.js`, `changeFeedRepo.js`.
- `server/src/repositories/jobRepo.js` & `server/src/validators/schemas.js` — Added optional `equipmentName` support.
- `server/src/services/checklistService.js` & `server/src/services/noteService.js` — Shared transactional domain services enforcing RBAC, assignment ownership, per-item versioning, append-only notes (`clientNoteId` deduplication), `field_history`, `audit_logs`, and `change_feed`.
- `server/src/services/jobService.js` & `server/src/app.js` — Unified all job mutations (`createJob`, `updateJobTx`, `assignJob`, `softDeleteJob`) to record `field_history` and commit-safe `change_feed` events (including `ACCESS_REVOKED` when workers are unassigned or jobs soft-deleted) inside the same transaction.

### Tests & Documentation
- `server/tests/phase2.integration.test.js` — 7 integration tests against PostgreSQL 17.
- `docs/database-design.md`, `README.md`, `server/README.md` — Updated ERD, `sync_cursor_state` explanation, retention/rebootstrap policy, and rollback documentation.

---

## 3. Architecture Decisions Made in Phase 2

1. **Commit-Safe Serialized Cursor (`sync_cursor_state`):** Naive PostgreSQL `SERIAL`/`IDENTITY` sequences allocate before commit, allowing faster transactions to expose higher sequence numbers ahead of slower uncommitted transactions and causing cursor readers to skip late commits. `changeFeedRepo.appendEvent` updates single-row `sync_cursor_state (id = 1)` at the end of each mutating transaction (after entity `FOR UPDATE` locks), serializing `seq` allocation strictly in commit order.
2. **Scoped Access Revocation (`ACCESS_REVOKED`):** Unassigning a worker or soft-deleting an assigned job emits `change_type = 'ACCESS_REVOKED'` with `target_user_id` set to the affected worker so pull queries return only minimal removal notices to that worker while filtering all other `UPSERT`/`TOMBSTONE` rows via active `job_assignments`.
3. **Retention & Cursor Rebootstrap:** `sync_cursor_state.min_retained_seq` tracks the retention floor; polling with `cursor < min_retained_seq` returns `requiresRebootstrap: true` so clients reconcile against an authorized snapshot while preserving unacknowledged local operations.
4. **Canonical Payload Hashing:** `operations.payload_hash` stores a SHA-256 hash of recursively key-sorted JSON so retries with identical `operationId` but mutated payloads are detected immediately.

---

## 4. Verification Evidence (PostgreSQL 17)

Executed from `server/`:
- `npm run migrate` — exited `0`: applied `002_phase2_extended.sql` to existing `fieldsync_dev`.
- `npm run migrate:test` — exited `0`: applied `002_phase2_extended.sql` to existing `fieldsync_test`.
- `npm run seed` — exited `0`: idempotently seeded Phase 2 checklist items and baseline note on existing sample job.
- `npm test` (`vitest run`) — exited `0`: **2 test files passed, 19/19 tests passed (`16.52s`)**:
  - `tests/phase2.integration.test.js` (**7/7 passed**): fresh database migration (`001` + `002`) + idempotency + `002_phase2_extended_down.sql` rollback + re-migration; `operations` unique `operation_id` & canonical `payload_hash` mismatch detection + `conflicts` + `attachments` constraints; `field_history` non-overlapping field proof + per-item checklist versioning + append-only `clientNoteId` notes; concurrent `expectedVersion` race (`1` wins, `1` gets `409`); overlapping concurrent transactions commit-safe `change_feed` ordering with zero gaps; worker assignment scoping, `ACCESS_REVOKED`, tombstones, and retention floor `requiresRebootstrap`; full transaction rollback when `change_feed` write fails.
  - `tests/phase1.integration.test.js` (**12/12 passed**): full Phase 1 Supertest regression suite passed against the extended schema.

---

## 5. Limitations & Next Steps

- **Limitations:** `sync_cursor_state` single-row serialization limits concurrent write throughput to sequential cursor increments at commit time—pragmatic and deadlock-safe (when acquired after entity locks) for MVP, replaceable later with transaction-ID snapshots (`xid8`) if high write concurrency is needed. No HTTP `/api/sync`, `/api/conflicts`, or client IndexedDB code exists yet.
- **Next Phase:** **Phase 3 — Frontend Foundation & Local Persistence** (React PWA + Vite + Tailwind + IndexedDB/Dexie local snapshots & offline job access).
