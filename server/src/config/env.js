import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Safely normalizes a Postgres connection string when the password contains
 * unencoded '@' characters (e.g., postgresql://user:p@ss@localhost:5432/db).
 */
export function normalizePostgresUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  const match = rawUrl.match(/^(postgres(?:ql)?:\/\/)([^/]+)(\/.*)?$/i);
  if (!match) return rawUrl;

  const [, scheme, authority, rest = ''] = match;
  const lastAt = authority.lastIndexOf('@');
  if (lastAt === -1) return rawUrl;

  const userInfo = authority.slice(0, lastAt);
  const hostPort = authority.slice(lastAt + 1);
  const firstColon = userInfo.indexOf(':');
  if (firstColon === -1) return rawUrl;

  const username = userInfo.slice(0, firstColon);
  const password = userInfo.slice(firstColon + 1);
  const encodedPassword = password.includes('%') ? password : encodeURIComponent(password);

  return `${scheme}${username}:${encodedPassword}@${hostPort}${rest}`;
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  TEST_DATABASE_URL: z.string().optional(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().min(1).default('1h'),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((val) => (val === undefined ? undefined : val === 'true')),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  BODY_LIMIT: z.string().default('100kb'),
  LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900000),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  DEV_SEED_PASSWORD: z.string().optional(),
  STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default(path.join(SERVER_ROOT, 'storage', 'attachments')),
  STORAGE_S3_ENDPOINT: z.string().optional(),
  STORAGE_S3_BUCKET: z.string().optional(),
  STORAGE_S3_REGION: z.string().default('us-east-1'),
  STORAGE_S3_ACCESS_KEY: z.string().optional(),
  STORAGE_S3_SECRET_KEY: z.string().optional(),
  ATTACHMENT_MAX_BYTES: z.coerce.number().int().positive().max(25 * 1024 * 1024).default(10 * 1024 * 1024),
  ATTACHMENT_ORPHAN_TTL_MS: z.coerce.number().int().positive().default(24 * 60 * 60 * 1000),
  ENABLE_FAULT_INJECTION: z
    .enum(['true', 'false'])
    .optional()
    .transform((val) => val === 'true'),
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
});

export function loadConfig(overrides = {}) {
  dotenv.config({ path: path.join(SERVER_ROOT, '.env') });

  const merged = {
    ...process.env,
    ...overrides,
  };

  if (merged.NODE_ENV === 'test' && merged.TEST_DATABASE_URL) {
    merged.DATABASE_URL = merged.TEST_DATABASE_URL;
  }

  const parsed = envSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid server environment configuration: ${issues}`);
  }

  const data = parsed.data;
  const corsOrigins = data.CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  if (corsOrigins.includes('*')) {
    throw new Error('CORS_ORIGINS must list explicit origins and cannot contain wildcard "*"');
  }

  const isProduction = data.NODE_ENV === 'production';

  if (isProduction && data.ENABLE_FAULT_INJECTION) {
    throw new Error('ENABLE_FAULT_INJECTION cannot be enabled in production.');
  }

  return Object.freeze({
    nodeEnv: data.NODE_ENV,
    isProduction,
    isTest: data.NODE_ENV === 'test',
    trustProxy: data.TRUST_PROXY,
    enableFaultInjection: !isProduction && Boolean(data.ENABLE_FAULT_INJECTION),
    port: data.PORT,
    databaseUrl: normalizePostgresUrl(data.DATABASE_URL),
    testDatabaseUrl: data.TEST_DATABASE_URL
      ? normalizePostgresUrl(data.TEST_DATABASE_URL)
      : undefined,
    jwtSecret: data.JWT_SECRET,
    jwtExpiresIn: data.JWT_EXPIRES_IN,
    cookieSecure: data.COOKIE_SECURE ?? isProduction,
    corsOrigins,
    bodyLimit: data.BODY_LIMIT,
    loginRateLimitWindowMs: data.LOGIN_RATE_LIMIT_WINDOW_MS,
    loginRateLimitMax: data.LOGIN_RATE_LIMIT_MAX,
    devSeedPassword: data.DEV_SEED_PASSWORD,
    storageProvider: data.STORAGE_PROVIDER,
    storageLocalDir: path.resolve(data.STORAGE_LOCAL_DIR),
    storageS3: {
      endpoint: data.STORAGE_S3_ENDPOINT || null,
      bucket: data.STORAGE_S3_BUCKET || null,
      region: data.STORAGE_S3_REGION,
      accessKey: data.STORAGE_S3_ACCESS_KEY || null,
      secretKey: data.STORAGE_S3_SECRET_KEY || null,
    },
    attachmentMaxBytes: data.ATTACHMENT_MAX_BYTES,
    attachmentOrphanTtlMs: data.ATTACHMENT_ORPHAN_TTL_MS,
  });
}
