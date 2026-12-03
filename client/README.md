# FieldSync Client (`client/`)

> **Status: Phase 8 Implemented** — React + Vite + Tailwind CSS PWA with Service Worker app-shell caching, account-partitioned Dexie/IndexedDB v3 persistence (`canonicalJobs`, `jobProjections`, `operations`, `attachments`, `attachmentBlobs`), SHA-256 attachment verification & quota rollback, independent attachment queue coordinated with job operations, multi-tab Web Lock / fenced IDB lease coordination, bidirectional HTTP sync engine + initiate/upload/finalize recovery, Supervisor three-way `ConflictPanel`, Vitest chaos/benchmark unit suites, and full Playwright Chromium fault-matrix E2E verification.
> **Deferred:** Phase 9 Docker/CI/CD deployment is not implemented yet.

---

## Commands

Run from `client/`:

```bash
# Install dependencies
npm install

# Run Vite dev server (proxies /api -> http://localhost:4000)
npm run dev

# Build production PWA bundle
npm run build

# Preview built PWA bundle on port 4173
npm run preview

# Run Vitest unit & Phase 8 reliability chaos suites (fake-indexeddb)
npm test
npm run test:reliability

# Run all Playwright E2E suites (including Phase 8 reliability matrix; requires backend + Postgres)
npm run test:e2e
npm run test:e2e:reliability
```

## Local Persistence, Queue Locking & Account Isolation

- **Account Partitioning:** Each authenticated user gets an isolated IndexedDB database (`fieldsync_db_<userId>`). Switching accounts opens a separate database so cached snapshots and pending edits never leak across users.
- **No Token Storage:** Auth uses server-issued `HttpOnly` cookies; no JWTs or passwords are stored in `IndexedDB` or `localStorage`. A non-secret `fieldsync_device_meta` record stores only the active user's public profile (`id`, `name`, `email`, `role`) so offline browser restarts can reopen the previously bootstrapped local workspace.
- **Offline Prerequisite:** Initial sign-in and job bootstrap require an online connection; offline access works on any previously bootstrapped account on the device.
- **Logout Safeguard:** Signing out when `PENDING_SYNC` operations exist warns the user and preserves pending changes safely under their partitioned `fieldsync_db_<userId>` rather than silently discarding them.
- **Browser Eviction, Quota Handling & Closed-App Limits:** On startup, the client requests `navigator.storage.persist()` and displays persistence status (`Persistent` vs. `Best-Effort`). Non-persisted IndexedDB storage can still be evicted by the browser under OS/disk pressure, incognito sessions discard all local data on close, and PWAs cannot guarantee background sync execution once all app windows/tabs are closed (`30s` active-app timer + `online`/startup/post-edit triggers require an open tab). Users must verify `0 Pending Changes` before clearing site data or closing critical workflows. Any `QuotaExceededError` or failed Dexie transaction aborts atomically and surfaces an explicit error banner without false confirmation.

- **Multi-Tab Lock & Lease Limits:** Queue drainage acquires a `navigator.locks` exclusive lock (`ifAvailable: true`) where supported, falling back to a transactional IndexedDB lease (`syncLocks`) with TTL expiry and monotonic `fencingToken`. Web Locks release immediately on tab crash; the IndexedDB lease fallback relies on TTL expiry (`15s`) if a tab terminates abruptly before `finally` runs, and background tab timer throttling is guarded by fencing-token verification on release/renew.

See [../docs/architecture.md](../docs/architecture.md) and [../docs/sync-protocol.md](../docs/sync-protocol.md) for full design details.
