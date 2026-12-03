# FieldSync — API & Naming Conventions

> **Phase 9 Update** — Health, Auth & Admin User Management (`/api/auth/users*`), Core Job, Bidirectional Sync, Conflict Review & Resolution, and Reliable Attachments endpoints below are **implemented**.

---

## 1. General Conventions

### 1.1 Naming Style
- **URL Paths:** Lowercase kebab-case plural nouns under `/api/...` (e.g., `/api/jobs`, `/api/sync/changes`).
- **JSON Request / Response Fields:** `camelCase` (e.g., `operationId`, `baseVersion`, `equipmentId`, `createdAt`).
- **PostgreSQL Tables & Columns:** `snake_case` (e.g., `operation_id`, `base_version`, `equipment_id`, `created_at`). The server repository/service layer maps explicitly between DB rows and JSON DTOs.
- **Enums:** `UPPER_SNAKE_CASE` strings (e.g., `IN_PROGRESS`, `FIELD_WORKER`, `PENDING_SYNC`, `CONFLICT_DETECTED`).
- **Timestamps:** ISO-8601 UTC strings (`YYYY-MM-DDTHH:mm:ss.sssZ`).
- **IDs:** UUID v4 strings (`uuid`).

### 1.2 Standard HTTP Status Codes
- `200 OK` — Successful read, update, sync batch evaluation (even when individual operations in the batch return `CONFLICT` or `REJECTED_PERMANENT` outcomes), or conflict resolution.
- `201 Created` — Resource created (`POST /api/jobs`, `POST /api/auth/register`).
- `204 No Content` — Successful logout or action returning no body.
- `400 Bad Request` / `422 Unprocessable Entity` — Validation error or invalid state transition (non-retryable).
- `401 Unauthorized` — Missing, expired, or revoked authentication (triggers client re-auth pause).
- `403 Forbidden` — Authenticated user lacks required role or job assignment (non-retryable).
- `404 Not Found` — Target resource does not exist.
- `409 Conflict` — Direct online REST conflict (e.g., email already registered, or direct online `PATCH` version mismatch).
- `429 Too Many Requests` — Rate limit exceeded (client honors `Retry-After` header).
- `500` / `503` — Server/database transient error (retryable by sync engine).

### 1.3 Standard Error Envelope
All non-2xx API responses share one predictable JSON structure:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid job status transition from COMPLETED to IN_PROGRESS.",
    "retryable": false,
    "requestId": "req-9a8b7c6d",
    "details": [
      {
        "field": "status",
        "issue": "Only supervisors or admins may reopen a completed job."
      }
    ]
  }
}
```

---

## 2. Endpoints Catalog

### 2.1 Health & Diagnostics (Implemented: Phase 1)
| Method | Path | Auth | Status Codes | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Public | `200` | Lightweight process liveness check. |
| `GET` | `/api/ready` | Public | `200`, `503` | Database readiness probe (`SELECT 1` against PostgreSQL). |

### 2.2 Authentication & Users (Implemented: Phase 1)
All cookie-authenticated mutating requests (`POST`, `PATCH`, `DELETE`, except `/api/auth/login`) require `X-CSRF-Token` matching the `fieldsync_csrf` cookie and the CSRF claim inside the `HttpOnly` `fieldsync_auth` JWT cookie.

| Method | Path | Auth / Role | Status Codes | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/login` | Public (rate-limited) | `200`, `400`, `401`, `429` | Authenticate user and set `fieldsync_auth` (`HttpOnly`) + `fieldsync_csrf` cookies. |
| `POST` | `/api/auth/logout` | Authenticated + CSRF | `204`, `401`, `403` | Clear auth and CSRF cookies. |
| `POST` | `/api/auth/register` | `ADMIN` only + CSRF | `201`, `400`, `401`, `403`, `409` | Create user account and assign role (`ADMIN`, `SUPERVISOR`, `FIELD_WORKER`). |
| `GET` | `/api/auth/me` | Authenticated | `200`, `401` | Return current authenticated user profile and role. |
| `GET` | `/api/auth/users` | `ADMIN`, `SUPERVISOR` | `200`, `401`, `403` | List accounts (`ADMIN` sees all users with optional `?role=`; `SUPERVISOR` sees active `FIELD_WORKER` accounts for job assignment). |
| `PATCH` | `/api/auth/users/:id` | `ADMIN` only + CSRF | `200`, `400`, `401`, `403`, `404` | Update user `role` or `isActive` status inside a PostgreSQL transaction with `USER_UPDATED` audit logging (forbids self-deactivation). |

