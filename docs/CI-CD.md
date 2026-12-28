# FieldSync — CI/CD Pipeline & Production Deployment Architecture

This document describes FieldSync's continuous integration pipeline, branching and merge discipline, dependency security controls, multi-provider production topology, deployment safeguards, verification procedures, and rollback runbook.

> **Verification Boundary:** Workflow definitions, Dockerfiles, Compose configuration, package manifests, database scripts, and `client/vercel.json` are documented directly from repository files. External platform dashboard settings (GitHub branch protection rules, Render auto-deploy policies, Vercel project build settings, Neon branch/compute configuration, and Supabase Storage bucket quotas) live outside the repository and must be verified directly in each provider's control panel.

---

## 1. CI/CD Architecture

FieldSync uses a gated workflow that separates local development on isolated databases, pull-request validation on GitHub Actions, post-merge CI verification on `main`, and production hosting across specialized managed services:

1. **Local Development & Verification:** Developers work on short-lived branches off `main` using local Node.js (`22.14.0`), local disposable PostgreSQL (`fieldsync_dev` and `fieldsync_test`), `STORAGE_PROVIDER=local` (or local Docker Compose + optional MinIO), Vitest (`5.1.2`), Vite production builds, and Playwright E2E tests.
2. **Pull Request & Push CI ([.github/workflows/ci.yml](../.github/workflows/ci.yml)):** Every PR targeting `main` and every push to `main` triggers **FieldSync CI**, running backend migrations/tests against an ephemeral `postgres:17.4-alpine` container, frontend unit/chaos/UI tests + Vite build, full-stack Playwright E2E against the built `client/dist` bundle, Docker image builds for both `server` and `client`, `npm audit --audit-level=high` security scans, and a final `Release Readiness Gate` (`deploy-gate`).
3. **Production Delivery:**
   - **Backend (`Render`):** Configured with Docker runtime (`./server/Dockerfile`) and `After CI Checks Pass` auto-deploy policy on `main`. Schema migrations (`node src/db/migrate.js`) run explicitly against **Neon PostgreSQL 17**, and private attachment binaries route through `@aws-sdk/client-s3` to **Supabase Storage**.
   - **Frontend (`Vercel`):** Builds and serves the React 19 / Vite PWA static bundle from `client/` and proxies `/api/:path*` same-origin to the Render backend via [client/vercel.json](../client/vercel.json).

```mermaid
flowchart LR
    subgraph Dev["Local Development"]
        FB["Feature Branch"] -->|"Vitest / Playwright / Local PG"| PR["Pull Request -> main"]
    end

    subgraph GH["GitHub Actions: FieldSync CI"]
        direction TB
        J1["server-tests<br/>(postgres:17.4-alpine -> migrate:test -> npm test)"]
        J2["client-tests-and-build<br/>(npm test -> vite build -> artifact: client-dist)"]
        J3["docker-build<br/>(server & client Dockerfiles)"]
        J4["security-audit<br/>(npm audit --audit-level=high)"]
        J5["e2e-tests<br/>(needs server-tests + client-dist -> migrate & seed -> Playwright)"]
        GATE["deploy-gate (Release Readiness Gate)<br/>always(): requires all 5 upstream jobs = success"]
        J1 --> J5
        J2 -->|"client-dist"| J5
        J1 --> GATE
        J2 --> GATE
        J3 --> GATE
        J4 --> GATE
        J5 --> GATE
    end

    PR -->|"PR checks"| GH
    GH -->|"Squash Merge -> main"| MAIN["main Branch"]
    MAIN -->|"Push CI run"| GH

    subgraph Prod["Production Hosting"]
        direction TB
        VERCEL["Vercel CDN (Frontend PWA + /api/* Rewrites)"]
        RENDER["Render Web Service (server/Dockerfile)<br/>Auto-Deploy: After CI Checks Pass"]
        NEON[("Neon PostgreSQL 17<br/>(Migrations 001-004)")]
        SUPA[("Supabase Storage<br/>(Private Bucket via S3 API)")]
        VERCEL -->|"Same-Origin Rewrite /api/*"| RENDER
        RENDER -->|"Parameterized SQL (pg)"| NEON
        RENDER -->|"Private Put/Head/Get/Delete (@aws-sdk/client-s3)"| SUPA
    end

    MAIN -.->|"Git Push Trigger (Independent unless gated)"| VERCEL
    GATE -->|"CI Checks Passed"| RENDER
```

