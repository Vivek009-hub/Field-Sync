# FieldSync

**Offline-first field operations platform for equipment inspection and maintenance jobs, engineered around durable local persistence, idempotent synchronization, version-based concurrency control, and explicit conflict resolution.**

> **Current Status:** Phase 7 Complete — Reliable offline attachment persistence (`IndexedDB` blobs + SHA-256 checksums), initiate/upload/finalize protocol over a configurable object storage adapter (`local` disk default + configurable `s3` provider), content/size/checksum verification, crash & lost-finalize recovery, orphan cleanup/reconciliation, and authorized private downloads implemented and verified. (Phase 8 chaos/fault-injection testing & Phase 9 Docker/CI/CD deferred.)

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

| Layer | Planned Stack | Notes / Rationale |
| :--- | :--- | :--- |
| **Frontend** | React, JavaScript / JSX, Vite, Tailwind CSS, PWA | Plain JS/JSX (no TypeScript/TSX) to keep solo iteration fast and focused on sync reliability. |
| **Client Persistence** | IndexedDB (`Dexie.js` recommended), Service Worker | Durable local snapshots, operation queue, and attachment blobs; Service Worker caches app shell only. |
| **Backend** | Node.js, Express.js, REST API | Pragmatic single-service API with repository/data-access isolation. |
| **Authentication** | HttpOnly JWT cookie + CSRF token | Signed HS256 JWT in `HttpOnly` cookie + `X-CSRF-Token` double-submit/JWT-bound check (implemented in Phase 1). |
| **Database** | PostgreSQL with SQL migrations (no Prisma) | Explicit SQL transactions for atomic idempotency, locking, and change-cursor guarantees. |
| **File Storage** | Object storage (provider TBD) | Metadata stored in PostgreSQL; binary files in object storage (shortlist in [docs/architecture.md](docs/architecture.md)). |
| **Testing** | Vitest, React Testing Library, Supertest, Playwright + fault simulation | Covers unit, API integration, and browser offline/failure E2E matrices. |
| **Infrastructure** | Docker, Docker Compose, GitHub Actions | Local reproducible Postgres/storage environment and CI checks (deferred to later phases). |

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
| **Phase 8** | Failure simulation suite, chaos/fault-injection testing, reliability metric verification | Planned |
| **Phase 9** | Docker Compose, CI/CD, logging/monitoring, deployment, final walkthrough | Planned |

---

## Documentation Index

| Document | Purpose |
| :--- | :--- |
| [FieldSync_Project_Blueprint.pdf](FieldSync_Project_Blueprint.pdf) | Original project blueprint and problem statement |
| [docs/architecture.md](docs/architecture.md) | System architecture, scope, roles/permissions, job lifecycle vs sync states, security boundaries |
| [docs/database-design.md](docs/database-design.md) | Conceptual relational schema, Mermaid ERD, versioning, tombstones, transactional guarantees |
| [docs/sync-protocol.md](docs/sync-protocol.md) | Operation envelope, bidirectional push/pull protocol, idempotency, backoff, edge cases |
| [docs/conflict-strategy.md](docs/conflict-strategy.md) | Field-level conflict policies, conservative vs safe merge phases, resolution & audit rules |
| [docs/reliability-scenarios.md](docs/reliability-scenarios.md) | Failure test matrix (12+ scenarios), measurable target DoD criteria, metrics |
| [docs/api-conventions.md](docs/api-conventions.md) | Planned REST conventions, error envelope, and unimplemented endpoint catalog |
| [client/README.md](client/README.md) | Placeholder for future React PWA frontend |
| [server/README.md](server/README.md) | Placeholder for future Node.js / Express backend |
| [tests/README.md](tests/README.md) | Placeholder for future unit, integration, sync, and failure-simulation suites |

---

## Setup Prerequisites (For Future Phases)

- **Node.js** (verified locally: `v22.14.0`)
- **npm** (verified locally: `11.4.2`)
- **Git** (verified locally: `2.49.0`)
- **PostgreSQL 17+** (verified locally via `fieldsync_dev` and `fieldsync_test`)
- **Docker / Docker Compose** — deferred to Phase 9 (*note: Docker was not detected in the current local environment*).

See [server/README.md](server/README.md) for local PostgreSQL setup, migration, dev seed, and Supertest commands.
