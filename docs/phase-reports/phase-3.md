# Phase 3 Report — Frontend PWA & Local Persistence

**Status:** Completed  
**Date:** 2026-12-03

---

## 1. Summary of Implemented Scope

Phase 3 delivers the React + Vite + Tailwind CSS Progressive Web App in `client/` with Service Worker app-shell caching, account-partitioned Dexie/IndexedDB persistence, canonical snapshot + pending-operation replay, atomic local edits (`localEditService`), storage persistence/quota error handling, Vitest unit tests, and Playwright offline/restart E2E verification against the real Express + PostgreSQL 17 server. No Phase 4 queue management or Phase 5 production sync endpoints were started.

---

## 2. Changed & Created Files

### Client Package, Build & PWA Shell
- `client/package.json`, `client/package-lock.json`, `client/vite.config.js`, `client/vitest.config.js`, `client/playwright.config.js`
- `client/index.html`, `client/src/index.css`, `client/src/main.jsx`
- `client/public/manifest.json`, `client/public/icon.svg`, `client/public/service-worker.js` — App-shell caching only (`/` + `/index.html` + `/assets/*` parsed on install, matched with `{ ignoreVary: true }`); explicitly bypasses all `/api/` requests.

### IndexedDB Persistence, Replay & Services
- `client/src/db/database.js` — Account-partitioned Dexie DB (`fieldsync_db_<userId>`), non-secret `fieldsync_device_meta` active-account pointer (zero tokens stored), `requestStoragePersistence()`, and `getOrCreateDeviceId()`.
- `client/src/db/projectionReplay.js` — Pure `computeJobProjection(canonicalJob, pendingOps)` keeping `serverVersion` strictly separate from optimistic local state (`pendingOpCount`, `syncStatus`) and business `status`.
- `client/src/services/localEditService.js` — Atomic Dexie `rw` transactions writing both durable draft operation (`operations`) and updated projection (`jobProjections`) together, `bootstrapSnapshotsIntoDb` (replays pending ops on refresh rather than overwriting), and `PersistenceError` handling for `QuotaExceededError` / aborted transactions.
- `client/src/services/apiClient.js` — Cookie-authenticated fetch wrapper (`credentials: 'include'`), in-memory CSRF header propagation, and `/api/health` server reachability probe.
- `client/src/hooks/useFieldSyncDb.js` — Live Dexie reactive hooks (`useLiveQuery`).

### UI Components
- `client/src/App.jsx`, `client/src/features/auth/LoginPage.jsx`, `client/src/features/sync/StatusBar.jsx`, `client/src/features/jobs/JobList.jsx`, `client/src/features/jobs/JobDetail.jsx`.

### Backend Bootstrap Read Enrichment & Config
- `server/src/repositories/jobRepo.js` — Enriched `findAll` and `findById` read queries to return `checklistItems` and `notes` for authorized bootstrap.
- `server/.env` & `server/.env.example` — Added Vite preview origin (`http://localhost:4173`, `http://127.0.0.1:4173`) to `CORS_ORIGINS`.

### Tests & Documentation
- `client/tests/localPersistence.test.js` — 5 Vitest unit tests (`fake-indexeddb`).
- `client/tests/e2e/offline-persistence.spec.js` — Playwright E2E suite against real Express + PostgreSQL + built Vite preview shell.
- `README.md`, `client/README.md`, `docs/architecture.md` — Updated Phase 3 status, local device trust / logout / eviction documentation.

---

## 3. Architecture Decisions & Resolved Issues

1. **Zero Token Storage + Offline Restart:** Auth relies on server `HttpOnly` cookies. A non-secret `fieldsync_device_meta` IndexedDB record stores only `{ id, name, email, role }` so reopening the browser while offline restores the previously bootstrapped `fieldsync_db_<userId>` workspace without storing JWTs or passwords in IndexedDB/localStorage.
2. **Service Worker Asset Caching (`Vary: Origin` Fix):** During E2E testing of offline reload, `vite preview` returned `Vary: Origin` on `/assets/*.js` and `/assets/*.css`, causing `caches.match(request)` to miss when `<script type="module" crossorigin>` sent an `Origin` header. Passing `{ ignoreVary: true }` and precaching `/assets/*` references parsed from `/index.html` during Service Worker `install` resolved offline reloads cleanly.
3. **Pending-Work Logout Safeguard:** Signing out when `PENDING_SYNC` operations exist displays a warning and preserves pending operations inside `fieldsync_db_<userId>` rather than discarding them; another user signing in opens their own `fieldsync_db_<user2Id>`.

---

## 4. Verification Evidence

- `client/` `npm run build` (`vite build`) — exited `0` (`dist/assets/index-D4QFlLIt.css`, `dist/assets/index-Co1-yP4D.js` built in `1.04s`).
- `client/` `npm test` (`vitest run`) — exited `0`: **5/5 unit tests passed** (`46ms`), verifying account partitioning, atomic projection+op writes, replay preservation on snapshot refresh, `QuotaExceededError` rollback, and deterministic replay ordering.
- `client/` `npm run test:e2e` (`playwright test`) — exited `0`: **1/1 E2E test passed (`8.0s`)** against live Express + PostgreSQL 17 + built Vite preview PWA:
  - Online sign-in & bootstrap (`worker1@fieldsync.local`), Service Worker activation, zero JWTs in `localStorage`.
  - Offline edits (status `ASSIGNED -> IN_PROGRESS`, checklist toggle, append-only note -> `3 Pending Changes`).
  - Offline `page.reload()` served by Service Worker app shell with all local projections and operations preserved.
  - Simulated `QuotaExceededError` -> red alert banner, zero false saved banner, pending count unchanged (`3`).
  - Complete browser shutdown & restart using the same persistent Chromium profile while still offline -> projection and pending operations restored.
  - Sign-out safeguard warning -> switch to `worker2@fieldsync.local` -> strict account isolation (`0 Pending Changes`, zero leaked jobs).
- `server/` `npm test` (`vitest run`) — exited `0`: **19/19 integration tests passed** (`15.60s`) after `jobRepo.js` bootstrap enrichment.

---

## 5. Limitations & Next Steps

- **Limitations:** Queued `PENDING_SYNC` operations remain local drafts until Phase 4/5 implement queue scheduling, multi-tab sync locking, and `POST /api/sync` / `GET /api/sync/changes`. Browser eviction remains possible if the OS/browser denies `navigator.storage.persist()` under extreme disk pressure.
- **Next Phase:** **Phase 4 — Persistent Operation Queue, Ordering & Multi-Tab Lock** (lifecycle transitions, immutable sent payloads, predecessor dependency gating, and Web Lock / IndexedDB lease coordination).