---

## 2. Git Branching Strategy

| Practice | Policy |
| :--- | :--- |
| **Main Production Branch (`main`)** | Long-lived protected integration branch representing production-ready code. Direct pushes to `main` are disallowed by repository policy. |
| **Feature & Maintenance Branches** | All changes originate on focused branches named by scope (e.g., `feat/<topic>`, `fix/<topic>`, `chore/<topic>`, such as `chore/ci-cd-hardening`). |
| **Pull Requests** | Every change enters `main` via a Pull Request reviewed against functional correctness, security constraints, and migration safety. |
| **Branch Protection *(GitHub Dashboard Policy)*** | Configured to block direct commits/force-pushes to `main`, require a Pull Request prior to merging, and require status checks to pass before merge. *(Verified in GitHub Settings; not enforced by local Git files alone.)* |
| **Required Status Checks** | Before merging to `main`, **FieldSync CI** must succeed across all required CI jobs (`server-tests`, `client-tests-and-build`, `docker-build`, `security-audit`, `e2e-tests`, and `deploy-gate`). |
| **Squash Merging** | PRs are squash-merged into `main` to maintain a clean, linear commit history where each commit corresponds to a single reviewed change unit that can be cleanly reverted if needed. |

---

## 3. GitHub Actions Pipeline

Workflow file: [.github/workflows/ci.yml](../.github/workflows/ci.yml)
- **Triggers:** `push` on `[main]` and `pull_request` on `[main]`.
- **Permissions:** Least-privilege `permissions: contents: read`.
- **Concurrency:** `group: fieldsync-ci-${{ github.workflow }}-${{ github.ref }}` with `cancel-in-progress: true` cancels superseded runs when new commits are pushed to the same PR/branch.
- **Runtime Baseline:** `ubuntu-24.04`, Node.js `22.14.0`, `npm ci` clean installs.

### Pipeline Jobs

| Job ID | Display Name | Upstream `needs` | Service / Environment | Key Steps & Failure Conditions |
| :--- | :--- | :--- | :--- | :--- |
| `server-tests` | Server Migrations & PostgreSQL Integration Suite | None (parallel root) | `postgres:17.4-alpine` (`fieldsync_test`), `NODE_ENV=test`, local disk attachments | Syntax check (`node --check src/server.js`, `src/app.js`, `src/config/env.js`), `npm run migrate:test`, full sequential Vitest integration & reliability suite (`npm test`, `fileParallelism: false`). Fails on any syntax, migration, schema, RBAC, sync, conflict, attachment, or reliability assertion failure. |
| `client-tests-and-build` | Client Unit, Chaos, UI Tests & Production Build | None (parallel root) | `client/` workspace, `jsdom` + `fake-indexeddb` | `npm ci`, `npm test` (Vitest unit, chaos & UI tests), `npm run build` (`vite build`), uploads `client/dist` artifact (`name: client-dist`, 7-day retention). |
| `docker-build` | Docker Build Verification | None (parallel root) | Docker Buildx (`timeout-minutes: 15`) | Builds `fieldsync-api:ci` from `./server/Dockerfile` and `fieldsync-web:ci` from `./client/Dockerfile`. Catches Dockerfile syntax errors, lockfile drift (`npm ci --omit=dev` / `npm ci`), missing copied sources, or container build regressions. |
| `security-audit` | Dependency Security Audit | None (parallel root) | `timeout-minutes: 10` | Runs `npm ci` + `npm audit --audit-level=high` independently in both `server/` and `client/`. Fails the build immediately if any high or critical vulnerability is present in runtime or dev dependencies. |
| `e2e-tests` | Full-Stack Playwright E2E Suite | `server-tests`, `client-tests-and-build` | `postgres:17.4-alpine` (`fieldsync_dev`), `NODE_ENV=development` | Installs `server` and `client` deps, downloads `client-dist` artifact so E2E tests test the exact production Vite build, runs `npm run migrate` and `npm run seed` against ephemeral CI Postgres, installs Playwright Chromium (`--with-deps`), and runs `npm run test:e2e`. |
| `deploy-gate` | Release Readiness Gate | `server-tests`, `client-tests-and-build`, `e2e-tests`, `docker-build`, `security-audit` | `if: ${{ always() }}` | Inspects `result` of all 5 upstream jobs and exits `1` unless every single upstream job finished with `success`. Prevents skipped, cancelled, or failed upstream checks from allowing a green gate. |

