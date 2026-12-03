# FieldSync — Database Design

> **Phase 2 Implemented** — Core Phase 1 and Extended Phase 2 tables are now implemented via [001_phase1_core.sql](../server/migrations/001_phase1_core.sql) and [002_phase2_extended.sql](../server/migrations/002_phase2_extended.sql). Sync HTTP endpoints (`POST /api/sync`, `GET /api/sync/changes`) remain deferred to Phase 5.

---

## 1. Conceptual Entity-Relationship Diagram

```mermaid
erDiagram
    USERS ||--o{ JOB_ASSIGNMENTS : "assigned via"
    JOBS ||--o{ JOB_ASSIGNMENTS : "has assignees"
    USERS ||--o{ JOBS : "created_by"
    JOBS ||--o{ JOB_CHECKLIST_ITEMS : "contains"
    JOBS ||--o{ NOTES : "has notes"
    USERS ||--o{ NOTES : "authored_by"
    JOBS ||--o{ ATTACHMENTS : "has attachments"
    USERS ||--o{ ATTACHMENTS : "uploaded_by"
    USERS ||--o{ OPERATIONS : "submitted_by"
    OPERATIONS ||--o| CONFLICTS : "may trigger"
    USERS ||--o{ CONFLICTS : "resolved_by"
    OPERATIONS ||--o{ AUDIT_LOGS : "traced_in"
    USERS ||--o{ AUDIT_LOGS : "actor"
    JOBS ||--o{ FIELD_HISTORY : "tracks field changes"
    OPERATIONS ||--o{ FIELD_HISTORY : "recorded_by"

    USERS {
        uuid id PK
        varchar name
        varchar email UK
        text password_hash
        varchar role
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
    }

    JOBS {
        uuid id PK
        varchar title
        text description
        varchar equipment_id
        varchar equipment_name
        varchar location
        varchar priority
        varchar status
        timestamptz due_date
        integer version
        uuid created_by FK
        timestamptz created_at
        timestamptz updated_at
        timestamptz deleted_at
        uuid deleted_by FK
    }

    JOB_ASSIGNMENTS {
        uuid id PK
        uuid job_id FK
        uuid user_id FK
        uuid assigned_by FK
        boolean is_active
        integer version
        timestamptz assigned_at
        timestamptz unassigned_at
    }

    JOB_CHECKLIST_ITEMS {
        uuid id PK
        uuid job_id FK
        text description
        integer sort_order
        boolean is_completed
        uuid completed_by FK
        timestamptz completed_at
        integer version
        timestamptz updated_at
        timestamptz deleted_at
    }

    NOTES {
        uuid id PK
        uuid job_id FK
        uuid author_id FK
        text body
        uuid client_note_id UK
        integer version
        timestamptz created_at
        timestamptz deleted_at
    }

    OPERATIONS {
        uuid id PK
        uuid operation_id UK
        uuid user_id FK
        varchar device_id
        integer schema_version
        varchar entity_type
        uuid entity_id
        uuid job_id FK
        varchar operation_type
        jsonb payload
        varchar payload_hash
        integer base_version
        integer result_version
        uuid predecessor_operation_id
        varchar status
        jsonb outcome_payload
        timestamptz client_created_at
        timestamptz processed_at
    }

    CONFLICTS {
        uuid id PK
        varchar entity_type
        uuid entity_id
        uuid job_id FK
        uuid operation_id FK
        integer server_version
        integer incoming_version
        varchar conflict_type
        varchar field_name
        text reason
        jsonb base_data
        jsonb server_data
        jsonb incoming_data
        varchar status
        uuid resolved_by FK
        varchar resolution_action
        jsonb resolution_data
        timestamptz created_at
        timestamptz resolved_at
    }

    ATTACHMENTS {
        uuid id PK
        uuid job_id FK
        uuid uploaded_by FK
        uuid operation_id
        varchar file_name
        varchar storage_key
        varchar mime_type
        bigint file_size
        varchar checksum_sha256
        varchar upload_status
        timestamptz created_at
        timestamptz verified_at
        timestamptz deleted_at
    }

    AUDIT_LOGS {
        uuid id PK
        uuid user_id FK
        varchar entity_type
        uuid entity_id
        uuid operation_id FK
        varchar action
        jsonb old_data
        jsonb new_data
        timestamptz created_at
    }

    SYNC_CURSOR_STATE {
        integer id PK
        bigint last_seq
        bigint min_retained_seq
        timestamptz updated_at
    }

    CHANGE_FEED {
        bigint seq PK
        varchar entity_type
        uuid entity_id
        uuid job_id FK
        varchar change_type
        integer new_version
        uuid target_user_id FK
        uuid source_operation_id FK
        timestamptz committed_at
    }

    FIELD_HISTORY {
        uuid id PK
        varchar entity_type
        uuid entity_id
        varchar field_name
        integer from_version
        integer to_version
        jsonb old_value
        jsonb new_value
        uuid changed_by FK
        uuid operation_id FK
        timestamptz changed_at
    }
```

