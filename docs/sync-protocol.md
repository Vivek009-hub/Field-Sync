# FieldSync — Synchronization Protocol & Guarantees

> **Phase 0 Design Document (Proposed Initial Contract)** — Defines the client/server sync guarantees, versioned operation envelope, bidirectional push/pull protocol, idempotency, retry policy, and edge cases. Nothing in this document is implemented yet.

---

## 1. Core Guarantee Model

FieldSync does **not** claim "exactly-once network delivery" — network packets, HTTP requests, and responses can always be dropped, timed out, or duplicated. Instead, FieldSync achieves **effectively-once application per `operationId`** by combining:

1. **At-least-once client request delivery** — Pending operations remain durably persisted in IndexedDB until an authoritative server acknowledgement is received and committed locally.
2. **Idempotent transactional server processing** — The server records every evaluated `operationId` atomically inside the same PostgreSQL transaction as the domain mutation, returning the stored prior outcome on any duplicate delivery.

---

## 2. Operation Envelope Specification (v1)

FieldSync uses **targeted operations**, never whole-job replacement payloads. Every offline or optimistic mutation produces an immutable operation envelope:

```json
{
  "operationId": "7f3c9b12-4d2e-4f91-9b10-1a2b3c4d5e6f",
  "schemaVersion": 1,
  "entityType": "job",
  "entityId": "b8c4e1a0-72d9-4a8e-8f12-9c0d1e2f3a4b",
  "operationType": "UPDATE_NOTES",
  "payload": {
    "noteId": "c1d2e3f4-5678-49ab-9cde-1234567890ab",
    "body": "Replaced pressure relief valve gasket; zero leakage at 45 PSI."
  },
  "baseVersion": 4,
  "predecessorOperationId": null,
  "createdAt": "2026-12-03T09:30:00.000Z",
  "userId": "u-42a9e8b1-0000-4000-8000-000000000042",
  "deviceId": "dev-9c8b7a65-4321-4000-8000-112233445566"
}
```

### 2.1 Field Definitions & Validation Rules

| Field | Type & Format | Meaning | Validation Requirements |
| :--- | :--- | :--- | :--- |
| `operationId` | UUID v4 string | Globally unique idempotency key generated on the client before enqueueing | Required, valid UUID, immutable across all retries. Server enforces `UNIQUE (operation_id)`. |
| `schemaVersion` | Integer (`1`) | Envelope contract version for forward compatibility | Required, positive integer; server rejects unsupported versions as permanent error. |
| `entityType` | Enum string | Target domain entity (`"job"`, `"checklist_item"`, `"note"`, `"attachment"`) | Required, allow-listed enum. |
| `entityId` | UUID string | ID of the specific target entity being mutated | Required, valid UUID; must exist (or be a valid client-generated UUID for append/create ops if allowed). |
| `operationType` | Enum string | Targeted mutation action | Required, allow-listed enum (see Section 2.2). |
| `payload` | JSON object | Minimal, targeted fields for the `operationType` | Required, schema-validated per `operationType`; unknown/extra fields rejected. |
| `baseVersion` | Integer (`>= 1`) | Server version of the target entity observed locally when this edit was created | Required integer `>= 1` (or `0` for new child creations if applicable). |
| `predecessorOperationId` | UUID string \| `null` | Optional `operationId` of an earlier unsynced local operation on the same entity that must be processed first | Optional UUID; preserves per-entity causal order when chaining multiple offline edits. |
| `createdAt` | ISO-8601 UTC string | Device wall-clock timestamp when operation was created | Required ISO-8601 format; **informational only** — never used as conflict winner. |
| `userId` | UUID string | Account that created the operation | Required; server **must verify** `userId === authenticatedUser.id` (reject spoofing). |
| `deviceId` | String (UUID/token) | Stable per-browser-profile identifier for diagnostics & audit logs | Required non-empty string (`<= 128` chars). |