### Execution Flow, Isolation & Artifacts
- **Parallel Root Execution:** `server-tests`, `client-tests-and-build`, `docker-build`, and `security-audit` start immediately in parallel.
- **Database Isolation:** Ephemeral `postgres:17.4-alpine` service containers run inside the GitHub runner (`127.0.0.1:5432`) with CI-only passwords (`fieldsync_ci_password`) and dedicated databases (`fieldsync_test` for integration tests, `fieldsync_dev` for E2E). Production **Neon PostgreSQL** and **Supabase Storage** credentials are never referenced or accessible in CI.
- **Artifact Sharing:** `client-tests-and-build` builds `client/dist` once and uploads `client-dist` so `e2e-tests` runs Playwright against the identical production bundle (`vite preview`) rather than rebuilding differently.

---

## 4. Dependency Security

### Vulnerability Remediation History
During security hardening on `chore/ci-cd-hardening`, `npm audit` identified high and critical vulnerabilities:
1. **Vitest / `@vitest/mocker` / `tinypool` (Frontend & Backend):** Critical prototype pollution RCE advisories in `tinypool` (`<= 2.1.1`) and path-traversal/mock-injection advisories in `@vitest/mocker` (`<= 4.1.11`). Remediated by upgrading `vitest` from `3.2.7` (`^3.0.7`) to `5.1.2` (`^5.1.2`) in both [client/package.json](../client/package.json) and [server/package.json](../server/package.json), keeping Node `22.14.0` and Vite `6.4.6` (`^6.4.0` peer satisfied).
2. **Zod Memory Exhaustion (Backend):** High-severity memory exhaustion advisory in `zod < 4.6.6`. Remediated by upgrading `zod` from `3.25.76` (`^3.24.2`) to `4.6.7` (`^4.6.7`) in [server/package.json](../server/package.json), migrating `z.record(z.any())` to explicit key-value `z.record(z.string(), z.any())` in [server/src/routes/conflictRoutes.js](../server/src/routes/conflictRoutes.js) and [server/src/services/syncService.js](../server/src/services/syncService.js), auditing all env/route schemas, and adding [server/tests/zod4.validation.test.js](../server/tests/zod4.validation.test.js).

### Auditing Commands & Release Policy
- **Release Gate Policy:** High and critical vulnerabilities block CI in `security-audit` and therefore fail `deploy-gate`.
- **Standard Local & CI Commands** (run independently in `server/` and `client/`):
  ```bash
  # Full tree (matches CI security-audit job)
  npm audit --audit-level=high

  # Production runtime dependencies only
  npm audit --omit=dev --audit-level=high
  ```
- **Upgrade Hygiene:** Avoid blind `npm audit fix --force` or unverified dependency overrides. Upgrade lockfiles deliberately, verify peer compatibility (`vite`, `node`), run full unit/integration/E2E suites + Docker builds, and re-run both audit commands.

---

## 5. Production Deployment Architecture