### 2.3 Jobs & Assignments (Implemented: Phase 1)
| Method | Path | Auth / Role | Status Codes | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/jobs` | Authenticated | `200`, `400`, `401` | List active jobs (all for `ADMIN`/`SUPERVISOR`; assigned-only for `FIELD_WORKER`). Supports `status`, `priority`, `limit`, `offset`. |
| `GET` | `/api/jobs/:id` | Assigned / `SUPERVISOR` / `ADMIN` | `200`, `400`, `401`, `403`, `404` | Fetch job with active assignees. |
| `POST` | `/api/jobs` | `ADMIN`, `SUPERVISOR` + CSRF | `201`, `400`, `401`, `403` | Create a new job (`status: CREATED`, `version: 1`). |
| `PATCH` | `/api/jobs/:id` | Role-scoped + CSRF | `200`, `400`, `401`, `403`, `404`, `409`, `422` | Optimistic-versioned update (`expectedVersion` required). Workers may only transition `status` (`ASSIGNED -> IN_PROGRESS -> COMPLETED`). |
| `DELETE` | `/api/jobs/:id` | `ADMIN`, `SUPERVISOR` + CSRF | `200`, `400`, `401`, `403`, `404`, `409` | Soft-delete job (`expectedVersion` required via body, query, or `If-Match`), deactivate assignments, increment `version`, log audit. |
| `PATCH` | `/api/jobs/:id/assign` | `ADMIN`, `SUPERVISOR` + CSRF | `200`, `400`, `401`, `403`, `404`, `409`, `422` | Replace active `FIELD_WORKER` assignees (`expectedVersion` required); transitions `CREATED <-> ASSIGNED`. |

---

## 3. Phase 1 Request / Response Examples

### `POST /api/auth/login` -> `200 OK`
```json
// Request
{ "email": "supervisor@fieldsync.local", "password": "********" }

// Response (sets HttpOnly fieldsync_auth and fieldsync_csrf cookies)
{
  "user": {
    "id": "c5cbaace-b192-4a47-9de5-04d50230fb23",
    "name": "Lead Supervisor",
    "email": "supervisor@fieldsync.local",
    "role": "SUPERVISOR",
    "isActive": true,
    "createdAt": "2026-12-03T10:15:00.000Z"
  },
  "csrfToken": "a1b2c3..."
}
```

### `POST /api/jobs` -> `201 Created`
```json
// Request (with Cookie + X-CSRF-Token)
{
  "title": "Pump Seal Inspection",
  "description": "Check thermal drift and seals",
  "equipmentId": "EQ-PMP-01",
  "location": "Station 2",
  "priority": "HIGH"
}

// Response
{
  "job": {
    "id": "97867749-bfb8-42b9-bb2f-515e67e611c5",
    "title": "Pump Seal Inspection",
    "description": "Check thermal drift and seals",
    "equipmentId": "EQ-PMP-01",
    "location": "Station 2",
    "priority": "HIGH",
    "status": "CREATED",
    "dueDate": null,
    "version": 1,
    "createdBy": "c5cbaace-b192-4a47-9de5-04d50230fb23",
    "createdAt": "2026-12-03T10:16:00.000Z",
    "updatedAt": "2026-12-03T10:16:00.000Z",
    "deletedAt": null,
    "deletedBy": null,
    "assignees": []
  }
}
```

### `PATCH /api/jobs/:id/assign` -> `200 OK`
```json
// Request
{
  "expectedVersion": 1,
  "assigneeIds": ["3b4e0df9-f785-4ebd-a317-896d72f70304"]
}
```

### `PATCH /api/jobs/:id` -> `200 OK` / `409 Conflict`
```json
// Request
{
  "expectedVersion": 2,
  "status": "IN_PROGRESS"
}

// 409 Stale Version Response
{
  "error": {
    "code": "VERSION_CONFLICT",
    "message": "Version mismatch: expected 2, current server version is 3.",
    "retryable": false,
    "requestId": "req-7c3b1a2d-...",
    "details": [{ "field": "expectedVersion", "expectedVersion": 2, "currentVersion": 3 }]
  }
}
```

### `DELETE /api/jobs/:id` -> `200 OK`
```json
// Request
{ "expectedVersion": 3 }

// Response
{
  "deleted": true,
  "jobId": "97867749-bfb8-42b9-bb2f-515e67e611c5",
  "version": 4,
  "deletedAt": "2026-12-03T10:18:00.000Z"
}
```

### 2.4 Synchronization (Implemented: Phase 5)
| Method | Path | Auth / Role | Status Codes | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/sync/push` *(alias `/api/sync`)* | Authenticated + CSRF | `200`, `400`, `401`, `403`, `500` | Push bounded batch (`1..25` operations). Claims unique `operationId` transactionally via advisory lock + unique constraint, validates actor & payload hash, applies shared domain mutation or creates conservative conflict, and returns per-operation outcomes (`APPLIED`, `CONFLICT`, `REJECTED_PERMANENT`). |
| `GET` | `/api/sync/pull` *(alias `/api/sync/changes`)* | Authenticated | `200`, `400`, `401` | Pull paginated (`1..100`) authorized `change_feed` events after `?cursor=<seq>`, hydrated `snapshots`, `resolvedOperations`, `nextCursor`, `hasMore`, and `requiresRebootstrap`. |
| `GET` | `/api/sync/bootstrap` | Authenticated | `200`, `401` | Consistent `REPEATABLE READ` snapshot of authorized jobs + `syncCursor` + `minRetainedSeq`. |