*Local-only queue metadata* (such as `syncStatus`, `retryCount`, `nextRetryAt`, `lastError`, `localSeq`, and `accountId`) is stored alongside the envelope in IndexedDB `operations_queue`, **separate from the immutable sent payload** so retries always resend the exact frozen envelope.

### 2.2 Initial `operationType` Catalog & Phase 4/5 Refinements

| `operationType` | Target `entityType` | Expected Payload Shape | Refinements Needed Before Phase 4/5 |
| :--- | :--- | :--- | :--- |
| `UPDATE_STATUS` | `job` | `{ "status": "IN_PROGRESS" \| "COMPLETED" }` | Confirm exact transitions permitted per role. |
| `UPDATE_NOTES` | `note` (or `job`) | `{ "noteId": "uuid", "body": "..." }` | **Needs refinement:** Split or clarify whether notes are append-only (`ADD_NOTE`) vs editable (`UPDATE_NOTES`) and whether `entityId` is `note.id` or `job.id`. |
| `UPDATE_CHECKLIST_ITEM` | `checklist_item` | `{ "jobId": "uuid", "isCompleted": true }` | **Needs refinement:** Confirm `entityId` is `job_checklist_items.id` (so independent items version separately) and include `jobId` for authorization/routing. |
| `UPDATE_PRIORITY` | `job` | `{ "priority": "HIGH" }` | **Needs refinement:** Confirm whether `FIELD_WORKER` is permitted to send `UPDATE_PRIORITY` or only `SUPERVISOR`/`ADMIN`. |
| `ASSIGN_WORKER` | `job` | `{ "assigneeIds": ["uuid"], "mode": "ADD" \| "REMOVE" \| "SET" }` | **Needs refinement:** Server-authorized only (`ADMIN`/`SUPERVISOR`); clarify incremental `ADD`/`REMOVE` vs full-set payload against `job_assignments`. |
| `ADD_ATTACHMENT` | `attachment` | `{ "jobId": "uuid", "fileName": "...", "mimeType": "...", "fileSize": 12345, "checksumSha256": "..." }` | **Needs refinement:** Coordinate two-phase binary upload + metadata operation in Phase 7 so metadata is not marked verified before binary persistence. |
| `DELETE_JOB` *(candidate)* | `job` | `{ "reason": "..." }` | Decide whether supervisor soft-delete flows through REST `DELETE /api/jobs/:id` online-only or also via sync operation envelope. |

---

## 3. Client Persistence, Replay & Concurrency Mechanics

### 3.1 Atomic Local Projection + Operation Write
Whenever a user performs an edit in the UI, the client executes a **single IndexedDB readwrite transaction** touching:
1. `operations`: Appends the frozen operation envelope with `syncStatus: "PENDING"` (and job-level projection `syncStatus: "PENDING_SYNC"`), `localSeq`, and `predecessorOperationId` (if another unacknowledged operation exists on the same entity).
2. `jobProjections`: Updates the cached local projection immediately so the UI feels responsive offline.

Because both writes occur in one IndexedDB transaction, a crash or refresh cannot leave a local UI change without a queued operation (or vice versa).

### 3.2 Canonical Snapshots + Pending-Operation Replay
- `canonical_jobs` stores **only** server-confirmed state from bootstrap or cursor pull (`GET /api/sync/changes`).
- Client operation queue state machine (implemented in Phase 4): `PENDING`, `IN_FLIGHT`, `RETRY_WAIT`, `ACKNOWLEDGED`, `CONFLICT`, `FAILED`, `BLOCKED`.
- `jobs_projection` is always derivable as: `canonical_jobs + replay(active non-ACKNOWLEDGED operations ordered by localSeq)`.
- When a pull response delivers newer server changes while local operations are still pending, the client updates `canonical_jobs` and **replays unacknowledged local operations** onto the projection rather than wiping offline work.

