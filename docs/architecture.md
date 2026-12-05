# FieldSync — System Architecture

> **Phase 0 Design Document** — Defines scope, roles, lifecycle semantics, system boundaries, security model, and stack rationale. Nothing in this document is implemented yet.

---

## 1. Product Context & Explicit Non-Goals

FieldSync is an offline-first field operations platform focused exclusively on **equipment inspection and maintenance jobs**. Field technicians frequently operate in industrial plants, underground vaults, agricultural sites, and remote utilities where connectivity is intermittent or absent.

The engineering focus is **data durability, idempotent synchronization, optimistic version-based concurrency control, and explicit conflict handling** rather than broad feature count.

### Explicit Non-Goals

To prevent scope creep and keep the architecture pragmatic for a solo developer:

| Product Non-Goals | Architectural Non-Goals |
| :--- | :--- |
| Not a full ERP or inventory system | No microservices or distributed service mesh |
| Not a generic project-management tool | No message brokers (Kafka, RabbitMQ, SQS) |
| Not a CRM or billing/invoicing platform | No Redis / external distributed cache in MVP |
| Not a live GPS fleet-tracking platform | No Kubernetes orchestration |
| Not a full GIS mapping system | No event-streaming pipelines or GraphQL |
| Not a generic dynamic form builder | No universal Last-Write-Wins (LWW) conflict overwrite |
| Not an AI chatbot product | No Prisma ORM (explicit SQL migrations & repository layer) |

---

## 2. High-Level Architecture

```mermaid
flowchart LR
    subgraph Client["Client Device (Browser / Installed PWA)"]
        UI["React PWA UI (JSX + Tailwind)"]
        SW["Service Worker (App Shell Cache Only)"]
        SyncEng["Synchronization Engine (Batch Push / Cursor Pull / Backoff / Multi-Tab Lock)"]
        IDB[("IndexedDB via Dexie.js - Canonical Snapshots, Projections, Op Queue, Attachment Blobs, Cursor")]
        UI <-->|"Atomic Projection + Op Write"| IDB
        SyncEng <-->|"Read Queue / Replay / Update Canonical"| IDB
        UI <-->|"Trigger Sync / Read Sync State"| SyncEng
        SW -.->|"Serves Offline App Shell"| UI
    end

    subgraph Server["Backend (Node.js + Express REST API)"]
        Auth["Auth & RBAC Middleware"]
        Validators["Schema & Business-Rule Validators"]
        SyncSvc["Sync, Idempotency & Conflict Services"]
        JobSvc["Job, Assignment & Attachment Services"]
        Repo["Repository / Data-Access Layer (SQL)"]
        Auth --> Validators
        Validators --> SyncSvc
        Validators --> JobSvc
        SyncSvc --> Repo
        JobSvc --> Repo
    end

    subgraph Storage["Server Persistence"]
        PG[("PostgreSQL - Users, Jobs, Assignments, Checklists, Notes, Ops, Conflicts, Audit, Change Feed, Field History")]
        Obj[("Object Storage - Binary Attachments")]
    end

    SyncEng <-->|"HTTPS JSON (Batch Push / Cursor Pull)"| Auth
    UI -->|"HTTPS Direct Upload (Online / Queued)"| Auth
    Repo <-->|"Parameterized SQL + Transactions"| PG
    JobSvc <-->|"Pre-signed URLs / Stream + Checksum"| Obj
```

---

## 3. Roles & Permissions Matrix

FieldSync uses **three roles** under least-privilege principles. No fourth role will be introduced in MVP.

