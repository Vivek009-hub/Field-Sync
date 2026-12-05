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
   - Ensure host/volume permissions restrict `/app/storage/attachments` strictly to runtime UID (`node`), and keep Supabase Storage / S3 buckets private (public bucket access disabled; server-side S3 keys configured only on the backend).
5. **Fault Injection Disabled:** `ENABLE_FAULT_INJECTION=true` throws a fatal startup error when `NODE_ENV=production`. Never enable fault middleware in production.
6. **Structured Logging & Privacy:** Server emits single-line JSON logs with `timestamp`, `level`, `event`, `requestId`, `userId`, `statusCode`, `durationMs`, and `operationIds` on push/conflict/attachment requests. Passwords, JWTs, cookies, CSRF tokens, S3 keys, and connection strings are redacted (`logger.js`), and offline operation payloads / attachment contents are excluded from HTTP access logs.

---

## 4. Provider Deployment & Supabase Storage Setup

> Note: Neither cloud resources nor external accounts are provisioned by automated tooling; complete dashboard steps manually and never expose secrets or bypass authentication.

### Option A: Single VM / Container Host (Docker Compose — Local Disk Default)
1. Copy `.env.docker.example` to `.env` and populate strong random values for `POSTGRES_PASSWORD` and `JWT_SECRET` (32+ chars), set `COOKIE_SECURE=true`, `CORS_ORIGINS=https://your-domain.example`, and keep `STORAGE_PROVIDER=local` (or provide all five `STORAGE_S3_*` variables with `STORAGE_PROVIDER=s3`).
2. Start PostgreSQL and run explicit migrations:
   ```bash
   docker compose up -d postgres
   docker compose run --rm migrate
   ```
3. Boot API & Web containers cleanly:
   ```bash
   docker compose up -d --build api web
   ```
4. Place a TLS terminator (Nginx/Caddy) in front of `127.0.0.1:8080` over HTTPS and confirm `GET https://your-domain.example/api/ready` returns `200 OK`.

### Option B: Cloud Stack (Vercel Frontend + Render Backend + Neon PostgreSQL + Supabase Storage)

#### 1. Supabase Storage Dashboard Setup (Manual User Steps)
1. Sign in to Supabase and select or create a dedicated Supabase project for FieldSync object storage (PostgreSQL stays on Neon; do **not** enable Supabase Auth or expose Supabase keys in the browser).
2. Open **Storage** -> create a **private** bucket named `fieldsync-attachments` (**keep Public bucket disabled**; downloads remain gated by FieldSync backend authorization via `/api/attachments/:id/download`).
3. Configure the bucket file-size limit in Supabase Storage settings to match or exceed `ATTACHMENT_MAX_BYTES` (`10485760` bytes / 10 MB), and verify your current Supabase plan quotas and billing limits directly in the dashboard.
4. Open **Storage Settings -> S3 Access Keys** (enabling S3 access if needed) and record:
   - Exact **S3 Endpoint** (`https://<project-ref>.storage.supabase.co/storage/v1/s3` — do **not** append `/fieldsync-attachments` to the endpoint)
   - Exact **Region** shown in the Supabase S3 settings
   - New **S3 Access Key ID** and **S3 Secret Access Key** (verify whether S3 keys carry project-wide storage privileges in Supabase rather than single-bucket scope; never substitute an anon key, publishable key, service-role key, or database password).

#### 2. Render Backend Environment Variables (`./server/Dockerfile` or Node Service)
Configure all secrets strictly on Render (never commit to Git or `VITE_*` client env):
- `NODE_ENV=production`
- `DATABASE_URL=<neon-postgres-connection-string>`
- `JWT_SECRET=<random-64-char-hex-secret>`
- `COOKIE_SECURE=true`
- `TRUST_PROXY=1`
- `CORS_ORIGINS=https://<your-vercel-frontend-domain>`
- `STORAGE_PROVIDER=s3`
- `STORAGE_S3_ENDPOINT=https://<project-ref>.storage.supabase.co/storage/v1/s3`
- `STORAGE_S3_BUCKET=fieldsync-attachments`
- `STORAGE_S3_REGION=<exact-region-from-supabase-dashboard>`
- `STORAGE_S3_ACCESS_KEY=<s3-access-key-id>`
- `STORAGE_S3_SECRET_KEY=<s3-secret-access-key>`
- `ATTACHMENT_MAX_BYTES=10485760`
- Release command: `node src/db/migrate.js` | Health check path: `/api/ready`

#### 3. Vercel Frontend Deployment (`client/`)
- Build `client/` cleanly and ensure same-origin `/api/*` rewrites/proxy or explicit HTTPS CORS rules keep `HttpOnly` cookies + `X-CSRF-Token` working and `/service-worker.js` served with `Cache-Control: no-cache, no-store, must-revalidate`. Do **not** add any Supabase client SDK to `client/`.

#### 4. Opt-In Live Storage Smoke Verification (PowerShell, Temporary Env Vars)
To verify real Supabase Storage compatibility before cutover **without modifying `server/.env` or `DATABASE_URL`**:
```powershell
cd "e:\Coding\Web Dev\Projects\FieldSync Project\server"
$env:STORAGE_PROVIDER = "s3"
$env:STORAGE_S3_ENDPOINT = "https://<project-ref>.storage.supabase.co/storage/v1/s3"
$env:STORAGE_S3_BUCKET = "fieldsync-attachments"
$env:STORAGE_S3_REGION = "<exact-region>"
$env:STORAGE_S3_ACCESS_KEY = Read-Host -Prompt "STORAGE_S3_ACCESS_KEY" -AsSecureString | ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }
$env:STORAGE_S3_SECRET_KEY = Read-Host -Prompt "STORAGE_S3_SECRET_KEY" -AsSecureString | ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }
npm run test:s3:live
Remove-Item Env:STORAGE_S3_ENDPOINT, Env:STORAGE_S3_BUCKET, Env:STORAGE_S3_REGION, Env:STORAGE_S3_ACCESS_KEY, Env:STORAGE_S3_SECRET_KEY, Env:STORAGE_PROVIDER -ErrorAction SilentlyContinue
```

#### 5. Switching Providers & Rollback Notes
- **No Automatic File Migration:** Changing `STORAGE_PROVIDER` between `local` and `s3` only routes new uploads/downloads to the active backend; existing files stored under the previous provider are **not** automatically moved and existing `VERIFIED` attachments stored in the old backend will fail download lookup until copied or reconciled by a separate migration step.
- **Code & Config Rollback:** Locally or on Render, revert `STORAGE_PROVIDER=local` (for local disk volumes) or redeploy the previous release commit/image; no database schema migration was changed by migrating `s3` transport to `@aws-sdk/client-s3`.