### 3.3 Immutable Sent Payloads
Once an operation is created (and especially once dispatched in a batch), its `payload`, `baseVersion`, `operationType`, and `operationId` are **immutable**. If the user edits the same field again while the first operation is `PENDING_SYNC` or `SYNCING`, the client creates a **new** operation (`operationId_2`) linked via `predecessorOperationId: operationId_1` rather than mutating the in-flight operation.

### 3.4 Per-Entity Ordering & Predecessor Dependencies
- Independent entities may be batched together, but operations targeting the **same `entityId`** must be ordered strictly by `localSeq`.
- If operation `op-1` fails permanently or hits `CONFLICT_DETECTED`, any dependent `op-2` referencing `predecessorOperationId: "op-1"` is held locally (not sent ahead of `op-1`) until `op-1` is resolved or cancelled, preventing out-of-order state corruption.
- Upon server acceptance of `op-1` returning `resultVersion: 5`, the client updates `op-2`'s `baseVersion` if `op-2` was chained against `op-1` locally — or keeps `op-1 -> op-2` chained in the same batch where the server resolves sequential versions within the user's ordered batch (exact chaining rule finalized in Phase 4/5 Open Decisions).

### 3.5 Multi-Tab Lock / Lease
To prevent two open browser tabs from reading the same `PENDING_SYNC` operations and triggering race conditions or redundant retries:
- The sync engine acquires a lock via the browser **Web Locks API** (`navigator.locks.request("fieldsync-sync-<userId>", { ifAvailable: true }, ...)`).
- For environments without Web Locks support, an **IndexedDB lease record** (`sync_locks` with `ownerTabId` and `expiresAt` heartbeat) acts as a fallback.
- Only the lock holder may transition operations from `PENDING_SYNC` to `SYNCING` and execute push/pull cycles; other tabs observe IndexedDB/BroadcastChannel state updates.

### 3.6 Account-Scoped Caches & Revocation
- All IndexedDB records (or database names, e.g., `fieldsync_db_<userId>`) are strictly scoped to the authenticated `userId`.
- If the server returns `401 Unauthorized` or `403 Forbidden` due to token/account revocation or role removal:
  - Pending sync pauses immediately (auth errors are **not** retried with backoff).
  - User is prompted to re-authenticate; if a different user signs in, the previous user's unencrypted local projection cache is cleared/isolated so data never leaks across accounts.

---

## 4. Bidirectional Synchronization Protocol

### 4.1 Authorized Bootstrap
1. Client authenticates online (`POST /api/auth/login`).
2. Client fetches initial authorized state (`GET /api/jobs` or bootstrap endpoint) receiving canonical job snapshots, checklist items, notes, attachment metadata, and the initial commit-safe `syncCursor`.
3. Client stores snapshots in `canonical_jobs` and initializes `jobs_projection`.

### 4.2 Push (`POST /api/sync`) + Pull (`GET /api/sync/changes`) Flow

```mermaid
sequenceDiagram
    autonumber
    participant UI as React UI
    participant IDB as IndexedDB (Canonical + Queue)
    participant Sync as Sync Engine (Tab Lock Holder)
    participant API as Express /api/sync
    participant PG as PostgreSQL

    UI->>IDB: Atomic write: projection + op-101 (PENDING_SYNC)
    Note over Sync: Connectivity probe passes + Web Lock acquired
    Sync->>IDB: Read ordered batch (mark op-101 SYNCING)
    Sync->>API: POST /api/sync { batch: [op-101] }
    API->>PG: BEGIN TX
    API->>PG: Check UNIQUE(operation_id) in operations
    alt First time seeing op-101
        API->>PG: Lock target row FOR UPDATE + Check auth & baseVersion
        API->>PG: Apply domain update (v4 -> v5) + insert operations + change_feed + audit_logs
        API->>PG: COMMIT
    else Duplicate op-101 (e.g. lost previous response)
        API->>PG: Read stored outcome_payload
        API->>PG: ROLLBACK / End read
    end
    API-->>Sync: 200 OK { results: [{ operationId: "op-101", status: "APPLIED", resultVersion: 5 }] }
    Note over Sync: Network drop before here -> op-101 stays SYNCING/PENDING_SYNC and retries safely
    Sync->>IDB: Mark op-101 SYNCED + update canonical_jobs to v5
    Sync->>API: GET /api/sync/changes?cursor=410
    API->>PG: Query commit-safe change_feed > 410 for authorized jobs
    API-->>Sync: 200 OK { changes: [...], nextCursor: 418 }
    Sync->>IDB: Update canonical_jobs + cursor=418 + replay any remaining PENDING_SYNC ops
```