| Capability | `ADMIN` | `SUPERVISOR` | `FIELD_WORKER` |
| :--- | :---: | :---: | :---: |
| Create / deactivate users & assign roles | Yes | No | No |
| Create inspection / maintenance jobs | Yes | Yes | No |
| Edit job metadata (title, description, equipment, location, due date, priority) | Yes | Yes | Restricted (see Open Decisions) |
| Delete (tombstone) jobs | Yes | Yes | No |
| Assign / unassign workers (`job_assignments`) | Yes | Yes | No |
| View all jobs across teams | Yes | Yes | No (assigned jobs only) |
| View & cache assigned jobs offline | Yes | Yes | Yes |
| Update job status (`ASSIGNED` -> `IN_PROGRESS` -> `COMPLETED`) | Yes | Yes | Yes (assigned jobs only) |
| Complete / update checklist items | Yes | Yes | Yes (assigned jobs only) |
| Add / edit inspection notes | Yes | Yes | Yes (assigned jobs, own notes) |
| Upload / attach inspection photos & docs | Yes | Yes | Yes (assigned jobs only) |
| Review & resolve conflicts (`CONFLICT_DETECTED` / `UNDER_REVIEW`) | Yes | Yes | No (view conflict banner only) |
| View audit history | Yes | Yes (scoped/all) | No (or own job summary; TBD) |

**Permission enforcement rule:** Client UI hides unauthorized actions, but the **server is the sole authority** and re-validates role and job assignment inside every API/sync request.

---

## 4. Job Lifecycle vs. Synchronization State Semantics

Business lifecycle status and synchronization/system status represent **orthogonal concerns** and must **never** be combined into a single field or enum.

For example, a job's business status can be `IN_PROGRESS` locally while its pending status change or note edit is in `PENDING_SYNC`, `SYNC_FAILED`, or `CONFLICT_DETECTED`.

### 4.1 Business Job States (`jobs.status`)

```mermaid
stateDiagram-v2
    [*] --> CREATED : Supervisor/Admin creates job
    CREATED --> ASSIGNED : Worker assigned (server-authorized)
    ASSIGNED --> IN_PROGRESS : Assigned worker starts inspection
    IN_PROGRESS --> COMPLETED : Assigned worker completes inspection
    COMPLETED --> IN_PROGRESS : Reopened ONLY by Supervisor/Admin (or via conflict resolution)
```

| State | Meaning | Who Can Trigger | Server Validation Rules |
| :--- | :--- | :--- | :--- |
| `CREATED` | Job exists without an active worker assignment | `ADMIN`, `SUPERVISOR` | Requires title, equipment reference, priority. |
| `ASSIGNED` | Job has at least one worker in `job_assignments` | `ADMIN`, `SUPERVISOR` | Requires valid assignee(s) with active status; cannot bypass to `COMPLETED` directly unless explicitly allowed (TBD). |
| `IN_PROGRESS` | Field inspection or maintenance has begun | Assigned `FIELD_WORKER`, `SUPERVISOR`, `ADMIN` | Actor must currently be assigned (or Supervisor/Admin). |
| `COMPLETED` | Inspection work finished | Assigned `FIELD_WORKER`, `SUPERVISOR`, `ADMIN` | Actor must be authorized; reopening `COMPLETED` -> `IN_PROGRESS` is **restricted** (Field Workers cannot silently revert completed jobs; stale offline `IN_PROGRESS` ops against a `COMPLETED` job trigger `STATE_TRANSITION_CONFLICT`). |

Arbitrary state jumps (e.g., `CREATED` -> `COMPLETED` by a worker, or `COMPLETED` -> `CREATED`) are rejected by server business-rule validation.

### 4.2 Synchronization & System States (Client & Conflict Tracking)

| Sync State | Scope | Meaning |
| :--- | :--- | :--- |
| `PENDING_SYNC` | Local Operation / Job Projection | Saved durably in IndexedDB; awaiting network push or server confirmation. |
| `SYNCING` | Local Operation / Sync Engine | Currently included in an active in-flight batch request under the multi-tab sync lock. |
| `SYNC_FAILED` | Local Operation | Failed due to retryable outage (waiting on backoff) or permanent rejection (`retryable: false`, requires user attention). |
| `CONFLICT_DETECTED` | Local Operation / Server Conflict | Server rejected/held the operation due to stale `baseVersion`, concurrent conflicting edit, or tombstone deletion. |
| `UNDER_REVIEW` | Server Conflict / UI Badge | Supervisor has opened or triaged the conflict record; awaiting final resolution. |
| `SYNCED` | Local Operation / Job Projection | Authoritatively acknowledged by the server and reflected in the canonical local snapshot. |

