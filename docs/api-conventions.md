# FieldSync — API & Naming Conventions

> **Phase 0 Design Document — PLANNED / NOT IMPLEMENTED**
>
> **Status:** None of the endpoints or schemas below exist in code yet. They define the preliminary REST contract to be implemented incrementally in Phases 1, 2, 5, 6, and 7.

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

## 2. Planned Endpoints Catalog (Not Implemented)

### 2.1 Health & Diagnostics (Planned: Phase 1)
| Method | Path | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Public | Lightweight server + DB reachability probe (used by client sync engine before assuming connectivity). |

### 2.2 Authentication & Users (Planned: Phase 1)
| Method | Path | Auth / Role | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/login` | Public | Authenticate user and issue session cookie / token. |
| `POST` | `/api/auth/logout` | Authenticated | Invalidate current session / refresh token. |
| `POST` | `/api/auth/register` | `ADMIN` only *(restricted)* | Create user account and assign role (`ADMIN`, `SUPERVISOR`, `FIELD_WORKER`). Public self-registration is disabled by default. |
| `GET` | `/api/auth/me` | Authenticated | Return current authenticated user profile and role. |

### 2.3 Jobs & Assignments (Planned: Phase 1–2)
| Method | Path | Auth / Role | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/jobs` | Authenticated | List jobs (all for `ADMIN`/`SUPERVISOR`; assigned-only for `FIELD_WORKER`). Supports pagination (`limit`, `cursor`/`page`) and filtering (`status`, `priority`). Used for initial authorized bootstrap. |
| `GET` | `/api/jobs/:id` | Assigned / `SUPERVISOR` / `ADMIN` | Fetch full canonical job snapshot including checklist items, notes, assignments, and verified attachment metadata. |
| `POST` | `/api/jobs` | `ADMIN`, `SUPERVISOR` | Create a new inspection/maintenance job (`status: CREATED`, `version: 1`). |
| `PATCH` | `/api/jobs/:id` | Role-scoped | Direct online update (validates `version` for optimistic concurrency; offline client edits go through `POST /api/sync`). |
| `DELETE` | `/api/jobs/:id` | `ADMIN`, `SUPERVISOR` | Soft-delete job by setting `deleted_at` tombstone, incrementing `version`, and emitting a `TOMBSTONE` to `change_feed`. |
| `PATCH` | `/api/jobs/:id/assign` | `ADMIN`, `SUPERVISOR` | Assign or unassign field workers in `job_assignments`; updates job status from `CREATED` -> `ASSIGNED` when first worker is assigned. |

### 2.4 Synchronization (Planned: Phase 5)
| Method | Path | Auth / Role | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/sync` | Authenticated | Push a batch of targeted client operations. Validates each operation transactionally, enforces `operationId` idempotency, detects conflicts, and returns per-operation outcomes (`APPLIED`, `CONFLICT`, `REJECTED_PERMANENT`). |
| `GET` | `/api/sync/changes` | Authenticated | Pull incremental server changes committed after `?cursor=<seq>` scoped to jobs the user is authorized to view, returning `changes[]` and `nextCursor`. |

### 2.5 Conflict Review & Resolution (Planned: Phase 6)
| Method | Path | Auth / Role | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/conflicts` | `ADMIN`, `SUPERVISOR` (or scoped summary for worker) | List conflicts (`status=OPEN\|UNDER_REVIEW\|RESOLVED`) with `baseData`, `serverData`, `incomingData`, and involved users. |
| `POST` | `/api/conflicts/:id/resolve` | `ADMIN`, `SUPERVISOR` | Record resolution (`ACCEPT_SERVER`, `ACCEPT_INCOMING`, `MERGE_SELECTED`, `MANUAL_OVERRIDE`), update entity version, emit `change_feed`, and log to `audit_logs`. |

### 2.6 Attachments (Planned: Phase 7 — Design TBD)
Attachment endpoints will be finalized in Phase 7 alongside the object-storage adapter decision:
- Planned capabilities:
  - `POST /api/jobs/:id/attachments/init` (or `POST /api/attachments/presign`) — Validate MIME/size/checksum and create `PENDING_UPLOAD` metadata row or issue pre-signed upload target.
  - `POST /api/attachments/:id/confirm` — Verify object exists in storage with matching `checksumSha256` and size before marking `VERIFIED`.
  - `GET /api/attachments/:id/download` — Authorized download / signed URL redirect.

---

## 3. Open Decisions

1. **Direct REST `PATCH /api/jobs/:id` vs. Sync-Only Mutations:** Confirm in Phase 1/5 whether Supervisor web edits go through `PATCH /api/jobs/:id` (with `If-Match` / `version` check) or also funnel through `POST /api/sync` for unified `operations` + `field_history` tracking.
2. **Bootstrap Endpoint Separation:** Decide in Phase 5 whether `GET /api/jobs` handles initial offline cache bootstrap or if a dedicated `GET /api/sync/bootstrap` endpoint returns jobs + checklist items + notes + initial `syncCursor` in one consistent snapshot transaction.
3. **Pagination Style for `GET /api/jobs`:** Standardize offset (`page`/`limit`) vs. keyset cursor pagination before Phase 1.
