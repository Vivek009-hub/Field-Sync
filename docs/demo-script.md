# FieldSync — Live Two-Device End-to-End Demo Script

> Automated CI equivalent: [client/tests/e2e/pwa-demo-rehearsal.spec.js](file:///client/tests/e2e/pwa-demo-rehearsal.spec.js)

## Prerequisites (Local Demo Environment)
1. PostgreSQL 17 running locally (`fieldsync_dev` configured in `server/.env`).
2. Migrate and seed demo accounts (`admin@fieldsync.local`, `supervisor@fieldsync.local`, `worker1@fieldsync.local`, `worker2@fieldsync.local`):
   ```bash
   cd server
   npm run migrate
   npm run seed
   npm start
   ```
3. Build and serve production PWA shell:
   ```bash
   cd client
   npm run build
   npm run preview -- --host 127.0.0.1 --port 4173
   ```

---

## Walkthrough Steps

### 1. Admin & Supervisor Dispatch (`Device A` — Desktop)
1. Open `http://127.0.0.1:4173` and sign in as `supervisor@fieldsync.local`.
2. In **Supervisor Dispatch & Server Progress**, click **`+ Create Job`**, enter title/equipment/location, assign **`Alex Worker (worker1@fieldsync.local)`**, and click **Create Job on Server**.
3. Point out the transparency notice confirming Supervisor metrics show synced server snapshots only — unsent offline edits on worker devices are private until synced.

### 2. Worker Offline Fieldwork, Photo Capture & Browser Restart (`Device B` — Mobile / Incognito Profile)
1. Open an isolated Chromium window (`390x844` mobile viewport) at `http://127.0.0.1:4173` and sign in as `worker1@fieldsync.local`.
2. Verify Service Worker registration (`Online (Server Verified)` and `Persistent` / `Best-Effort` storage status) and select the assigned job.
3. Open DevTools -> **Network -> Offline** (`Offline` badge appears immediately).
4. Click **`Start Inspection (IN_PROGRESS)`**, add an inspection note (`Save Note Locally`), and attach a PNG photo via **`Add Attachment`**.
5. Reload offline (`F5`), then close the browser window completely and reopen it while still offline: all status changes, notes, `PENDING` queue items, and attachment SHA-256 metadata/blobs remain intact in IndexedDB (`fieldsync_db_<worker1Id>`).

### 3. Lost Acknowledgement & Interrupted Attachment Recovery
1. Restore network connectivity (optionally throttling/blocking the first `/api/sync/push` response or `/api/attachments/*/upload` in DevTools).
2. Open **Sync Center**: observe exact persisted counts (`Retryable Fail` when interrupted), click **`Retry All Retryable`** / **`Sync Now`**.
3. Even when the server applied the batch before a dropped ACK, idempotent `operationId` replay returns `duplicate: true` (`0` duplicate notes or status skips), and the attachment completes `/initiate -> /upload -> /finalize` to `UPLOADED` (`VERIFIED`).
4. Verify `Device A` (Supervisor) clicks **`Sync Now`** and sees `IN_PROGRESS`, the inspection note, and **`Download Verified File`**.

### 4. Competing Conflict -> Three-Way Review -> Convergence
1. Put `Device B` (Worker 1) back **Offline** at `v3` (`IN_PROGRESS`).
2. On `Device A` (Supervisor, **Online**), click **`Complete Inspection (COMPLETED)`** advancing the server to `v4`.
3. On `Device B` (offline at stale `baseVersion: 3`), click **`Complete Inspection (COMPLETED)`**, then restore `Device B` online.
4. `Device B` displays **`Sync State: CONFLICT_DETECTED`** (and **`CONFLICT`** in Operation Queue Inspector) with zero silent overwrite.
5. On `Device A`, click **`Refresh Conflicts`** inside **Supervisor Conflict Review**, inspect the three-way **Base vs Server vs Incoming** comparison, and click **`Accept Server`** (or **`Manual Override`**).
6. On `Device B`, click **`Sync Now`**: `Device B` pulls `resolvedOperations` (`CONFLICT -> ACKNOWLEDGED`), updates canonical snapshot to `v4` (`COMPLETED`), and drops to **`0 Pending Changes`**.
