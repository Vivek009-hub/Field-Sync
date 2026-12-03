# FieldSync Server (`server/`)

> **Status: Phase 1 Implemented** — Express.js REST API, PostgreSQL minimal core schema (`users`, `jobs`, `job_assignments`, `audit_logs`), HttpOnly JWT + CSRF authentication, RBAC + assignment isolation, optimistic versioning, soft deletion, and Supertest integration suite.
> **Deferred:** Phase 2 extended tables, Phase 5 sync endpoints, Phase 6 conflict resolution, and Phase 7 attachments are not implemented yet.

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

# Run Phase 1 SQL migrations on development DB
npm run migrate

# Run Phase 1 SQL migrations on isolated test DB
npm run migrate:test

# Seed development accounts + sample job (refuses to run outside NODE_ENV=development)
npm run seed

# Run Supertest integration tests against TEST_DATABASE_URL
npm test

# Start HTTP server
npm start
```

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
