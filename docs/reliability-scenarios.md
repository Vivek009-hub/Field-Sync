# FieldSync — Reliability Scenarios & Definition of Done

> **Phase 8 Verification Update** — All 14 fault scenarios and Definition of Done criteria below have been implemented and verified across Vitest (`fake-indexeddb` + fault-injecting transport), Supertest + PostgreSQL 17 (`ENABLE_FAULT_INJECTION=true` test/dev-only harness), and Playwright multi-context Chromium E2E tests. Exact measured metrics and reproducible commands are recorded in [docs/phase-reports/phase-8.md](phase-reports/phase-8.md).

---

## 1. Failure Scenario Test Matrix

The 12 core scenarios below map directly to FieldSync's engineering guarantees, plus two additional scenarios covering multi-tab concurrency and account revocation from the architecture specification.

| # | Scenario | Setup | Failure Injection | Expected Behavior | Planned Test Level |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | **Offline edit & local persistence** | Worker signed in; job cached in IndexedDB (`v4`). | Set browser/network offline; worker updates status, checklist item, and note. | Atomic IndexedDB transaction persists both `jobs_projection` and `PENDING_SYNC` operations; UI reflects changes immediately and shows pending sync badge. | Unit (IDB store) + E2E (Playwright) |
| **2** | **Refresh while offline** | Offline edits made in Scenario 1 (`PENDING_SYNC` in queue). | Reload browser page (`F5`) while still offline; Service Worker serves app shell. | App loads offline shell, reads `jobs_projection` and `operations_queue` from IndexedDB, preserves all edits and pending counts; zero data loss. | E2E (Playwright) |
| **3** | **Browser restart recovery** | Multiple edits queued (`PENDING_SYNC` or interrupted mid-`SYNCING`). | Close browser/tab completely, reopen app, and restore network. | Any leftover `SYNCING` ops reset safely to `PENDING_SYNC` with original `operationId`; queue drains to server on reconnect. | E2E (Playwright) + Manual |
| **4** | **Duplicate operation request** | Client queues `op-101` (`baseVersion: 4`). | Replay the exact same `POST /api/sync` payload with `op-101` twice consecutively or concurrently. | `operations.operation_id` unique constraint prevents re-execution; first commits `v5`, second returns stored `outcome_payload` (`duplicate: true`); **0 duplicate side effects**. | Integration (Supertest + PG) |
| **5** | **Server applied op, response lost** | Client dispatches `op-101` (`SYNCING`). | Server commits `v4 -> v5` and `op-101` in PostgreSQL, then proxy/test harness drops HTTP response before client receives `200 OK`. | Client keeps `op-101` unacknowledged, retries with same `operationId`; server returns stored ack (`resultVersion: 5`); client marks `SYNCED` with 0 duplicate updates. | Integration + E2E Fault Simulation |
| **6** | **Network drops during a batch** | Client queues 5 operations across jobs (`op-1`..`op-5`) and starts batch sync. | Interrupt connection mid-processing or split across two batches where first 2 commit and remaining 3 fail/timeout. | Committed ops receive stored duplicate acks on retry; remaining ops resume in order; no op is lost or duplicated. | Integration + E2E Fault Simulation |
| **7** | **Server unavailable** | Client online (`navigator.onLine === true`) with pending ops. | Backend server stopped or returning `503 Service Unavailable`. | Health/sync probe detects unreachable server; UI does **not** report `Synced`; ops remain `PENDING_SYNC`/`SYNC_FAILED` (`retryable: true`) and retry later. | E2E (Playwright) + Integration |
| **8** | **Concurrent edits from two clients** | Device A and Device B both cache Job `102` (`v5`). | Device A syncs `priority: HIGH` (`v5 -> v6`); Device B offline edits `priority: LOW` (`baseVersion: 5`) and reconnects. | Server detects `baseVersion` mismatch, prevents silent overwrite, creates `SAME_FIELD_CONFLICT` record (`OPEN`), and surfaces `CONFLICT_DETECTED` to Device B / Supervisor. | Integration + Multi-Context E2E |
| **9** | **Repeated retryable failures & recovery** | Client has queued operations. | Fault proxy injects `503` / timeout 4 times in a row, then restores `200 OK`. | Client applies bounded exponential backoff with jitter (`1s, 2s, 4s, ...`, capped) without freezing UI or hammering server; queue drains completely once server recovers. | Unit (RetryManager) + E2E |
| **10** | **Clock skew** | Device A clock set `-2 hours`; Device B clock set `+3 hours` relative to server UTC. | Device B (future clock) edits first; Device A (past clock) edits concurrently from stale `baseVersion` and syncs second. | Server uses `baseVersion`, `field_history`, and server `processed_at` / `change_feed.seq`; `createdAt` skew never causes stale data to silently win. | Integration + Unit |
| **11** | **Delete vs. offline edit** | Job `102` (`v5`) cached on Worker device. | Supervisor soft-deletes Job `102` (`deleted_at` set, `v6`); Worker edits Job `102` offline (`baseVersion: 5`) and syncs. | Server rejects silent resurrection, preserves `deleted_at`, creates `DELETE_CONFLICT` record with Worker's `incoming_data`, and notifies Worker/Supervisor. | Integration + E2E |
| **12** | **Attachment upload interruption** | Worker attaches 2 MB inspection photo offline (`PENDING_UPLOAD`). | Begin upload on reconnect; abort network at 50% transfer, then restore connectivity. | Attachment stays `UPLOAD_FAILED` / `PENDING_UPLOAD` (never shown as `VERIFIED`); local `Blob` survives; retry completes upload, verifies SHA-256 checksum, and transitions to `VERIFIED`. | Integration + E2E (Phase 7/8) |
| **13** | **Multi-tab sync lock contention** *(extra)* | Same user opens FieldSync in Tab A and Tab B with queued ops. | Both tabs regain connectivity simultaneously. | Only one tab acquires Web Lock / IDB lease and runs push/pull; second tab skips duplicate dispatch and updates UI from shared IndexedDB state. | Unit + E2E |
| **14** | **Account switch / revocation** *(extra)* | Worker 1 caches assigned jobs in IndexedDB; token revoked or Worker 1 logs out. | Server returns `401`/`403` on sync or Worker 2 signs in on same browser. | Sync stops retrying `401` immediately; Worker 1's cached snapshots are isolated/cleared so Worker 2 never sees Worker 1's jobs. | Integration + E2E |