*UI Connectivity Banner:* The app displays high-level states (`Online`, `Offline`, `Syncing`, `Synced`, `Pending Changes`, `Failed`, `Conflict Detected`) computed from actual sync engine/operation queue state plus server probe outcomes — never solely from `navigator.onLine`.

---

## 5. Client vs. Server Responsibilities

| Responsibility | Client (React PWA + IndexedDB) | Server (Express + PostgreSQL) |
| :--- | :--- | :--- |
| **Source of Truth (Offline)** | Local projection (`canonicalSnapshot` + replay of `PENDING_SYNC` / `SYNCING` ops) | Authoritative canonical state, versions, and change feed |
| **Durability** | Atomic IndexedDB transaction writes both local UI projection and operation queue entry | Single PostgreSQL transaction commits domain update, operation record, change feed, field history, and audit log |
| **Payload Stability** | Freezes `sentPayload` once an operation is queued/dispatched; subsequent edits spawn new operations | Stores and evaluates immutable `operationId` payloads |
| **Ordering & Concurrency** | Tracks per-entity local sequence and `predecessorOperationId` dependencies; acquires multi-tab Web Lock/lease before syncing | Enforces `UNIQUE (operation_id)` idempotency, validates `baseVersion` / predecessors, checks field history |
| **Auth & Cache Isolation** | Scopes IndexedDB records by `userId` (`accountId`); wipes/invalidates local cache on logout, user switch, or token revocation | Issues/revokes credentials, enforces RBAC and job assignment checks on every push/pull/bootstrap call |
| **Attachments** | Stores pending file `Blob` locally if quota permits; tracks upload state separately from job text ops | Validates MIME/size/checksum, confirms object storage persistence before marking `VERIFIED` |
| **Clocks** | Records informational `createdAt` device timestamp | Assigns authoritative `processed_at`, `server_version`, and commit-safe `change_feed` cursor |

---

## 6. Online/Offline Editing & Sync Data Flow

1. **Authorized Bootstrap (Online):** On sign-in, client fetches authorized job snapshots and current change cursor (`GET /api/jobs` / bootstrap). Data is stored in account-scoped IndexedDB tables.
2. **Offline / Optimistic Edit:**
   - User modifies a job (status, checklist item, note, etc.).
   - In **one atomic IndexedDB transaction**, the client writes the new operation to `operations_queue` (status `PENDING_SYNC`, capturing `baseVersion` and optional `predecessorOperationId`) and updates the local `jobs_projection` store so the UI reflects the edit immediately.
   - `canonical_jobs` remains untouched by unacknowledged local edits; the displayed projection equals `canonical_jobs` replayed with pending local operations.
3. **Bidirectional Synchronization (Push then Pull):**
   - Triggered on startup, reconnect probe, explicit user action, or post-edit when online.
   - Client acquires a **multi-tab lease/lock** (Web Locks API with IndexedDB lease fallback) so only one tab drains the queue at a time.
   - **Push (`POST /api/sync`):** Sends ordered batches of pending operations with frozen payloads.
   - **Server Transaction:** For each operation, checks `operationId` idempotency, validates RBAC + business rules, checks `baseVersion` and predecessor status, applies update (or creates conflict record), records `operations` + `change_feed` + `audit_logs` atomically, and returns per-operation outcome.
   - **Client Reconciliation:** Marks `SYNCED` only after authoritative server ack. Updates canonical snapshots for acked items.
   - **Pull (`GET /api/sync/changes?cursor=...`):** Fetches server-side changes committed after the client's last commit-safe cursor, merges into `canonical_jobs`, and **replays remaining unacknowledged pending local operations** on top to recompute UI projections without clobbering offline work.

---