---

## 2. Entity & Attribute Specifications

### 2.1 `users` (Phase 1)
Stores authenticated platform accounts and roles.
- **PK:** `id` (`UUID`)
- **Unique:** `email` (`VARCHAR(255)`, case-insensitive unique index on `LOWER(email)`)
- **Fields:** `name`, `email`, `password_hash`, `role` (`ADMIN` | `SUPERVISOR` | `FIELD_WORKER`), `is_active` (`BOOLEAN`, default `true`), `created_at`, `updated_at`.
- **Note:** Never hard-delete users with historical audit/operation references; deactivate via `is_active = false`.

### 2.2 `jobs` (Phase 1)
Primary equipment inspection/maintenance work item.
- **PK:** `id` (`UUID`)
- **Fields:** `title`, `description`, `equipment_id`, `location`, `priority` (`LOW` | `MEDIUM` | `HIGH` | `CRITICAL`), `status` (`CREATED` | `ASSIGNED` | `IN_PROGRESS` | `COMPLETED`), `due_date`, `version` (`INTEGER`, starts at `1`, monotonically incremented on every committed state change), `created_by` (`FK -> users.id`), `created_at`, `updated_at`, `deleted_at` (`TIMESTAMPTZ NULL`), `deleted_by` (`FK -> users.id NULL`).
- **Blueprint alignment note:** Blueprint Section 8 lists `assigned_to` on `jobs`, while Section 5 ("assigns one or more workers") and the architecture amendments introduce `job_assignments`. Using `job_assignments` cleanly supports multiple assigned workers and assignment history without overloading a single scalar column.

### 2.3 `job_assignments` (Phase 1 / Extended Phase 2)
Join table linking jobs to assigned field workers with history/status.
- **PK:** `id` (`UUID`)
- **FKs:** `job_id -> jobs.id`, `user_id -> users.id`, `assigned_by -> users.id`
- **Fields:** `is_active` (`BOOLEAN`), `version` (`INTEGER`), `assigned_at`, `unassigned_at`.
- **Constraint:** Partial unique index `UNIQUE (job_id, user_id) WHERE is_active = true` prevents duplicate active assignments for the same worker on the same job.

### 2.4 `job_checklist_items` (Phase 2)
Individual inspection steps belonging to a job.
- **PK:** `id` (`UUID`)
- **FKs:** `job_id -> jobs.id`, `completed_by -> users.id NULL`
- **Fields:** `description`, `sort_order`, `is_completed` (`BOOLEAN`), `completed_at`, `version` (`INTEGER`, starts at `1`), `updated_at`, `deleted_at`.
- **Concurrency note:** Having a dedicated `version` per checklist item allows independent checklist items on the same job to be updated concurrently and merged cleanly without false conflicts.

