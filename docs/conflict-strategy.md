# FieldSync — Conflict Detection & Resolution Strategy

> **Implementation Status (Phase 6 Complete):**
> - **Phase 5:** Implemented durable conflict persistence and conservative baseline conflict detection.
> - **Phase 6:** Implemented full field-history merge analysis (`field_history`), delete/tombstone & revocation guards, Supervisor-only conflict review & resolution API (`/api/conflicts`), transactional resolution locking & `CONFLICT_RESOLVED` audit trail, pull propagation (`resolvedOperations`) with dependent review gating, and the Supervisor `ConflictPanel` three-way UI.

---

## 1. Core Principle: No Universal Last-Write-Wins (LWW)

Universal Last-Write-Wins (overwriting the server row with whichever request arrives last or has the newest client timestamp) is **prohibited** in FieldSync because:
- Device clocks are untrusted (`clock skew`).
- A technician reconnecting after 4 hours offline could silently erase work completed and verified by another technician 30 minutes earlier.
- Deleted jobs could be silently resurrected.

Instead, FieldSync uses **optimistic version-based concurrency control** (`baseVersion` vs server `version`) paired with **data-type-specific conflict policies**.

---

## 2. Implementation Status (Phase 6)

| Aspect | Phase 6 Status | Implementation Details |
| :--- | :--- | :--- |
| Conflict categories & non-LWW rules | **Implemented** | `SAME_FIELD_CONFLICT`, `STATE_TRANSITION_CONFLICT`, `ASSIGNMENT_CONFLICT`, `DELETE_CONFLICT`, `STALE_BASE_VERSION`. |
| Conflict record uniqueness & resolution lock | **Implemented** | Migration `003_phase6_conflict_hardening.sql` adds `conflicts_operation_id_uk`, `resolution_operation_id`, `conflicts_resolution_op_id_uk`, `pg_advisory_xact_lock`, and row locking (`FOR UPDATE`). |
| Non-overlapping field merge (`field_history`) | **Implemented** | `fieldHistoryRepo.reconstructBaseData` + `syncService` merges disjoint job/checklist edits only when target field is untouched AND state transition + actor permissions remain valid; missing `field_history` conservatively conflicts. |
| Supervisor resolution & UI | **Implemented** | `GET /api/conflicts`, `GET /api/conflicts/:id`, `POST /api/conflicts/:id/resolve` (`ACCEPT_SERVER`, `ACCEPT_INCOMING`, `MERGE_SELECTED`, `MANUAL_OVERRIDE`) + `ConflictPanel.jsx` three-way comparison. |
| Pull propagation & dependent safety | **Implemented** | `GET /api/sync/pull` returns `resolvedOperations`; client marks resolved `CONFLICT` ops `ACKNOWLEDGED` and keeps dependent `BLOCKED` ops flagged for explicit worker Review & Retry or Discard. |

---

## 3. Conflict Categories & Policies

### 3.1 Independent Notes
- **Scenario:** Worker A and Worker B both work offline on Job 102 (`version = 5`) and record inspection notes.
- **Policy:** **Preserve both entries / append safely** when each note is represented as a separate record in `notes` (keyed by `client_note_id` / `operationId`). Neither technician's observation is discarded.
- **Exception:** If two offline users modify the *same existing* `note.id` concurrently (`baseVersion` mismatch on that specific note), flag a `SAME_FIELD_CONFLICT` for review rather than overwriting.