## 7. Module Boundaries

### Client (`client/src/`)
- `db/`: Dexie/IndexedDB schema, account-scoped store isolation, atomic projection + queue transactions, canonical snapshot + pending-op replay helper.
- `sync/`: Sync engine coordinator, multi-tab lock/lease manager, batch queue reader, retry/backoff scheduler, cursor pull handler, conflict handler.
- `features/jobs/`, `features/sync/`, `features/conflicts/`, `features/attachments/`: Domain UI components and hooks consuming local projections and sync status observables.
- `services/`: HTTP API client with timeout, retry header parsing, and auth-revocation detection.

### Server (`server/src/`)
- `routes/` & `controllers/`: HTTP parsing, auth middleware invocation, request validation delegation, response shaping.
- `validators/`: Strict schema and operation-envelope validation.
- `services/`: Business logic (`jobService`, `syncService`, `idempotencyService`, `conflictService`, `auditService`, `attachmentService`).
- `repositories/` (or `db/repositories/`): Parameterized SQL queries and transaction wrappers isolating PostgreSQL from services.

---

## 8. Security Boundaries

1. **Authentication (Choice Documented — Open Decision):**
   - **Option A: HTTP-only `Secure` `SameSite=Lax/Strict` Cookie Session / Refresh + Short-lived Access Token** — Protects tokens from XSS exfiltration in browser storage; requires CSRF protection on mutating endpoints.
   - **Option B: Short-lived JWT Bearer Token + Refresh Rotation** — Simple for CORS/API testing and mobile/PWA headers, but storing long-lived tokens in `localStorage`/IndexedDB exposes them to XSS.
   - *Initial leaning:* HTTP-only `Secure` cookie for session/refresh (with CSRF token) or in-memory short-lived JWT + HTTP-only refresh cookie. **Deferred to Phase 1** (listed in Open Decisions).
2. **Authorization & Trusted Server Fields:**
   - Never trust `userId`, `role`, `resultVersion`, or `processedAt` from client payloads as authoritative over the authenticated session; verify `envelope.userId === authUser.id` (or reject spoofing).
   - `ASSIGN_WORKER` and job deletion are restricted to `ADMIN` / `SUPERVISOR`.
   - Workers can only read/bootstrap/sync jobs where they hold an active row in `job_assignments`.
3. **Account-Scoped Local Cache & Revocation:**
   - IndexedDB stores are partitioned/tagged by `userId`.
   - On explicit logout, user switch, or `401`/`403` token revocation (when no pending unverified ops exist, or quarantined/warned appropriately — see Open Decisions), local cached snapshots are cleared so a subsequent user on a shared field tablet cannot read another worker's cached jobs.
4. **Input Validation & Attachment Safety:**
   - Strict allow-listed `operationType`s, bounded payload sizes, MIME/magic-byte verification, and SHA-256 checksum validation on attachments.

---

## 9. Failure Assumptions & Browser Limitations

FieldSync explicitly designs around these real-world constraints:
- **Browser Storage Limits & Eviction:** IndexedDB quotas vary by device/browser; browsers under storage pressure may evict unpersisted origins unless `navigator.storage.persist()` is requested. Large attachment blobs must be bounded and cleaned up once `VERIFIED` on the server.
- **Closed-App Limitations:** Standard web PWAs cannot reliably execute arbitrary background sync code when the browser/OS kills the app (especially on iOS Safari; Background Sync API has limited cross-browser support). Therefore, FieldSync triggers sync automatically on app open/focus/reconnect and relies on **explicit user-facing sync status** ("Can I safely close the app?") rather than promising invisible closed-app delivery.
- **Unreliable Connectivity Signals:** `navigator.onLine === true` only indicates a local network interface, not server reachability. Timeouts and 5xx errors are expected normal conditions.
- **Clock Skew:** Mobile device clocks can be wrong by minutes or days; server timestamps and monotonic `version` / `change_feed` sequences govern ordering and concurrency.

---