### 4.3 Example Batch Push Request & Response

#### Request (`POST /api/sync`)
```json
{
  "clientSyncId": "sync-run-901",
  "operations": [
    {
      "operationId": "11111111-1111-4111-8111-111111111111",
      "schemaVersion": 1,
      "entityType": "job",
      "entityId": "b8c4e1a0-72d9-4a8e-8f12-9c0d1e2f3a4b",
      "operationType": "UPDATE_STATUS",
      "payload": { "status": "IN_PROGRESS" },
      "baseVersion": 4,
      "predecessorOperationId": null,
      "createdAt": "2026-12-03T09:15:00.000Z",
      "userId": "u-42a9e8b1-0000-4000-8000-000000000042",
      "deviceId": "dev-9c8b7a65"
    },
    {
      "operationId": "22222222-2222-4222-8222-222222222222",
      "schemaVersion": 1,
      "entityType": "job",
      "entityId": "d9e0f1a2-1111-4222-8333-444455556666",
      "operationType": "UPDATE_PRIORITY",
      "payload": { "priority": "HIGH" },
      "baseVersion": 2,
      "predecessorOperationId": null,
      "createdAt": "2026-12-03T09:18:00.000Z",
      "userId": "u-42a9e8b1-0000-4000-8000-000000000042",
      "deviceId": "dev-9c8b7a65"
    }
  ]
}
```

#### Response (`200 OK`) — Per-Operation Outcomes
```json
{
  "serverTime": "2026-12-03T09:35:12.410Z",
  "results": [
    {
      "operationId": "11111111-1111-4111-8111-111111111111",
      "outcome": "APPLIED",
      "duplicate": false,
      "entityType": "job",
      "entityId": "b8c4e1a0-72d9-4a8e-8f12-9c0d1e2f3a4b",
      "resultVersion": 5,
      "processedAt": "2026-12-03T09:35:12.395Z"
    },
    {
      "operationId": "22222222-2222-4222-8222-222222222222",
      "outcome": "CONFLICT",
      "duplicate": false,
      "entityType": "job",
      "entityId": "d9e0f1a2-1111-4222-8333-444455556666",
      "conflictId": "conf-88888888-aaaa-4bbb-8ccc-dddddddddddd",
      "conflictType": "SAME_FIELD_CONFLICT",
      "serverVersion": 3,
      "serverData": { "priority": "LOW" },
      "reason": "Priority was changed on the server after baseVersion 2."
    }
  ]
}
```

### 4.4 Per-Operation Outcome Semantics

| Server Outcome | Local `syncStatus` Transition | Client Action |
| :--- | :--- | :--- |
| `APPLIED` | `SYNCED` | Update `canonical_jobs` with `resultVersion`; keep operation in short-term history or mark synced. |
| `APPLIED` (`duplicate: true`) | `SYNCED` | Treat identically to first acknowledgement; apply stored `resultVersion` without error. |
| `CONFLICT` | `CONFLICT_DETECTED` | Store conflict metadata locally, block dependent ops on that entity, surface conflict badge to user/supervisor. |
| `REJECTED_PERMANENT` | `SYNC_FAILED` (`retryable: false`) | Validation, schema, or authorization violation. Do **not** retry; surface clear error message for correction/discard. |
| Transport / 5xx / 429 | `SYNC_FAILED` (`retryable: true`) | Keep operation queued with incremented `retryCount` and schedule bounded exponential backoff + jitter. |

---

