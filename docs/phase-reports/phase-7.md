# Phase 7 Completion Report — Reliable Attachment Uploads

## Status: Complete (Stop at Phase 7 Boundary)
All Phase 7 deliverables are implemented and verified against PostgreSQL 17 and real browser Chromium E2E runs. Phase 8 (chaos/fault-injection testing) and Phase 9 (Docker Compose, CI/CD, deployment) were **not** started.

## Changed & Added Files

### Server
- **Migrations:**
  - `server/migrations/004_phase7_attachments.sql` (adds `storage_provider`, `initiated_operation_id`, `failure_reason`, `verified_size`, `verified_checksum_sha256`, `updated_at`, `attachments_initiated_op_id_uk`, `attachments_orphan_scan_idx`)
  - `server/migrations/rollback/004_phase7_attachments_down.sql`
- **Storage & Validation:**
  - `server/src/config/env.js`, `server/.env.example` (`STORAGE_PROVIDER`, `STORAGE_LOCAL_DIR`, `STORAGE_S3_*`, `ATTACHMENT_MAX_BYTES`, `ATTACHMENT_ORPHAN_TTL_MS`)
  - `server/src/storage/objectStorageAdapter.js` (`LocalDiskObjectStorage` with strict `<jobId>/<attachmentId>` path-traversal checks and atomic temp-write/rename; configurable `S3ObjectStorage` SigV4 adapter)
  - `server/src/utils/fileInspection.js` (magic-byte binary inspection for JPEG/PNG/WebP/PDF/UTF-8 text, size bounds, SHA-256 verification, filename sanitization)
- **Domain & API:**
  - `server/src/repositories/attachmentRepo.js`
  - `server/src/services/attachmentService.js` (`initiateUpload`, `uploadBinary`, `finalizeUpload`, `getStatus`, `listForJob`, `downloadAttachment`, `reconcileOrphans`)
  - `server/src/routes/attachmentRoutes.js` (`POST /api/attachments/initiate`, `PUT /api/attachments/:id/upload`, `POST /api/attachments/:id/finalize`, `GET /api/attachments/:id/status`, `GET /api/attachments/:id/download`, `GET /api/attachments/job/:jobId`, `POST /api/attachments/reconcile`)
  - `server/src/repositories/jobRepo.js` (includes `VERIFIED` attachments inside `findAll` & `findById` snapshots)
  - `server/src/app.js` (mounts `/api/attachments`, enables `PUT` & `X-Attachment-Sha256` CORS headers)
- **Tests:**
  - `server/tests/phase7.attachments.integration.test.js`
  - `server/tests/phase2.integration.test.js` (updated fresh-DB migration/rollback coverage through `004`)

### Client
- **Persistence & Validation:**
  - `client/src/db/database.js` (Dexie `version(3)` adds `attachmentBlobs: 'id, jobId'` and extended `attachments` indexes)
  - `client/src/services/attachmentService.js` (size/type limits `10 MB` / JPEG, PNG, WebP, PDF, TXT; SHA-256 checksum; atomic Dexie metadata + Blob write; `QuotaExceededError` rollback & surfacing)
- **Queue, Sync & UI:**
  - `client/src/sync/attachmentQueueRepo.js` (`LOCAL`, `PENDING`, `UPLOADING`, `RETRY_WAIT`, `UPLOADED`, `FAILED`; crash recovery; job operation dependency gating; safe `pruneRetainedBlobs` policy retaining blobs until `UPLOADED` + retention window)
  - `client/src/sync/attachmentSyncManager.js` (`processPendingAttachments` querying `/status` first to recover interrupted uploads & lost finalize responses without false `UPLOADED` state)
  - `client/src/sync/httpSyncTransport.js`, `client/src/sync/syncEngine.js`, `client/src/db/projectionReplay.js`, `client/src/hooks/useFieldSyncDb.js`
  - `client/src/features/attachments/AttachmentSection.jsx`, `client/src/features/jobs/JobDetail.jsx`, `client/src/App.jsx`
- **Tests:**
  - `client/tests/attachments.test.js`
  - `client/tests/e2e/attachments.spec.js`, `client/tests/e2e/offline-persistence.spec.js`

### Documentation
- Updated `README.md`, `client/README.md`, `server/README.md`, `docs/api-conventions.md`, `docs/database-design.md`, and `.gitignore`.

## Migrations & Verification Results

- **Migrations:**
  - `cd server && npm run migrate` -> executed `004_phase7_attachments.sql` cleanly (exit `0`).
  - `cd server && npm run migrate:test` -> executed `004_phase7_attachments.sql` cleanly (exit `0`).
- **Server Integration Suite (`cd server && npm test` against `TEST_DATABASE_URL`):** **5/5 files passed, 30/30 tests passed**:
  - `tests/phase1.integration.test.js`: 12 passed
  - `tests/phase2.integration.test.js`: 7 passed
  - `tests/phase5.sync.integration.test.js`: 5 passed
  - `tests/phase6.conflicts.integration.test.js`: 3 passed
  - `tests/phase7.attachments.integration.test.js`: 3 passed
- **Client Unit Suite (`cd client && npm test`):** **5/5 files passed, 20/20 tests passed**:
  - `tests/localPersistence.test.js`: 5 passed
  - `tests/operationQueue.test.js`: 6 passed
  - `tests/syncEngine.test.js`: 3 passed
  - `tests/conflicts.test.js`: 2 passed
  - `tests/attachments.test.js`: 4 passed
- **Client Production Build (`cd client && npm run build`):** Built cleanly in `5.93s` (`54 modules transformed`, exit `0`).
- **Playwright Full-Stack E2E (`cd client && npm run test:e2e`):** **3/3 passed (30.2s)**:
  - `tests/e2e/attachments.spec.js`: passed (4.1s)
  - `tests/e2e/offline-persistence.spec.js`: passed (5.6s)
  - `tests/e2e/sync-engine.spec.js`: passed (6.2s)

## Architecture Decisions & Remaining Risks
- **Two-Phase Commit vs. Non-Atomic Object Storage:** Separating `PUT /api/attachments/:id/upload` (object staging + magic-byte/size/SHA-256 validation) from `POST /api/attachments/:id/finalize` (re-verifies stored object and commits PostgreSQL `VERIFIED` + `operations` + `field_history` + `audit_logs` + `change_feed`) prevents false `UPLOADED` states if the database transaction fails after object upload. Staged orphans and stale incomplete uploads are cleaned via `/api/attachments/reconcile`.
- **Blob Retention Window:** Local IndexedDB blobs are never removed until server verification (`UPLOADED`) is persisted and the configured retention window expires (`pruneRetainedBlobs`).
- **Deferred Scope / Limitations:** Chunked/resumable multi-part uploads and large video payloads remain deferred (attachments are bounded at `ATTACHMENT_MAX_BYTES`, default 10 MB). Production `S3ObjectStorage` (`STORAGE_PROVIDER=s3`) implements AWS SigV4 signed requests via configuration, while integration and E2E verification exercised the local private disk provider (`STORAGE_PROVIDER=local`); S3 bucket testing against an S3-compatible server remains a deployment verification item.