### 2.5 `notes` (Phase 2)
Structured inspection notes attached to a job (replacing a single monolithic `jobs.notes` text blob so concurrent technicians do not overwrite each other's observations).
- **PK:** `id` (`UUID`)
- **FKs:** `job_id -> jobs.id`, `author_id -> users.id`
- **Unique:** `client_note_id` (`UUID`, optional/recommended client-generated stable ID to prevent duplicate note creation on retries if note creation uses an operation).
- **Fields:** `body` (`TEXT`), `version` (`INTEGER`), `created_at`, `updated_at`, `deleted_at`.

### 2.6 `operations` (Phase 2 / Core Sync in Phase 5)
Authoritative server log of every processed or evaluated client sync operation. **Critical for idempotency.**
- **PK:** `id` (`UUID`)
- **Unique:** `operation_id` (`UUID NOT NULL UNIQUE`) — **mandatory unique constraint** enforcing duplicate prevention at the database level.
- **FKs:** `user_id -> users.id`
- **Fields:**
  - `device_id` (`VARCHAR(128)`)
  - `schema_version` (`INTEGER`)
  - `entity_type` (`job` | `checklist_item` | `note` | `attachment`)
  - `entity_id` (`UUID`)
  - `operation_type` (`UPDATE_STATUS`, `UPDATE_NOTES`, `UPDATE_CHECKLIST_ITEM`, `UPDATE_PRIORITY`, `ASSIGN_WORKER`, `ADD_ATTACHMENT`, etc.)
  - `payload` (`JSONB`) — exact immutable payload received
  - `base_version` (`INTEGER`)
  - `result_version` (`INTEGER NULL`)
  - `predecessor_operation_id` (`UUID NULL`)
  - `status` (`APPLIED` | `CONFLICT` | `REJECTED_PERMANENT`)
  - `outcome_payload` (`JSONB`) — exact serialized response returned to client on first processing so duplicate retries return the identical prior outcome
  - `client_created_at` (`TIMESTAMPTZ`) — informational only
  - `processed_at` (`TIMESTAMPTZ NOT NULL DEFAULT now()`)

### 2.7 `conflicts` (Phase 2 / Used in Phase 5–6)
Persists detected concurrency/business conflicts for supervisor visibility and resolution.
- **PK:** `id` (`UUID`)
- **FKs:** `operation_id -> operations.operation_id`, `resolved_by -> users.id NULL`
- **Fields:** `entity_type`, `entity_id`, `server_version`, `incoming_version`, `conflict_type` (`SAME_FIELD_CONFLICT` | `STATE_TRANSITION_CONFLICT` | `ASSIGNMENT_CONFLICT` | `DELETE_CONFLICT` | `STALE_BASE_VERSION`), `field_name` (`VARCHAR NULL`), `base_data` (`JSONB NULL`), `server_data` (`JSONB`), `incoming_data` (`JSONB`), `status` (`OPEN` | `UNDER_REVIEW` | `RESOLVED`), `resolution_action` (`ACCEPT_SERVER` | `ACCEPT_INCOMING` | `MERGE_SELECTED` | `MANUAL_OVERRIDE`), `resolution_data` (`JSONB NULL`), `created_at`, `resolved_at`.
- **Retention:** Conflict records are **never deleted** upon resolution; they transition to `RESOLVED` and remain linked to `audit_logs`.

### 2.8 `attachments` (Phase 2 / Extended & Implemented in Phase 7)
Metadata for inspection photos and documents. Binary bytes live in private object storage (`local` disk in dev or configurable `s3`), never in PostgreSQL.
- **PK:** `id` (`UUID`)
- **FKs:** `job_id -> jobs.id`, `uploaded_by -> users.id`, `operation_id -> operations.operation_id NULL`
- **Unique:** `operation_id` (`UUID UNIQUE` on finalize), `initiated_operation_id` (`UUID UNIQUE` on initiate), and `storage_key` (`UNIQUE`, `<jobId>/<attachmentId>`) to deduplicate initiate & finalize retries.
- **Fields:** `file_name`, `storage_key`, `storage_provider` (`local` | `s3`), `mime_type`, `file_size`, `checksum_sha256`, `upload_status` (`PENDING_UPLOAD` | `UPLOADING` | `UPLOAD_FAILED` | `VERIFIED`), `failure_reason`, `verified_size`, `verified_checksum_sha256`, `version`, `created_at`, `verified_at`, `updated_at`, `deleted_at`.

### 2.9 `audit_logs` (Phase 1 / Extended Phase 2)
Immutable append-only trace of important state changes, sync operations, and conflict resolutions.
- **PK:** `id` (`UUID`)
- **FKs:** `user_id -> users.id`, `operation_id -> operations.operation_id NULL`
- **Fields:** `entity_type`, `entity_id`, `action` (`JOB_CREATED`, `OP_APPLIED`, `OP_CONFLICTED`, `CONFLICT_RESOLVED`, `JOB_SOFT_DELETED`, `WORKER_ASSIGNED`, etc.), `old_data` (`JSONB`), `new_data` (`JSONB`), `created_at`.
- **Retention:** Append-only; no `UPDATE` or `DELETE` paths exposed in repositories.

### 2.10 `sync_cursor_state` & `change_feed` (Phase 2 / Pull Sync in Phase 5)
Commit-ordered change feed powering bidirectional pull synchronization (`GET /api/sync/changes?cursor=...`).
- **Why naive sequence allocation fails:** PostgreSQL `SERIAL`/`IDENTITY` `nextval()` increments *outside* MVCC transaction isolation. If TX-A allocates `seq = 101` and pauses before `COMMIT` while TX-B allocates `seq = 102` and commits first, a reader polling `seq > 100` sees `102`, advances its cursor to `102`, and permanently misses `101` when TX-A commits later.
- **MVP commit-safe mechanism:** Single-row `sync_cursor_state (id = 1)` incremented via `UPDATE sync_cursor_state SET last_seq = last_seq + 1 ... RETURNING last_seq` inside the mutation transaction (after entity row locks, right before `COMMIT`). PostgreSQL's row lock serializes commit order so no sequence gap can ever be exposed.
- **Access revocation:** Unassigning a worker or soft-deleting an assigned job emits `change_type = 'ACCESS_REVOKED'` with `target_user_id = revokedWorkerId` so the worker's pull feed removes local cache access without leaking inaccessible job snapshots.
- **Retention & rebootstrap:** `sync_cursor_state.min_retained_seq` tracks the oldest retained `change_feed.seq`. If a client polls with `cursor < min_retained_seq`, `changeFeedRepo.readSinceCursor` returns `requiresRebootstrap: true`, instructing the client to reconcile against a fresh authorized snapshot while preserving pending unacknowledged local operations.

### 2.11 `field_history` (Phase 2 / Safe Merges in Phase 6)
Records per-field transitions (`from_version -> to_version`) on jobs and child entities so Phase 6 can verify whether a stale operation (`base_version = 4`, current `version = 6`) touched a field that remained untouched in versions `5` and `6` (enabling safe non-overlapping merges without guessing).
- **PK:** `id` (`UUID`)
- **FKs:** `changed_by -> users.id`, `operation_id -> operations.operation_id NULL`
- **Fields:** `entity_type`, `entity_id`, `field_name`, `from_version`, `to_version`, `old_value` (`JSONB`), `new_value` (`JSONB`), `changed_at`.

---

## 3. Required Indexes & Constraints Summary

| Table | Constraint / Index | Purpose |
| :--- | :--- | :--- |
| `users` | `UNIQUE (LOWER(email))` | Prevent duplicate user emails regardless of casing |
| `jobs` | `INDEX (status, deleted_at)` | Filter active jobs by lifecycle status |
| `job_assignments` | `UNIQUE (job_id, user_id) WHERE is_active = true` | Prevent duplicate active worker assignments |
| `job_assignments` | `INDEX (user_id, is_active)` | Fast authorized job bootstrap & pull filtering |
| `job_checklist_items` | `INDEX (job_id, sort_order) WHERE deleted_at IS NULL` | Ordered checklist retrieval |
| `notes` | `INDEX (job_id, created_at)` and `UNIQUE (client_note_id)` | Chronological notes & retry deduplication |
| `operations` | `UNIQUE (operation_id)` | **Hard database-level idempotency guarantee** |
| `operations` | `INDEX (entity_type, entity_id, processed_at)` | Per-entity operation audit & predecessor lookup |
| `conflicts` | `INDEX (status, entity_id)` | Supervisor unresolved conflict queue |
| `attachments` | `UNIQUE (operation_id)` & `INDEX (job_id, upload_status)` | Deduplicate metadata registration & filter verified files |
| `audit_logs` | `INDEX (entity_type, entity_id, created_at)` | Fast entity history inspection |
| `change_feed` | `INDEX (seq)` & `INDEX (job_id, seq)` | Incremental cursor pull scoped to authorized jobs |
| `field_history` | `INDEX (entity_type, entity_id, field_name, to_version)` | Phase 6 non-overlapping field merge verification |

---

## 4. Core Persistence Mechanics

### 4.1 Versioning Concept
Every mutable domain entity (`jobs`, `job_checklist_items`, `notes`, `job_assignments`) carries an integer `version` initialized to `1`. Every committed mutation increments `version` by `1` inside the same database transaction. Clients record `baseVersion` when creating an offline operation and never self-increment authoritative server versions.

### 4.2 Tombstone Deletion Concept
Deleting a job or checklist item sets `deleted_at = now()` (and `deleted_by` on `jobs`), increments `version`, emits a `TOMBSTONE` entry to `change_feed`, and logs to `audit_logs`. Hard `DELETE` is prohibited on syncable domain tables so offline devices holding stale snapshots receive the tombstone during pull and trigger `DELETE_CONFLICT` rather than silently resurrecting deleted records.

### 4.3 Transactional Requirements for Sync Processing
Each incoming operation must be processed inside a **PostgreSQL ACID transaction** (with row-level locking such as `SELECT ... FOR UPDATE` on the target `jobs` row):
1. Attempt/check idempotency in `operations` (`INSERT ... ON CONFLICT (operation_id) DO NOTHING` or transactional lookup). If already processed, return the stored `outcome_payload` immediately with zero side effects.
2. Lock target entity row (`FOR UPDATE`) to serialize concurrent writes to the same entity.
3. Validate authorization, business rules, `baseVersion`, and `field_history` / merge eligibility.
4. Either apply domain mutation + increment `version` + insert `field_history` + insert `change_feed` **OR** insert `conflicts` record.
5. Insert `operations` row (with `outcome_payload` and `result_version`) and `audit_logs` row.
6. `COMMIT`. If any step fails, `ROLLBACK` ensures an update is never applied without its idempotency record.

---

## 5. Retention Policy & Migration Rollback Strategy

- **Retention Policies:**
  - `audit_logs` & `conflicts`: Retained indefinitely (append-only / resolved status preserved).
  - `jobs`, `job_checklist_items`, `notes` tombstones (`deleted_at IS NOT NULL`): Retained at least as long as the `change_feed` window (recommended indefinitely for audit/sync correctness).
  - `operations`: Retained indefinitely in MVP (or pruned only beyond 90 days for unreferenced receipts via `operationRepo.pruneReceiptsBefore`).
  - `change_feed`: Pruned via `changeFeedRepo.advanceRetentionFloor`, which advances `sync_cursor_state.min_retained_seq` so stale clients trigger `requiresRebootstrap: true`.
- **Migration & Rollback Strategy:**
  - Production environments use **forward-fix SQL migrations** (`001_phase1_core.sql`, `002_phase2_extended.sql`, ...).
  - For local development/test recovery only, `server/migrations/rollback/002_phase2_extended_down.sql` cleanly drops Phase 2 tables while leaving Phase 1 tables intact.

## 6. Open Decisions

1. **Checklist & Notes Versioning Granularity (Resolved in Phase 2):** `notes` is strictly append-only (`client_note_id` deduplication, `version = 1`), while `job_checklist_items` carries independent per-item `version` integers.
2. **Commit-Safe Change Feed Mechanism (Resolved in Phase 2):** Implemented via transactional serialized counter `sync_cursor_state (id = 1)`.
3. **Retention Window for `operations` & `change_feed`:** Confirm exact retention duration (e.g., 30 days for `change_feed`, 90+ days for `operations`) before production deployment in Phase 9.