| Component | Platform / Artifact | Configuration & Responsibilities |
| :--- | :--- | :--- |
| **Frontend PWA** | **Vercel** ([client/vercel.json](../client/vercel.json)) | Hosts the static Vite React 19 PWA (`client/dist`). Rewrites `/api/:path*` to `https://fieldsync-api-43hx.onrender.com/api/:path*` and falls back `/(.*)` to `/index.html` for SPA routing. No database or S3 secrets exist in `client/` or `VITE_*` variables. |
| **Backend API** | **Render** ([server/Dockerfile](../server/Dockerfile)) | Containerized Node.js `22.14.0-alpine` Express API running as non-root `USER node` on port `4000`, `NODE_ENV=production`, `npm ci --omit=dev`, Docker `HEALTHCHECK` against `/api/ready`, `TRUST_PROXY=1`, and `ENABLE_FAULT_INJECTION=false` (enforced fatal error if `true` in production). |
| **Primary Database** | **Neon PostgreSQL 17** | Managed PostgreSQL 17 storing users, jobs, assignments, checklist items, notes, `operations`, `conflicts`, `attachments` metadata, `audit_logs`, `field_history`, and `change_feed`. Schema versions `001`–`004` are applied via [server/src/db/migrate.js](../server/src/db/migrate.js). |
| **Object Storage** | **Supabase Storage (S3 API)** ([objectStorageAdapter.js](../server/src/storage/objectStorageAdapter.js)) | Configured via `STORAGE_PROVIDER=s3` using `@aws-sdk/client-s3` (`S3Client` with `forcePathStyle: true`, HTTPS-enforced endpoint, explicit region, server-only `STORAGE_S3_ACCESS_KEY`/`STORAGE_S3_SECRET_KEY`). Bucket `fieldsync-attachments` stays **private** (public access disabled; all downloads pass RBAC + assignment checks at `/api/attachments/:id/download`). |

### API Rewrites, CORS, Cookies & Environment Management
- **Same-Origin Vercel Rewrites:** Because [client/vercel.json](../client/vercel.json) rewrites `/api/:path*` to Render under the Vercel origin, browsers send `HttpOnly` JWT session cookies (`fieldsync_token`, `SameSite=Lax`, `Secure=true` when `COOKIE_SECURE=true`) and `fieldsync_csrf` / `X-CSRF-Token` headers seamlessly without third-party cookie blocking. *(Note: Local Nginx container in [client/nginx.conf](../client/nginx.conf) provides equivalent `/api/` proxying on port `8080`, plus explicit `no-cache` headers for `/service-worker.js` that should also be mirrored in Vercel settings/headers if strict CDN cache-bypass on SW updates is required.)*
- **CORS (`CORS_ORIGINS`):** Render sets `CORS_ORIGINS` strictly to the explicit HTTPS Vercel frontend origin(s) (never `*`; validated at startup in [server/src/config/env.js](../server/src/config/env.js)).
- **Environment Variable Reference:** See [server/.env.example](../server/.env.example), [.env.docker.example](../.env.docker.example), and [deployment.md](./deployment.md) for all required Render production keys (`NODE_ENV`, `DATABASE_URL`, `JWT_SECRET`, `COOKIE_SECURE`, `TRUST_PROXY`, `CORS_ORIGINS`, `STORAGE_PROVIDER`, `STORAGE_S3_*`, `ATTACHMENT_MAX_BYTES`).
- **Production Account Bootstrapping:** Never run `npm run seed` against Neon. Use [server/src/db/provisionUser.js](../server/src/db/provisionUser.js) (`npm run provision:user`), which refuses execution unless `NODE_ENV=production` and `DATABASE_URL` points to a `.neon.tech` host, enforces a >= 12-character password, and uses `ON CONFLICT (LOWER(email)) DO NOTHING`.

---

## 6. Deployment Safeguards

