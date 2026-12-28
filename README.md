# FieldSync

**Offline-first field operations platform for equipment inspection and maintenance jobs, engineered around durable local persistence, idempotent synchronization, version-based concurrency control, and explicit conflict resolution.**

> **Current Status:** Phase 10 Complete — Full-stack offline-first PWA, containerized local stack (`Docker` / `Nginx` / `PostgreSQL 17`), `@aws-sdk/client-s3` Supabase Storage support, Vite/React frontend + Render/Neon/Supabase production topology, Vitest `5.1.2` / Zod `4.6.7` security remediation, and gated GitHub Actions CI/CD pipeline verified locally.

[![FieldSync CI](https://github.com/Vivek009-hub/Field-Sync/actions/workflows/ci.yml/badge.svg)](https://github.com/Vivek009-hub/Field-Sync/actions/workflows/ci.yml)

---

## Core Problem

Field technicians and inspection teams frequently work in environments with weak, intermittent, or absent internet connectivity. Conventional web applications fail under these conditions:
- Offline edits fail to save or are lost on page refresh/browser restart.
- Retrying failed network requests causes duplicate operations and corrupted state.
- Concurrent edits from multiple devices silently overwrite each other (universal Last-Write-Wins).
- Interrupted attachment uploads appear complete or leave orphaned metadata.
- Users lack visibility into what is pending, failed, conflicted, or safely persisted on the server.

FieldSync treats offline operation and synchronization reliability as first-class distributed systems problems rather than afterthoughts.

---

## Key Engineering Goals

1. **Local Data Durability** — Offline edits and pending operations persist in IndexedDB across refreshes and browser restarts via atomic local projection + operation queue writes.
2. **Reliable Bidirectional Synchronization** — Controlled batch push and commit-safe cursor pull with bounded exponential backoff + jitter and multi-tab sync locking.
3. **Idempotent Operation Processing** — At-least-once request delivery paired with transactional server idempotency (`operationId`) yields effectively-once application without duplicate side effects.
4. **Concurrent Edit Detection** — Optimistic version checks (`baseVersion`), per-entity ordering, and field-level history prevent silent overwrites.
5. **Explicit Conflict Resolution** — Field-specific policies distinguish safe merges from conflicts requiring supervisor review and audit logging.
6. **Failure Recovery** — Graceful recovery across dropped batches, lost server responses, server outages, clock skew, deletions, and interrupted attachment uploads.
7. **Sync State Transparency** — Clear separation between business job lifecycle and synchronization status so workers always know what is pending, synced, failed, or conflicted.

---

## Focused MVP Workflow

FieldSync is intentionally scoped to **one workflow: equipment inspection and maintenance jobs**.

1. **Admin** creates user accounts and assigns roles (`ADMIN`, `SUPERVISOR`, `FIELD_WORKER`).
2. **Supervisor** creates an equipment inspection/maintenance job and assigns one or more field workers.
3. **Field Worker** signs in while online and bootstraps/caches assigned jobs locally.
4. Client persists canonical job snapshots and supporting inspection data in **IndexedDB** (scoped to the signed-in account).
5. While offline, the **Field Worker** updates permitted fields, completes checklist items, adds inspection notes, and queues attachments.
6. Every local edit atomically updates the local IndexedDB projection and appends an immutable operation record to the durable queue.
7. Upon reconnection (verified by server reachability, not just `navigator.onLine`), the client acquires a multi-tab sync lock and pushes queued batches while pulling server changes via a commit-safe cursor.
8. The **Server** validates auth, permissions, payload, and `operationId` idempotency, checks `baseVersion`/dependencies, commits accepted updates + operation records + change feed + audit logs transactionally, and returns per-operation outcomes.
9. The **Client** updates local operation status and canonical snapshots **only after authoritative server acknowledgement**.
10. **Supervisor** reviews detected conflicts with full context (base/server/incoming values, users, timestamps, reasons) and records a resolution into the immutable audit trail.

*(See [docs/architecture.md](docs/architecture.md) for explicit non-goals and boundaries.)*

---

## Technology Stack

| Layer | Stack | Notes / Rationale |
| :--- | :--- | :--- |
| **Frontend** | React, JavaScript / JSX, Vite, Tailwind CSS, PWA | Plain JS/JSX (no TypeScript/TSX) to keep solo iteration fast and focused on sync reliability. |
| **Client Persistence** | IndexedDB (`Dexie.js`), Service Worker | Durable local snapshots, operation queue, and attachment blobs; Service Worker caches app shell only. |
| **Backend** | Node.js, Express.js, REST API | Pragmatic single-service API with repository/data-access isolation and Zod `4.6.7` validation. |
| **Authentication** | HttpOnly JWT cookie + CSRF token | Signed HS256 JWT in `HttpOnly` cookie + `X-CSRF-Token` double-submit/JWT-bound check (implemented in Phase 1). |
| **Database** | PostgreSQL with SQL migrations (no Prisma) | Explicit SQL transactions for atomic idempotency, locking, and change-cursor guarantees. |
| **File Storage** | Local disk / S3-compatible object storage (`@aws-sdk/client-s3`) | Metadata stored in PostgreSQL; binaries stored privately on local disk (dev/Docker) or Supabase Storage via S3 API (cloud). |
| **Testing** | Vitest `5.1.2`, React Testing Library, Supertest, Playwright + fault simulation | Covers unit, API integration, security validation, and browser offline/failure E2E matrices. |
| **Infrastructure** | Docker, Docker Compose, GitHub Actions, Vercel, Render, Neon | Reproducible local Compose stack, automated 6-job CI gate, and managed cloud deployment. |

---

## Development Phase Roadmap

| Phase | Focus | Status |
| :--- | :--- | :--- |
| **Phase 0** | Project foundation, architecture, data model, sync & conflict specs, repo scaffold | **Completed** |
| **Phase 1** | Backend foundation, minimal SQL migrations, auth, RBAC, core job API | **Completed** |
| **Phase 2** | Extended schema (`job_assignments`, `notes`, `change_feed`), versioning, audit logging | **Completed** |
| **Phase 3** | React PWA shell, IndexedDB local persistence, offline job viewing & local edits | **Completed** |
| **Phase 4** | Persistent operation queue, atomic local writes, immutable sent payloads, multi-tab lock | **Completed** |
| **Phase 5** | Bidirectional sync engine (push/pull), transactional idempotency, conservative conflicts, backoff | **Completed** |
| **Phase 6** | Conflict hardening, field-history safe merges, supervisor conflict resolution UI | **Completed** |
| **Phase 7** | Reliable attachment upload queue, integrity checksums, object storage integration | **Completed** |
| **Phase 8** | Failure simulation suite, chaos/fault-injection testing, reliability metric verification | **Completed** |
| **Phase 9** | Product UI & synchronization transparency (Sync Center, Supervisor dispatch, Admin users, mobile/a11y polish) | **Completed** |
| **Phase 10** | Deployment containers (Docker/Compose/Nginx), GitHub Actions CI (`deploy-gate` + `security-audit`), Vercel/Render/Neon/Supabase docs & dependency remediation | **Completed** |

---

## CI/CD & Production Deployment

[![FieldSync CI](https://github.com/Vivek009-hub/Field-Sync/actions/workflows/ci.yml/badge.svg)](https://github.com/Vivek009-hub/Field-Sync/actions/workflows/ci.yml)

- **CI/CD Pipeline ([.github/workflows/ci.yml](.github/workflows/ci.yml)):** Runs six gated jobs on PRs and pushes to `main`: `server-tests` (against isolated `postgres:17.4-alpine`), `client-tests-and-build` (Vitest + Vite bundle uploaded as `client-dist`), `docker-build` (`./server/Dockerfile` and `./client/Dockerfile`), `security-audit` (`npm audit --audit-level=high` across `server/` and `client/`), `e2e-tests` (Playwright Chromium against migrated/seeded ephemeral Postgres + `client-dist`), and `deploy-gate` (`Release Readiness Gate` requiring all upstream jobs to succeed).
- **Production Architecture:** **Vercel** serves the Vite React PWA and proxies `/api/:path*` same-origin via [client/vercel.json](client/vercel.json) -> **Render** runs the Dockerized Node.js/Express API (`After CI Checks Pass` auto-deploy policy) -> **Neon PostgreSQL 17** hosts transactional schema migrations (`001`–`004`) -> **Supabase Storage** (`STORAGE_PROVIDER=s3`, `@aws-sdk/client-s3`) holds private attachment objects.
- **Deployment Progress Through Phase 10:** Phases 0–10 core application, SQL migrations (`001`–`004`), Dockerfiles/Compose, GitHub Actions CI, Supabase S3 SDK migration, and Vitest `5.1.2` / Zod `4.6.7` security remediation are complete and verified locally. Live cloud smoke testing with production credentials and external platform dashboard verification remain operational steps documented in the CI/CD runbook.
- **Full Guide:** See **[docs/CI-CD.md](docs/CI-CD.md)** for the full CI/CD architecture diagram, branching & squash-merge workflow, deployment safeguards (including independent Vercel trigger behavior), smoke test checklist, and rollback procedures.

---

## Quickstart

### Option A — Local Development (PostgreSQL 17 + Node.js 22)
Prerequisites verified locally: **Node.js `v22.14.0`**, **npm `11.4.2`**, **PostgreSQL 17** (`fieldsync_dev` & `fieldsync_test`).

1. Configure backend environment (`cp server/.env.example server/.env`) with `DATABASE_URL`, `TEST_DATABASE_URL`, strong 32+ char `JWT_SECRET`, and `DEV_SEED_PASSWORD`.
2. Migrate and seed the database:
   ```bash
   cd server
   npm ci
   npm run migrate
   npm run migrate:test
   npm run seed
   npm start
   ```
3. Build or run the React PWA frontend:
   ```bash
   cd client
   npm ci
   npm run build
   npm run preview -- --host 127.0.0.1 --port 4173
   ```

### Option B — Docker Compose (Production-Style Local Stack)
1. Copy `.env.docker.example` to `.env` and set strong `POSTGRES_PASSWORD` and `JWT_SECRET`.
2. Run database migrations explicitly and start services:
   ```bash
   docker compose up -d postgres
   docker compose run --rm migrate
   docker compose up -d --build api web
   ```
   *(Optional S3-compatible MinIO test object store: `docker compose --profile s3 up -d`.)*

---

## Core Architecture, Sync & Conflict Summary

- **Architecture & ERD:** Modular monolith (React + Dexie/IndexedDB PWA -> Express REST + Parameterized PostgreSQL 17 + Private Object Storage). See [docs/architecture.md](docs/architecture.md) and the full Mermaid ERD in [docs/database-design.md](docs/database-design.md).
- **Bidirectional Sync (`POST /api/sync/push`, `GET /api/sync/pull`, `GET /api/sync/bootstrap`):** Every local change writes atomically to `jobProjections` + immutable `operations` (`PENDING` -> `IN_FLIGHT` -> `ACKNOWLEDGED` / `RETRY_WAIT` / `CONFLICT` / `FAILED` / `BLOCKED`) in IndexedDB (`fieldsync_db_<userId>`). Server claims each `operationId` under PostgreSQL advisory lock + `UNIQUE (operation_id)` constraint, returning stored prior outcomes on duplicate delivery. See [docs/sync-protocol.md](docs/sync-protocol.md) and [docs/api-conventions.md](docs/api-conventions.md).
- **Conflict Strategy (No Universal LWW):** Uses `baseVersion` + `field_history` + state-machine checks. Disjoint edits (`priority` vs `status`, independent checklist items, append-only notes) merge cleanly when history proves no overlap; competing edits, invalid transitions, missing history, or deleted jobs (`DELETE_CONFLICT`) surface for Supervisor three-way review (`GET /api/conflicts`, `POST /api/conflicts/:id/resolve`) with `CONFLICT_RESOLVED` audit logs. See [docs/conflict-strategy.md](docs/conflict-strategy.md).
- **Reliable Attachments (`/api/attachments/*`):** Captures offline Blobs + SHA-256 checksums in IndexedDB (`QuotaExceededError` rolls back atomically), uses `initiate -> upload -> finalize` with server magic-byte inspection (`JPEG`/`PNG`/`WebP`/`PDF`/`TXT`, `<= 10 MB`), crash recovery (`/status`), orphan cleanup (`/reconcile`), and pluggable private storage (`local` disk default for dev/Docker, or `@aws-sdk/client-s3` for Supabase Storage in cloud deployments).

---

## Verified Reliability Metrics & Known Limitations

| Workload & Environment | Measured Result | Invariants Verified |
| :--- | :--- | :--- |
| **PostgreSQL 17 Server Chaos** (`N = 50` seeded ops, `seed: 20261203`, `503`/`429` + duplicate replay) | Drain: `540.18–746.84 ms` (`66.95–92.56 ops/s`), Batch `p50: 187.32–239.68 ms` | `0` duplicate side effects, `0` lost acknowledged ops, contiguous `change_feed.seq` |
| **Client IDB Latency & Drain** (`N = 50` offline notes, `Node + jsdom + fake-indexeddb`) | Local edit `p50: 41.98 ms`, `p95: 59.58 ms`; Drain (`25`/batch): `2792.33 ms` (`17.91 ops/s`, parallel suite load) / `300.31 ms` isolated | `0` duplicate side effects, `0` lost acknowledged ops |
| **Playwright Real Chromium E2E** (Built Vite PWA + Express + PostgreSQL 17) | UI offline edit `[110–136 ms]`, restart recovery drain `752 ms`, `6` notes converged | `0` duplicates, `0` lost ops, `v1 -> v2` SW cache swap verified |

### Explicit Scope, Tested Guarantees & Limitations
- **Tested Locally vs. Unverified Locally:** All unit (`26/26` client, `45/45` server including Zod v4 and mocked S3 adapter coverage), PostgreSQL 17 integration, reliability chaos, 6-spec Playwright Chromium E2E, `npm audit --audit-level=high` (`0` vulnerabilities), and `server`/`client` Docker image builds passed locally. Live Supabase S3 (`npm run test:s3:live`) and live remote Vercel/Render smoke execution are intentionally excluded from automated local test runs to avoid touching production credentials/data.
- **Browser Eviction & Closed-App Constraints:** Non-persistent storage (`Best-Effort`) may be evicted under disk pressure, private windows discard IndexedDB on exit, and PWA background sync does not execute once all browser windows are closed — users should confirm `0 Pending Changes` before clearing browser data.
- **Deferred Attachment Features:** Chunked/resumable multi-part uploads and large videos remain deferred (`10 MB` bounded upload cap).

---

## Documentation & Operations Index

| Document | Purpose |
| :--- | :--- |
| [docs/architecture.md](docs/architecture.md) | System architecture, scope, RBAC matrix, lifecycle vs sync states, security boundaries |
| [docs/database-design.md](docs/database-design.md) | PostgreSQL relational schema, Mermaid ERD, versioning, tombstones, `change_feed` |
| [docs/sync-protocol.md](docs/sync-protocol.md) | Operation envelope, bidirectional push/pull protocol, idempotency, backoff, edge cases |
| [docs/conflict-strategy.md](docs/conflict-strategy.md) | Field-history merges, conflict types, resolution API & audit rules |
| [docs/reliability-scenarios.md](docs/reliability-scenarios.md) | 14-scenario fault matrix & DoD verification status |
| [docs/api-conventions.md](docs/api-conventions.md) | REST endpoints catalog, request/response examples, error envelope |
| [docs/CI-CD.md](docs/CI-CD.md) | CI/CD pipeline, branching policy, Vercel/Render/Neon/Supabase topology, safeguards & rollbacks |
| [docs/deployment.md](docs/deployment.md) | Dockerfiles/Compose, explicit migrations, backup/restore, HTTPS, CSRF, logging runbook |
| [docs/demo-script.md](docs/demo-script.md) | Step-by-step live two-device demo walkthrough |
| [client/README.md](client/README.md) & [server/README.md](server/README.md) | Package-specific commands, storage, and security notes |
| [docs/phase-reports/](docs/phase-reports/) | Phase 0–10 implementation & verification reports |