## 10. Technology Stack & Object Storage Criteria

### Stack Summary
- **Frontend:** React + JavaScript/JSX (no TypeScript), Vite, Tailwind CSS, PWA + Service Worker (app-shell caching only), IndexedDB (`Dexie.js` recommended).
- **Backend:** Node.js, Express.js, PostgreSQL with raw SQL migrations (`node-pg-migrate` or custom runner — no Prisma) and `pg` repository layer.
- **Testing:** Vitest, React Testing Library, Supertest, Playwright, custom fault-injection harness.
- **Infra:** Docker, Docker Compose, GitHub Actions.

### Object Storage Shortlist & Decision Criteria (Deferred to Phase 7)
Attachments will store metadata in PostgreSQL and binary blobs in object storage (never `BYTEA` in Postgres). Candidate options:
1. **MinIO (Local Docker) + S3-compatible API (Supabase Storage / AWS S3)** — Ideal because one `@aws-sdk/client-s3` adapter works identically across local S3 testing and cloud private object storage with explicit metadata checksums.
2. **Local filesystem volume (dev only)** — Zero external dependency for early local testing, though not horizontally portable without abstraction.

*Decision Criteria:* S3-compatible pre-signed upload support, zero/low cost for student demo deployment, Docker Compose reproducibility, and native SHA-256/ETag verification.

---

## 11. Phase Dependencies & Scope Split

- **Phase 1:** Minimal PostgreSQL migrations (`users`, `jobs`, `job_assignments`, core `audit_logs`), auth, RBAC, core job CRUD.
- **Phase 2:** Extended migrations (`job_checklist_items`, `notes`, `operations`, `conflicts`, `attachments`, `change_feed`, `field_history`), server-side versioning.
- **Phase 3–4:** React PWA, IndexedDB atomic projection + operation queue, immutable sent payloads, multi-tab lock.
- **Phase 5:** Bidirectional push/pull sync engine, transactional idempotency, **conservative conflict detection**.
- **Phase 6:** Conflict hardening, **field-history safe merges**, supervisor conflict resolution UI.
- **Phase 7–9:** Reliable attachments, failure simulation suite, Docker/CI/deployment.

---

## 12. Open Decisions

1. **Authentication Mechanism (Resolved in Phase 1):** Implemented as an **HttpOnly `SameSite=Lax` cookie holding a signed HS256 JWT** paired with a JWT-bound **`X-CSRF-Token` double-submit CSRF cookie/header check** on state-changing requests (`POST`, `PATCH`, `DELETE`).
2. **Field Worker Job Metadata Edits (Resolved in Phase 1):** Under least-privilege, `FIELD_WORKER` updates are restricted to `status` (`ASSIGNED -> IN_PROGRESS -> COMPLETED`) on assigned jobs; `priority`, `title`, `description`, `equipmentId`, `location`, and `dueDate` are restricted to `ADMIN` and `SUPERVISOR`.
3. **Completed Job Reopening (Resolved in Phase 1):** Only `ADMIN` and `SUPERVISOR` may transition `COMPLETED -> IN_PROGRESS`; `FIELD_WORKER` requests are rejected (`403 REOPEN_REQUIRES_SUPERVISOR`).
4. **Logout With Pending Offline Operations (Resolved in Phase 3):** Signing out when `PENDING_SYNC` operations exist displays an explicit warning and preserves queued pending operations safely inside the user's partitioned IndexedDB (`fieldsync_db_<userId>`) rather than discarding them; another user signing in opens a separate partitioned DB.
5. **Object Storage Provider (Resolved):** Implemented pluggable `local` disk adapter (default for local dev/Docker) and S3-compatible adapter (`@aws-sdk/client-s3`, `forcePathStyle: true`) supporting Supabase Storage in production and optional MinIO locally.
6. **PWA Service Worker Tooling (Resolved in Phase 3):** Implemented a lightweight custom `client/public/service-worker.js` caching only static app-shell assets and explicitly bypassing all `/api/` routes.