- **GitHub Branch Protection (Intended Policy):** PR-only merges to `main`, squash merging, and required **FieldSync CI** checks (`deploy-gate`) prevent unreviewed or broken code from landing on `main`.
- **Render Auto-Deploy Policy (`After CI Checks Pass`):** Render is configured to deploy the backend container on `main` only after post-merge GitHub CI checks pass, preventing broken backend migrations/code or vulnerable packages from shipping when CI fails.
- **Independent Vercel Deployment Behavior:** Unlike Render's CI-gated trigger, **Vercel's Git integration triggers production builds on `main` directly upon merge/push independently of GitHub Actions completion** unless an explicit Ignored Build Step or Vercel deployment protection rule is configured in the Vercel dashboard. Because PR branch protection already gates merges into `main` on passing CI checks, regressions are caught pre-merge; however, post-merge CI runs on `main` do not automatically pause a standard Vercel Git build.
- **Verification Caveat:** Local repository files cannot verify live provider dashboard toggles (GitHub Branch Protection, Render auto-deploy dropdowns, Vercel build filters, Neon PITR settings, or Supabase bucket policies); confirm these directly in each provider UI before release.

---

## 7. Production Smoke Testing

After deploying or updating production services (without using dev seeds or destructive test scripts), execute a non-destructive smoke check using a real provisioned account:

1. **Health & Readiness:**
   - Verify frontend loads over HTTPS at the Vercel URL (`200 OK`, no mixed-content errors).
   - Verify `GET https://<vercel-domain>/api/health` returns `200` (`status: "ok"`) and `GET https://<vercel-domain>/api/ready` returns `200` (`status: "ready"`, `database: "connected"`), confirming both Vercel `/api/*` rewrite routing and Render -> Neon connectivity.
2. **Authentication & Session Cookies:**
   - Sign in with a valid provisioned account via the UI (`POST /api/auth/login`) and confirm `GET /api/auth/me` returns the expected user (`200`), `HttpOnly` auth cookie + `fieldsync_csrf` are active, and an unauthenticated `GET /api/jobs` returns `401`.
3. **Role-Based Access Control (RBAC):**
   - Confirm an Admin can view Admin User Management, a Supervisor can create/assign a verification job, and a `FIELD_WORKER` receives `403` if attempting supervisor/admin-only actions or unassigned jobs.
4. **Attachment Storage (`Supabase S3`):**
   - Upload a small inspection image/note on a dedicated smoke-test job via `initiate -> upload -> finalize`, verify status becomes `VERIFIED`, download it via `/api/attachments/:id/download`, and verify byte/visual integrity.
5. **Offline Synchronization:**
   - Switch browser DevTools to **Offline**, record an inspection note/checklist update, verify `Pending Changes` increments and survives page reload (`IndexedDB`), restore network connectivity, and confirm queue drains cleanly to `0 Pending Changes`.
6. **Logout Isolation:**
   - Sign out (`POST /api/auth/logout` with `0 Pending Changes`), confirm auth cookies clear (`GET /api/auth/me` -> `401`) and previous user snapshots are no longer shown on login screen.

*(For storage-only backend verification prior to enabling Render traffic, the repository also provides opt-in `npm run test:s3:live` in [server/src/storage/s3SmokeTest.js](../server/src/storage/s3SmokeTest.js), which uploads and deletes only a single unique UUID test key in `finally`.)*

---

## 8. Rollback Procedures

