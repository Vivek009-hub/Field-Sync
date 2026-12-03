# FieldSync — Production Deployment & Operations Runbook

## 1. Container Stack Overview

- **`web`** ([client/Dockerfile](file:///client/Dockerfile), [client/nginx.conf](file:///client/nginx.conf)):
  - Builds Vite production bundle on `node:22.14.0-alpine` and serves statically via non-root `nginxinc/nginx-unprivileged:1.27.5-alpine` on port `8080`.
  - Proxies `/api/` same-origin to `http://api:4000` so `HttpOnly` JWT cookies (`SameSite=Lax; Secure`) and CSRF protection work seamlessly without cross-origin credential complexity.
  - Configures `Cache-Control: no-cache, no-store, must-revalidate` on `/service-worker.js` so PWA shell updates propagate immediately, and `immutable` caching on hashed `/assets/*`.
- **`api`** ([server/Dockerfile](file:///server/Dockerfile)):
  - Runs on `node:22.14.0-alpine` as non-root `USER node`, with `NODE_ENV=production` and `/api/ready` Docker healthcheck.
  - Persists private uploaded attachments (when `STORAGE_PROVIDER=local`) in volume `/app/storage/attachments` owned by `node:node` (mode `0700`/`0755` private to container user; never publicly served).
- **`postgres`** (`postgres:17.4-alpine`):
  - Persistent `fieldsync_pgdata` volume with `pg_isready` healthcheck.
- **`migrate`**:
  - Explicit pre-start release container executing `node src/db/migrate.js` before `api` starts.
- **`minio`** *(optional `s3` profile)*:
  - Local S3-compatible object store enabled only with `docker compose --profile s3 up` when testing `STORAGE_PROVIDER=s3`.

---

## 2. Explicit Schema Migration, Backup & Rollback Policy

### Release Migrations
Run migrations explicitly before starting new application containers (automated by the `migrate` job in `docker-compose.yml` or executed via release command in PaaS):
```bash
docker compose run --rm migrate
# Or standalone against production DATABASE_URL:
cd server && npm run migrate
```
All migrations (`001`–`004`) are tracked inside `schema_migrations` using checksums (`server/src/db/migrate.js`) so running twice is idempotent and exits non-zero if any prior applied SQL file was tampered with.

### PostgreSQL Backup & Restore
Always back up before applying schema migrations in production:
```bash
# Logical backup (custom compressed format)
pg_dump "$DATABASE_URL" --format=custom --no-owner --no-acl -f "fieldsync_$(date -u +%Y%m%dT%H%M%SZ).dump"

# Restore into clean target database
pg_restore --clean --if-exists --no-owner --no-acl -d "$RESTORE_DATABASE_URL" fieldsync_backup.dump
```
For attachment durability, pair database backups with snapshots/replication of `/app/storage/attachments` (or bucket versioning on your S3-compatible provider).

### Rollback Rules
- **Production / Shared Environments:** **Never drop tables or columns destructively.** Roll back bad application releases cleanly to backward-compatible container tags and author forward-fix migrations (`005_...sql`) so `audit_logs`, `operations`, `conflicts`, and `field_history` remain intact.
- **Dev / Test Only:** Reversible down scripts live in `server/migrations/rollback/` (`004` -> `003` -> `002`).

---

## 3. Production Security, HTTPS & Resource Limits

1. **TLS & Same-Origin Reverse Proxy:** Terminate HTTPS (TLS 1.2/1.3) at your ingress load balancer / Caddy / Nginx proxy forwarding `X-Forwarded-Proto: https` and `X-Forwarded-For` to `web:8080` or `api:4000`.
2. **Proxy Trust & Rate Limiting:** Set `TRUST_PROXY=1` when `api` sits behind one reverse proxy hop (e.g., Compose `web` Nginx or cloud ingress) so `express-rate-limit` (`LOGIN_RATE_LIMIT_MAX`, default `10` attempts per `15m`) keys client IPs accurately rather than throttling the proxy IP.
3. **Cookies & CSRF:** Keep `COOKIE_SECURE=true` in HTTPS production and `CORS_ORIGINS` set strictly to your explicit HTTPS origin(s) (never `*`). State-mutating API endpoints enforce `X-CSRF-Token` verified against the signed JWT claim and `fieldsync_csrf` cookie.
4. **Payload Limits & Attachment Storage:**
   - JSON API limit: `BODY_LIMIT=100kb` (sync push batches capped at `MAX_SYNC_BATCH_SIZE = 25`).
   - Attachment binary upload limit: `ATTACHMENT_MAX_BYTES=10485760` (10 MB) aligned with Nginx `client_max_body_size 15m`.
   - Ensure host/volume permissions restrict `/app/storage/attachments` strictly to runtime UID (`node`), and keep S3 buckets private (blocked public ACLs, least-privilege IAM key for Put/Get/Head/Delete only).
5. **Fault Injection Disabled:** `ENABLE_FAULT_INJECTION=true` throws a fatal startup error when `NODE_ENV=production`. Never enable fault middleware in production.
6. **Structured Logging & Privacy:** Server emits single-line JSON logs with `timestamp`, `level`, `event`, `requestId`, `userId`, `statusCode`, `durationMs`, and `operationIds` on push/conflict/attachment requests. Passwords, JWTs, cookies, CSRF tokens, and connection strings are redacted (`logger.js`), and offline operation payloads / attachment contents are excluded from HTTP access logs.

---

## 4. Provider-Neutral Deployment Steps

> Note: Neither cloud resources nor external accounts were provisioned by automated tooling; verify secrets and TLS termination before exposing any public endpoint.

### Option A: Single VM / Container Host (Docker Compose)
1. Copy `.env.docker.example` to `.env` and populate strong random values for `POSTGRES_PASSWORD` and `JWT_SECRET` (32+ chars), set `COOKIE_SECURE=true`, `CORS_ORIGINS=https://your-domain.example`, and `STORAGE_PROVIDER=local` (or `s3`).
2. Start PostgreSQL and run explicit migrations:
   ```bash
   docker compose up -d postgres
   docker compose run --rm migrate
   ```
3. Boot API & Web containers cleanly:
   ```bash
   docker compose up -d --build api web
   ```
4. Place a TLS terminator (Nginx/Caddy/Cloudflare Tunnel) in front of `127.0.0.1:8080` over HTTPS and confirm `GET https://your-domain.example/api/ready` returns `200 OK`.

### Option B: Managed PaaS (Render, Fly.io, Railway, Cloud Run + Managed Postgres 17 + S3/R2)
1. Provision Managed **PostgreSQL 17** and a **private S3/R2 bucket** (no public bucket access).
2. Configure backend service from `./server/Dockerfile`:
   - `NODE_ENV=production`, `DATABASE_URL=...`, `JWT_SECRET=...`, `COOKIE_SECURE=true`, `TRUST_PROXY=1`, `CORS_ORIGINS=https://<frontend-origin>`, `STORAGE_PROVIDER=s3`, `STORAGE_S3_ENDPOINT`, `STORAGE_S3_BUCKET`, `STORAGE_S3_REGION`, `STORAGE_S3_ACCESS_KEY`, `STORAGE_S3_SECRET_KEY`.
3. Configure release command: `node src/db/migrate.js` and health check `/api/ready`.
4. Serve `./client/Dockerfile` (or deploy `client/dist` behind an edge CDN proxying `/api/*` to the backend origin with `/service-worker.js` set to `Cache-Control: no-cache`).