### 2.5 Conflict Review & Resolution (Implemented: Phase 6)
| Method | Path | Auth / Role | Status Codes | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/conflicts` | `ADMIN`, `SUPERVISOR` | `200`, `400`, `401`, `403` | List conflicts filtered by `status` (`OPEN\|UNDER_REVIEW\|RESOLVED`, default `OPEN`) and optional `jobId`, with three-way `baseData`, `serverData`, and `incomingData`. |
| `GET` | `/api/conflicts/:id` | `ADMIN`, `SUPERVISOR` | `200`, `400`, `401`, `403`, `404` | Retrieve full three-way detail for a single conflict record. |
| `POST` | `/api/conflicts/:id/resolve` | `ADMIN`, `SUPERVISOR` + CSRF | `200`, `400`, `401`, `403`, `404`, `409`, `422` | Resolve an open conflict via `ACCEPT_SERVER`, `ACCEPT_INCOMING`, `MERGE_SELECTED`, or `MANUAL_OVERRIDE`. Requires `expectedServerVersion` (returns `409 STALE_RESOLUTION_VERSION` on mismatch) and stable `resolutionOperationId` (idempotent replay, advisory-locked concurrency, forbids `DELETE_CONFLICT` resurrection with `422`), writes `CONFLICT_RESOLVED` audit log & `change_feed`, and leaves the original `operations` receipt immutable. |

### 2.6 Attachments (Implemented: Phase 7)
| Method | Path | Auth / Role | Status Codes | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/attachments/initiate` | Assigned / `SUPERVISOR` / `ADMIN` + CSRF | `200`, `400`, `401`, `403`, `404`, `409` | Idempotently register pending attachment metadata (`attachmentId`, `operationId`, `jobId`, `fileName`, `mimeType`, `fileSize`, `checksumSha256`) and return private upload path (`PUT /api/attachments/:id/upload`). Rejects unsupported types, oversize files (`> ATTACHMENT_MAX_BYTES`), unassigned workers, and deleted jobs (`409 JOB_DELETED`). |
| `PUT` | `/api/attachments/:id/upload` | Uploader / `SUPERVISOR` / `ADMIN` + CSRF | `200`, `400`, `401`, `403`, `404`, `409`, `413` | Accept raw binary bytes, verify magic-byte file content, byte length, and SHA-256 checksum, and store object privately via `objectStorageAdapter` (`local` or `s3`). Does **not** mark `VERIFIED`. |
| `POST` | `/api/attachments/:id/finalize` | Uploader / `SUPERVISOR` / `ADMIN` + CSRF | `200`, `400`, `401`, `403`, `404`, `409` | Verify object presence/size/checksum in storage and atomically commit `VERIFIED` attachment status, `operations` receipt (`operationId`), `field_history`, `audit_logs`, and `change_feed` (`UPSERT`). Replay-idempotent per `operationId`. |
| `GET` | `/api/attachments/:id/status` | Assigned / `SUPERVISOR` / `ADMIN` | `200`, `400`, `401`, `403`, `404`, `409` | Authoritative upload status + `objectExists` / `canFinalize` for crash & lost-response recovery. |
| `GET` | `/api/attachments/:id/download` | Assigned / `SUPERVISOR` / `ADMIN` | `200`, `400`, `401`, `403`, `404`, `409` | Authorized download of `VERIFIED` attachment from private storage with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`. |
| `GET` | `/api/attachments/job/:jobId` | Assigned / `SUPERVISOR` / `ADMIN` | `200`, `400`, `401`, `403`, `404`, `409` | List verified attachments on a job. |
| `POST` | `/api/attachments/reconcile` | `ADMIN`, `SUPERVISOR` + CSRF | `200`, `400`, `401`, `403` | Scan stale unverified / deleted-job rows and orphaned storage keys, deleting unverified objects cleanly. |

---

## 3. Open Decisions

1. **Direct REST `PATCH /api/jobs/:id` vs. Sync-Only Mutations (Resolved in Phase 5):** Both direct REST mutations and `POST /api/sync/push` route through shared transactional domain services (`jobService`, `checklistService`, `noteService`) ensuring identical RBAC, version checks, `field_history`, `audit_logs`, and `change_feed` emissions.
2. **Bootstrap Endpoint Separation (Resolved in Phase 5):** Dedicated `GET /api/sync/bootstrap` returns authorized jobs + `syncCursor` + `minRetainedSeq` inside a single `REPEATABLE READ` PostgreSQL snapshot transaction.
3. **Pagination Style (Resolved):** `GET /api/jobs` uses `limit`/`offset` for initial lists; `GET /api/sync/pull` uses monotonic `cursor` (`change_feed.seq`) + `limit` + `hasMore`.
