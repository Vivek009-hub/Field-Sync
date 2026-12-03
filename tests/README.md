# FieldSync Test Suite (`tests/`)

> **Status: Phase 0 Placeholder — Nothing is implemented yet.**

This directory will house automated tests and fault-injection simulations verifying FieldSync's durability, idempotency, concurrency, and recovery guarantees.

## Planned Structure & Responsibilities (Phases 1–8)
- `unit/` — Unit tests (Vitest + React Testing Library) for operation envelope validators, retry/backoff calculations, replay logic, and state transition rules.
- `integration/` — API and PostgreSQL transaction tests (Supertest) verifying RBAC, `UNIQUE (operation_id)` idempotency, row locking, and change-feed cursor consistency.
- `sync/` — Bidirectional push/pull and multi-tab lock simulations.
- `conflict/` — Seeded concurrent edit, state-transition, assignment, and tombstone-deletion conflict tests.
- `failure-scenarios/` — Playwright E2E and fault-injection suites executing the matrix defined in [docs/reliability-scenarios.md](../docs/reliability-scenarios.md) (offline edits, refresh/restart recovery, dropped responses, partial batches, clock skew, and attachment upload interruptions).

See [docs/reliability-scenarios.md](../docs/reliability-scenarios.md) for the test matrix and target Definition of Done criteria.