---

## 2. Target Definition of Done (Measurable Success Criteria)

FieldSync will be considered reliable only when **automated tests in Phases 5–8** verify all of the following target thresholds (none are claimed in Phase 0):

1. **Zero Lost Acknowledged Operations:** `0` acknowledged operations lost across all tested refresh, restart, and network-drop failure scenarios.
2. **Zero Duplicate Side Effects:** `0` duplicate domain mutations across all tested duplicate-replay, lost-response, and partial-batch scenarios.
3. **Queue Durability:** `100%` of locally confirmed offline edits survive page refresh and browser restart in Playwright E2E tests.
4. **Eventual Convergence:** `100%` of valid queued operations drain and converge client + server canonical state once server/network recover and no blocking conflicts or permanent errors remain.
5. **No Silent Overwrites or Resurrections:** `100%` of seeded concurrent same-field conflicts and delete-vs-edit scenarios either perform an explicit safe merge (Phase 6) or create a visible, resolvable `conflicts` record.
6. **Honest Attachment State:** `0` instances where an unconfirmed or interrupted attachment displays `VERIFIED` / uploaded status in the UI or database.
7. **Permanent Error Isolation:** Invalid/unauthorized operations (`400`/`403`/`422`) transition cleanly to `SYNC_FAILED` (`retryable: false`) without entering an infinite retry loop or blocking unrelated entities.

---

## 3. Target Metrics to Measure in Phase 8

Metrics will be collected from repeatable automated test runs (never fabricated):

- **Reliability Metrics:**
  - Acknowledged operations lost (target: `0`)
  - Duplicate side effects under replay (target: `0`)
  - Sync recovery success rate after simulated interruptions (target: `100%`)
  - Attachment upload recovery success rate (target: `100%`)
  - Percentage of valid operations successfully synchronized
- **Conflict Metrics:**
  - Conflict detection accuracy on seeded conflict scenarios (target: `100%`)
  - Count of safely auto-merged non-overlapping edits (Phase 6) vs. conflicts routed to supervisor review
- **Performance Metrics:**
  - Local edit persistence latency (IndexedDB write + projection update)
  - Batch sync round-trip latency & queue drain time for N queued operations (e.g., 50 / 200 operations)
  - IndexedDB storage footprint per cached job + attachments

---

## 4. Resolved Decisions & Documented Browser Limitations (Phase 8)

1. **Max Retry Ceiling vs. Active Slow Poll (Resolved):** Operations experiencing retryable `5xx` / `429` / network failures remain in `RETRY_WAIT` under bounded exponential backoff + jitter (`1s -> 60s` cap) while the app is open, with explicit manual **Retry** and **Discard** inspector controls.
2. **Fault-Injection Harness Design (Resolved):** Server faults use `server/src/middleware/faultInjection.js` (`ENABLE_FAULT_INJECTION`, explicitly blocked in `NODE_ENV=production` at env validation and middleware boundary); client/E2E faults combine `client/tests/helpers/faultHarness.js` (`Mulberry32` seeded PRNG) and Playwright context route interception.
3. **Browser Storage Eviction & Closed-App PWA Limitations:**
   - FieldSync calls `navigator.storage.persist()` on startup and surfaces `Persistent` vs `Best-Effort` status, but non-persisted IndexedDB storage can still be evicted by the browser/OS under disk pressure, and incognito/private windows wipe local IndexedDB state on close.
   - Web Service Workers cache the static app shell (`vite-plugin`/SW) without relying on non-universal Background Sync APIs (`SyncManager`), so queued operations drain on startup, `online` transitions, post-edit, manual triggers, and the 30s active-app timer while at least one app tab stays open. Users must verify `0 Pending Changes` before clearing browser storage or closing after offline fieldwork.
