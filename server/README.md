# FieldSync Server (`server/`)

> **Status: Phase 9 Implemented** — Express.js REST API, Phase 1–7 PostgreSQL schema (`001`–`004`), HttpOnly JWT + CSRF auth, Admin user/role management (`GET /api/auth/users`, `PATCH /api/auth/users/:id`) + active-worker directory for Supervisors, RBAC + assignment isolation, optimistic versioning, field-change history merges, soft-delete tombstones, bidirectional sync, Supervisor conflict resolution (`/api/conflicts`), reliable private attachment uploads (`/api/attachments`), and a test/dev-only deterministic fault-injection harness (`ENABLE_FAULT_INJECTION`, explicitly blocked in `NODE_ENV=production`).
> **Deferred:** Docker Compose / CI/CD deployment is not started.

---

## Local PostgreSQL Setup

1. Ensure PostgreSQL 17+ is running locally (default port `5432`).
2. Create isolated development and test databases:
   ```sql
   CREATE DATABASE fieldsync_dev;
   CREATE DATABASE fieldsync_test;
   ```
3. Copy `server/.env.example` to `server/.env` and configure:
   - `DATABASE_URL` (pointing to `fieldsync_dev`)
   - `TEST_DATABASE_URL` (pointing to `fieldsync_test`)
   - `JWT_SECRET` (strong random 32+ character secret)
   - `DEV_SEED_PASSWORD` (development seed password only; never used in production)
   - *(If your PostgreSQL password contains `@`, URL-encode it as `%40`; the server config also normalizes unencoded `@` automatically.)*

## Commands

Run from `server/`:

```bash
# Install dependencies
npm install

# Run Phase 1–7 SQL migrations on development DB
npm run migrate

# Run Phase 1–7 SQL migrations on isolated test DB
npm run migrate:test

# Seed development accounts + sample job, checklist items & note (NODE_ENV=development only)
npm run seed

# Run all server integration & Phase 8 reliability suites against TEST_DATABASE_URL
npm test
npm run test:reliability

# Opt-in live S3 / Supabase Storage smoke probe (does not run in CI; requires STORAGE_S3_* env vars)
npm run test:s3:live

# Start HTTP server
npm start
```

## Rollback Strategy

- **Production / Shared Environments:** Use **forward-fix migrations** (`003_...sql`) so audit logs, operation receipts, and history are never destructively dropped.
- **Local Dev / Test Only:** A non-production down script exists at `migrations/rollback/002_phase2_extended_down.sql` to revert Phase 2 tables while leaving Phase 1 tables intact.

## Seeded Development Accounts (`NODE_ENV=development` only)

Running `npm run seed` creates/updates:
- `admin@fieldsync.local` (`ADMIN`)
- `supervisor@fieldsync.local` (`SUPERVISOR`)
- `worker1@fieldsync.local` (`FIELD_WORKER`)
- `worker2@fieldsync.local` (`FIELD_WORKER`)

Password is read exclusively from `DEV_SEED_PASSWORD` in `server/.env` (no default production credentials).

## Architecture & Contracts

- App factory (`src/app.js`) is separated from the listening process (`src/server.js`) so Supertest tests run in-process against PostgreSQL.
- All job/assignment mutations execute inside PostgreSQL transactions via `src/services/jobService.js` (`SELECT ... FOR UPDATE`, `version` checks, `audit_logs` inserts).
- See [../docs/api-conventions.md](../docs/api-conventions.md) for request/response examples and status codes.
