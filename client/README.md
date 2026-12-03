# FieldSync Client (`client/`)

> **Status: Phase 0 Placeholder — Nothing is implemented yet.**

This directory will house the offline-first **React Progressive Web App (PWA)** built with **JavaScript/JSX** (no TypeScript), **Vite**, **Tailwind CSS**, **IndexedDB** (`Dexie.js` recommended), and a **Service Worker** for offline app-shell caching.

## Planned Responsibilities (Phases 3–7)
- **Phase 3 (Frontend & Local Persistence):** React PWA shell, mobile-friendly inspection UI, account-scoped IndexedDB canonical snapshot cache, local projections, and offline status indicator.
- **Phase 4 (Operation Queue):** Atomic local projection + operation queue writes, immutable sent payloads, per-entity `predecessorOperationId` ordering, and multi-tab sync lock/lease.
- **Phase 5 (Synchronization Engine):** Bidirectional push/pull sync engine, bounded exponential backoff with jitter, authoritative acknowledgement handling, and pending-operation replay.
- **Phase 6 (Conflict UI):** Supervisor conflict review and resolution interface (`ACCEPT_SERVER`, `ACCEPT_INCOMING`, `MERGE_SELECTED`, `MANUAL_OVERRIDE`).
- **Phase 7 (Attachments):** Local attachment blob persistence, upload queue, retry recovery, and server-verified upload state.

See [docs/architecture.md](../docs/architecture.md) and [docs/sync-protocol.md](../docs/sync-protocol.md) for specifications.