| Failure Scenario | Safe Recovery Procedure |
| :--- | :--- |
| **Failed CI Checks (Pre-Merge or Post-Merge)** | Do **not** bypass `deploy-gate` or disable failing checks. Inspect failing GitHub Actions logs (`server-tests`, `client-tests-and-build`, `e2e-tests`, `docker-build`, or `security-audit`), fix the issue on a feature branch, and push an update or revert PR. Because Render deploys `After CI Checks Pass`, a failed post-merge CI run blocks Render backend rollout cleanly. |
| **Failed Frontend Deployment (Vercel)** | Use the Vercel Dashboard **Deployments -> Promote / Instant Rollback** to the last known-good production deployment, or revert the offending PR commit via a new PR into `main`. Verify `/api/health` proxy routing and Service Worker reload behavior afterward. |
| **Failed Backend Deployment (Render)** | In Render, redeploy / roll back to the previous healthy Docker deploy commit/image. Check `/api/ready` logs for startup validation errors (e.g., missing `STORAGE_S3_*`, `CORS_ORIGINS`, or `NODE_ENV=production` with `ENABLE_FAULT_INJECTION=true`). |
| **Dependency Regression** | Revert the dependency upgrade commit cleanly on a branch (`package.json` + `package-lock.json` together, plus any paired API compatibility edits like Zod schemas), run full Vitest + Playwright + Docker build + `npm audit` verification locally, and merge via PR. Do **not** pin insecure versions in production without compensating risk review. |
| **Database Migration Failure** | **Important:** **Reverting application code (`git revert` or Render rollback) does NOT reverse PostgreSQL schema migrations already recorded in `schema_migrations`.** Never run dev `migrations/rollback/*.sql` scripts against Neon production (they can drop tables/audit history). Instead: restore Neon from pre-migration backup/point-in-time recovery (PITR) if a bad partial migration occurred, or author an additive **forward-fix** SQL migration (`005_...sql`) that maintains backward compatibility with the running release. |
| **Production Configuration Errors** | Correct the misconfigured environment variable directly in Render (`DATABASE_URL`, `CORS_ORIGINS`, `STORAGE_S3_*`, `COOKIE_SECURE`, `TRUST_PROXY`) or Vercel (`vercel.json` destination URL) and restart/redeploy the affected service. Switching `STORAGE_PROVIDER` back to `local` does **not** migrate files already uploaded to Supabase Storage (or vice versa); reconcile stored keys separately before changing storage providers on live data. |

---

## 9. Developer Workflow

Use the following Git workflow locally (using disposable local databases only):

```bash
# 1. Start from an up-to-date main branch
git checkout main
git pull origin main

# 2. Create a scoped feature or fix branch
git checkout -b feat/my-change

# 3. Run local verification before committing
# (Against local fieldsync_test / fieldsync_dev ONLY — never Neon)
cd server && npm test && npm audit --audit-level=high
cd ../client && npm test && npm run build && npm audit --audit-level=high

# 4. Stage and commit changes cleanly
git add -A
git commit -m "feat: concise description of change"

# 5. Push branch and open Pull Request targeting main on GitHub
git push -u origin feat/my-change

# 6. After PR checks pass and PR is squash-merged on GitHub, sync local main
git checkout main
git pull origin main
git branch -d feat/my-change
```

---

## 10. Security Precautions

- **Secret Management:** Never commit `.env` files, `JWT_SECRET`, Neon `DATABASE_URL` strings, Supabase `STORAGE_S3_ACCESS_KEY`/`STORAGE_S3_SECRET_KEY`, or Render/Vercel tokens to Git. Secret templates live exclusively in [server/.env.example](../server/.env.example) and [.env.docker.example](../.env.docker.example). Backend `logger.js` automatically redacts tokens, passwords, cookies, DB URLs, and S3 keys.
- **Isolated Test Databases Only:** Automated tests (`npm test`, `migrate:test`, `npm run seed`, Playwright E2E) must **never** target Neon production (`DATABASE_URL` in CI/tests points strictly to disposable local or CI PostgreSQL containers). `seed.js` enforces `NODE_ENV=development` and `provisionUser.js` enforces `NODE_ENV=production` + `.neon.tech`.
- **Production Data & Storage Protection:** Do not reset, truncate, or seed Neon production data, and never weaken `public` bucket privacy or RBAC checks on Supabase Storage (`fieldsync-attachments`). Keep `ENABLE_FAULT_INJECTION=false` in production (startup throws fatally if enabled in `NODE_ENV=production`).
- **Safe Dependency Upgrades:** Validate npm registry metadata and peer constraints before upgrading (`vitest` / `zod`), audit with both `npm audit --audit-level=high` and `--omit=dev`, run full regression suites (`server`, `client`, Playwright E2E, Docker builds), and never bypass `security-audit` or `deploy-gate`.
