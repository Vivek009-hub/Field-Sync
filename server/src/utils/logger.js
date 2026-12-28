const LOG_LEVEL_WEIGHT = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
});

const REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'token',
  'jwt',
  'jwtsecret',
  'jwt_secret',
  'secret',
  'authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'csrftoken',
  'csrf',
  'databaseurl',
  'database_url',
  'connectionstring',
  'accesskey',
  'access_key',
  'accesskeyid',
  'secretkey',
  'secret_key',
  'secretaccesskey',
  'storage_s3_access_key',
  'storage_s3_secret_key',
  'aws_access_key_id',
  'aws_secret_access_key',
  'minio_root_password',
  'dev_seed_password',
  'email',
  'phone',
  'rawbody',
  'body',
  'buffer',
  'filecontent',
]);

export function sanitizeLogString(raw) {
  if (typeof raw !== 'string') return raw;
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s'"`]+/gi, 'postgresql://[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bAWS4-HMAC-SHA256\b[^\n\r]*/gi, 'AWS4-HMAC-SHA256 [REDACTED]')
    .replace(/\bCredential=[^\s,;]+/gi, 'Credential=[REDACTED]')
    .replace(/\bSignature=[A-Za-z0-9]+/gi, 'Signature=[REDACTED]')
    .replace(
      /([?&](?:token|secret|password|auth|key|signature|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&\s'"`]+/gi,
      '$1[REDACTED]'
    );
}

export function sanitizeErrorForLog(err) {
  if (!err) return null;
  if (typeof err === 'string') return { message: sanitizeLogString(err) };
  return {
    name: err.name || 'Error',
    ...(err.code ? { code: String(err.code) } : {}),
    ...(Number.isInteger(err.statusCode) ? { statusCode: err.statusCode } : {}),
    ...(Number.isInteger(err.$metadata?.httpStatusCode)
      ? { httpStatusCode: err.$metadata.httpStatusCode }
      : {}),
    message: sanitizeLogString(String(err.message || 'Unknown error')),
  };
}

export function redactObject(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLogString(value);
  if (typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return `[Buffer length=${value.length}]`;
  if (value instanceof Error) return sanitizeErrorForLog(value);

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, seen));
  }

  const clean = {};
  for (const [key, val] of Object.entries(value)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      clean[key] = '[REDACTED]';
    } else if (typeof val === 'string') {
      clean[key] = sanitizeLogString(val);
    } else if (typeof val === 'object' && val !== null) {
      clean[key] = redactObject(val, seen);
    } else {
      clean[key] = val;
    }
  }
  return clean;
}

export function createLogger({ level = 'info', silent = false, writeLine = null } = {}) {
  const effectiveLevel = silent ? 'silent' : LOG_LEVEL_WEIGHT[level] ? level : 'info';
  const minWeight = LOG_LEVEL_WEIGHT[effectiveLevel];

  function write(lvl, event, meta = {}) {
    if ((LOG_LEVEL_WEIGHT[lvl] ?? 20) < minWeight) return;
    const sanitizedMeta = redactObject(meta);
    const entry = {
      timestamp: new Date().toISOString(),
      level: lvl,
      event,
      ...(sanitizedMeta && typeof sanitizedMeta === 'object' ? sanitizedMeta : {}),
    };
    const line = JSON.stringify(entry);
    if (writeLine) {
      writeLine(lvl, line);
      return;
    }
    if (lvl === 'error') {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  return {
    level: effectiveLevel,
    debug: (event, meta) => write('debug', event, meta),
    info: (event, meta) => write('info', event, meta),
    warn: (event, meta) => write('warn', event, meta),
    error: (event, meta) => write('error', event, meta),
  };
}