## 5. Error Handling, Backoff & Edge Cases

### 5.1 Retryable vs. Permanent Errors
- **Retryable:** Network error/offline, request timeout, HTTP `408`, `429` (honor `Retry-After` header), `500`, `502`, `503`, `504`.
- **Non-Retryable (Permanent):** HTTP `400`/`422` (malformed envelope, invalid enum, business-rule violation), `401` (re-auth required — pause entire sync engine until refreshed), `403` (unauthorized/unassigned), `404` (if non-tombstone missing entity).

### 5.2 Bounded Exponential Backoff with Jitter
- Formula: `delay = min(maxDelayMs, baseDelayMs * 2^(retryCount - 1))` with full or equal jitter (e.g., `baseDelayMs = 1000`, `maxDelayMs = 60000`, jitter `±25%` or `[0, computedDelay]`).
- Example progression (before jitter): `1s -> 2s -> 4s -> 8s -> 16s -> 32s -> 60s (cap)`.
- A connectivity check (`navigator.onLine`) **never** resets or bypasses backoff blindly; an explicit lightweight health probe (e.g., `GET /api/health`) or successful request proves server reachability.

### 5.3 Edge Cases
1. **Stale `SYNCING` After Crash/Refresh:** On app startup, any operation left in `SYNCING` in IndexedDB (because the tab closed mid-request) is safely reset to `PENDING_SYNC` and retried with the exact same `operationId`.
2. **Clock Skew:** Client `createdAt` may be hours ahead or behind. Version comparison (`baseVersion` vs server `version`) and commit-safe `change_feed.seq` determine ordering; `createdAt` never decides conflict winners.
3. **Browser Storage & Closed-App Limits:** If IndexedDB quota fails (`QuotaExceededError`), the UI must block/warn loudly rather than silently dropping edits. Because closed PWAs cannot guarantee background sync execution, the UI clearly communicates remaining pending operations ("3 changes pending — keep app open until Synced").
4. **Partial Batch Failure:** If an entire HTTP batch times out mid-flight after the server committed 2 of 5 operations, retrying the batch replays all 5 `operationId`s; the server returns `duplicate: true` stored outcomes for the first 2 and processes the remaining 3.

---

## 6. Open Decisions

1. **Same-Batch Dependent Operations (Resolved in Phase 4):** Client dispatches strictly **head-of-line per entity** (`queueRepo.getDispatchableHeadOperations`). Successors chained via `predecessorOperationId` keep `baseVersion: null` until their predecessor is `ACKNOWLEDGED`, at which point the successor's `baseVersion` is materialized from `resultVersion` before its first transmission (never blindly rebasing over remote changes). If a predecessor enters `CONFLICT` or `FAILED`, dependents automatically transition to `BLOCKED`.
2. **Pull Triggering During Permanent Failures (Resolved in Phase 5):** `GET /api/sync/pull` always executes at the start and end of sync cycles to keep unaffected entities up-to-date while replaying remaining local operations on top of canonical snapshots.
3. **Batch Size & Pull Limits (Resolved in Phase 5):** `POST /api/sync/push` enforces `MAX_SYNC_BATCH_SIZE = 25` operations per request (within the `100kb` body limit); `GET /api/sync/pull` enforces `MAX_PULL_LIMIT = 100` change-feed rows per page (default `50`).
4. **Retention & Security Notes (Phase 5):** Server derives actor identity strictly from the verified `HttpOnly` JWT cookie (`req.user.id`) and rejects `operationId` reuse across different actors or modified canonical payload hashes (`OPERATION_ID_ACTOR_MISMATCH`, `OPERATION_ID_PAYLOAD_MISMATCH`). If `cursor < min_retained_seq`, `pull` returns `requiresRebootstrap: true` and the client reconciles via `GET /api/sync/bootstrap` without discarding local pending operations. Active-app sync runs on startup, `online`, post-edit, manual trigger, and a 30s active-app timer (no background guarantee when the PWA is closed).
