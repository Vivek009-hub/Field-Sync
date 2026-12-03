# FieldSync Client (`client/`)

> **Status: Phase 3 Implemented** — React + Vite + JavaScript/JSX + Tailwind CSS PWA with Service Worker app-shell caching, account-partitioned Dexie/IndexedDB persistence, canonical snapshot + pending-op projection replay, atomic local edit service, storage persistence/quota handling, Vitest unit tests, and Playwright offline E2E verification.
> **Deferred:** Phase 4 operation queue lifecycle/multi-tab lock, Phase 5 bidirectional sync engine, Phase 6 conflict UI, and Phase 7 attachments are not implemented yet.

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

# Run Vitest unit tests (fake-indexeddb)
npm test

# Run Playwright offline persistence E2E tests (requires backend + Postgres running or webServer)
npm run test:e2e
```

## Local Persistence, Device Trust & Account Isolation

- **Account Partitioning:** Each authenticated user gets an isolated IndexedDB database (`fieldsync_db_<userId>`). Switching accounts opens a separate database so cached snapshots and pending edits never leak across users.
- **No Token Storage:** Auth uses server-issued `HttpOnly` cookies; no JWTs or passwords are stored in `IndexedDB` or `localStorage`. A non-secret `fieldsync_device_meta` record stores only the active user's public profile (`id`, `name`, `email`, `role`) so offline browser restarts can reopen the previously bootstrapped local workspace.
- **Offline Prerequisite:** Initial sign-in and job bootstrap require an online connection; offline access works on any previously bootstrapped account on the device.
- **Logout Safeguard:** Signing out when `PENDING_SYNC` operations exist warns the user and preserves pending changes safely under their partitioned `fieldsync_db_<userId>` rather than silently discarding them.
- **Browser Eviction & Quota Handling:** On startup, the client requests `navigator.storage.persist()` and displays persistence status (`Persistent` vs. `Best-Effort`). Because browsers may still evict non-persisted storage under disk pressure and PWAs cannot run arbitrary background sync when closed, users should verify `0 Pending Changes` before clearing browser data. Any `QuotaExceededError` or failed Dexie transaction aborts atomically and surfaces an explicit error banner without showing a false saved confirmation.

See [../docs/architecture.md](../docs/architecture.md) and [../docs/sync-protocol.md](../docs/sync-protocol.md) for full design details.