### 3.2 Checklist Items (`job_checklist_items`)
- **Scenario:** Worker A checks off Item #1 (`Pump Pressure OK`) while offline; Worker B checks off Item #2 (`Filter Inspected`) while offline.
- **Policy:**
  - **Different checklist items:** Because each `job_checklist_items` row carries its own `version`, edits to Item #1 and Item #2 have matching `baseVersion`s on their respective item rows and **merge cleanly** without conflict.
  - **Same checklist item changed differently** (e.g., Worker A marks Item #1 complete while Worker B marks Item #1 incomplete or edits it from a stale `baseVersion`): Trigger `SAME_FIELD_CONFLICT` for supervisor review.

### 3.3 Same Field Changed Differently (e.g., `priority`, `title`, `description`, `due_date`)
- **Scenario:** Device A changes `priority` from `MEDIUM` to `HIGH` (`v5 -> v6`). Device B offline changes `priority` from `MEDIUM` to `LOW` with `baseVersion: 5`.
- **Policy:** **Create conflict (`SAME_FIELD_CONFLICT`) for supervisor review.** Never silently pick Device A or Device B based on arrival time or client timestamp.
- **Phase 5 vs. Phase 6 behavior:**
  - In Phase 5 (conservative), any job `baseVersion` mismatch on `UPDATE_PRIORITY` creates a conflict.
  - In Phase 6, if `field_history` shows `priority` itself was *not* modified between `baseVersion` and current `version` (e.g., `v5 -> v6` only changed `status`), the non-overlapping update may be safely auto-merged if business rules permit.

### 3.4 Job Status Transitions (`UPDATE_STATUS`)
- **Scenario:** Worker A marks a job `COMPLETED` (`v5 -> v6`). Worker B offline later syncs `UPDATE_STATUS` to `IN_PROGRESS` with `baseVersion: 5`.
- **Policy:** **Validate allowed state machine transitions.**
  - Re-applying the exact same status (`IN_PROGRESS` when already `IN_PROGRESS` by an authorized worker) may be treated as a no-op / resolved cleanly or flagged depending on strictness (see Open Decisions), **provided** `baseVersion` check confirms no intervening completion/deletion occurred.
  - Moving backwards (`COMPLETED` -> `IN_PROGRESS`) or conflicting terminal transitions from a stale `baseVersion` **must not** overwrite `COMPLETED`; it creates `STATE_TRANSITION_CONFLICT` (`CONFLICT_DETECTED`) for supervisor review.

### 3.5 Worker Assignment (`ASSIGN_WORKER` / `job_assignments`)
- **Scenario:** Supervisor A assigns Worker 1; concurrently Supervisor B (stale offline/tab state) assigns Worker 2 or unassigns Worker 1. Or a worker whose assignment was revoked tries to sync offline updates.
- **Policy:** **Server-controlled & permission-checked.**
  - Only `ADMIN`/`SUPERVISOR` can execute `ASSIGN_WORKER`.
  - Stale `ASSIGN_WORKER` operations (`baseVersion` mismatch on assignment state/job) create `ASSIGNMENT_CONFLICT` for review.
  - If a `FIELD_WORKER`'s assignment was revoked on the server *before* they synced offline work, the server rejects or flags the stale worker operation according to policy (never silently re-assigning the worker; see Open Decisions for whether unassignment mid-inspection records a reviewable conflict vs. `403` permanent rejection).

### 3.6 Delete vs. Offline Edit (`DELETE_CONFLICT`)
- **Scenario:** Supervisor deletes (tombstones) Job 102 (`deleted_at` set, `v5 -> v6`). Field Worker offline edits notes, status, or checklist items on cached Job 102 (`baseVersion: 5`) and later reconnects.
- **Policy:** **Tombstone + explicit conflict/review; zero silent resurrection.**
  - The server checks `deleted_at IS NOT NULL` first.
  - The offline edit **must not** clear `deleted_at` or resurrect the job, and **must not** be silently thrown away without trace.
  - The server records a `DELETE_CONFLICT` preserving the worker's `incoming_data` and the server tombstone state, notifies the worker locally (`CONFLICT_DETECTED`), and allows the supervisor to review (e.g., confirm deletion or explicitly restore & apply).

### 3.7 Attachments (`ADD_ATTACHMENT`)
- **Scenario:** Worker selects a photo offline, network drops mid-upload, or the client retries registering attachment metadata after upload.
- **Policy:** **Append-like records with identity deduplication.**
  - Attachments are additive per job; two technicians uploading different photos to the same job do **not** conflict.
  - Retried upload/registration uses stable `operationId` and `checksum_sha256` to deduplicate without creating duplicate attachment rows.
  - **Strict rule:** An attachment is never treated as uploaded merely because the `File`/`Blob` exists in IndexedDB; only server verification (`upload_status = VERIFIED`) marks it complete.
  - If the parent job was tombstoned (`deleted_at IS NOT NULL`), the attachment upload/registration is blocked and surfaced as `DELETE_CONFLICT` / permanent failure rather than silently orphaned.

---

## 4. Conflict Record Contents, Resolution & Audit Trail

### 4.1 Conflict Record Context
Every `conflicts` row surfaced to a supervisor contains enough context for an informed decision without guessing:
- `id`, `entity_type`, `entity_id`, `operation_id`
- `conflict_type` (`SAME_FIELD_CONFLICT`, `STATE_TRANSITION_CONFLICT`, `ASSIGNMENT_CONFLICT`, `DELETE_CONFLICT`, `STALE_BASE_VERSION`)
- `server_version`, `incoming_version` (`baseVersion`)
- `base_data` (original value at `baseVersion`, reconstructed via `field_history` where available)
- `server_data` (latest authoritative server value + who changed it + when)
- `incoming_data` (local proposed value + worker `user_id` + informational `client_created_at`)
- `status`: `OPEN` -> `UNDER_REVIEW` -> `RESOLVED`

### 4.2 Supervisor Resolution Options (Phase 6)
Authorized `SUPERVISOR` or `ADMIN` users may resolve a conflict via:
1. `ACCEPT_SERVER` — Keep current server state; mark incoming operation conflict-resolved without applying incoming changes.
2. `ACCEPT_INCOMING` — Apply the offline worker's proposed value, incrementing server `version` and emitting a `change_feed` update so all devices converge.
3. `MERGE_SELECTED` — Choose field-by-field values when multiple fields are involved.
4. `MANUAL_OVERRIDE` — Enter an explicit new value (e.g., `HIGH` priority or reopened status with supervisor justification), incrementing server `version`.

### 4.3 Mandatory Audit Requirements
Every conflict detection and every resolution action must write an immutable record to `audit_logs` capturing:
- `operation_id`, `entity_type`, `entity_id`
- `user_id` (the actor who resolved it, i.e., `resolved_by`)
- `action` (`OP_CONFLICTED`, `CONFLICT_RESOLVED`)
- `old_data` (server state before resolution) and `new_data` (resolved state + `resolution_action`)
- `created_at` (authoritative server timestamp)

---

## 5. Resolved Phase 6 Decisions

1. **Unassigned Worker Offline Work:** Server checks active assignment before exposing `serverData` or inserting conflict records; unassigned worker operations receive `REJECTED_PERMANENT` (`NOT_ASSIGNED_TO_JOB`), never leak current server snapshots, and `ACCESS_REVOKED` cleans cached worker state once pending operations are discarded or settled.
2. **Idempotent Same-Value Status Update:** Competing edits touching `status` (even with identical target value) trigger `STATE_TRANSITION_CONFLICT` when `field_history` shows `status` changed since `baseVersion`, keeping state transitions explicit and audited.
3. **Auto-Merge Notification:** Safe field-history merges log `OP_AUTO_MERGED` in `audit_logs` and return `autoMerged: true` in `POST /api/sync/push` operation results.
4. **Original Receipt Immutability:** Resolving a conflict claims a distinct `resolutionOperationId` (`operation_type = 'RESOLVE_CONFLICT'`) rather than mutating the worker's original `CONFLICT` receipt in `operations`.
