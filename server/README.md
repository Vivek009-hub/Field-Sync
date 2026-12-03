# FieldSync Server (`server/`)

> **Status: Phase 0 Placeholder — Nothing is implemented yet.**

This directory will house the **Node.js + Express.js REST API** and **PostgreSQL repository/migration layer** (raw SQL migrations, no Prisma).

## Planned Responsibilities (Phases 1–2, 5–7)
- **Phase 1 (Backend Foundation):** Minimal SQL migrations (`users`, `jobs`, `job_assignments`, core `audit_logs`), authentication, RBAC middleware, health check, and core job CRUD/assignment routes.
- **Phase 2 (Extended Schema & Versioning):** Extended migrations (`job_checklist_items`, `notes`, `operations`, `conflicts`, `attachments`, `change_feed`, `field_history`), server-side versioning, tombstones, and audit logging.
- **Phase 5 (Sync Processing):** `POST /api/sync` and `GET /api/sync/changes`, transactional `operationId` idempotency, row-level locking, commit-safe change cursor, and conservative conflict detection.
- **Phase 6 (Conflict Resolution):** `field_history`-backed non-overlapping merge logic and supervisor conflict resolution endpoints (`GET /api/conflicts`, `POST /api/conflicts/:id/resolve`).
- **Phase 7 (Attachments):** Object-storage upload coordination, checksum verification, and attachment metadata lifecycle.

See [docs/database-design.md](../docs/database-design.md) and [docs/api-conventions.md](../docs/api-conventions.md) for specifications.
