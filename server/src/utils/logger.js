const REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'token',
  'jwt',
  'secret',
  'authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'databaseurl',
  'database_url',
  'connectionstring',
]);

export function redactObject(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(redactObject);
  if (typeof value !== 'object') return value;

  const clean = {};
  for (const [key, val] of Object.entries(value)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      clean[key] = '[REDACTED]';
    } else if (typeof val === 'object' && val !== null) {
      clean[key] = redactObject(val);
    } else {
      clean[key] = val;
    }
  }
  return clean;
}

export function createLogger({ silent = false } = {}) {
  function write(level, event, meta = {}) {
    if (silent) return;
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      event,
      ...redactObject(meta),
    };
    const line = JSON.stringify(entry);
    if (level === 'error') {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  return {
    info: (event, meta) => write('info', event, meta),
    warn: (event, meta) => write('warn', event, meta),
    error: (event, meta) => write('error', event, meta),
  };
}
