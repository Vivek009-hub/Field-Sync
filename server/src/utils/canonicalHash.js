import crypto from 'node:crypto';

export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeJson(item)));
  }

  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const val = value[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeJson(val);
    }
  }
  return sorted;
}

export function hashCanonicalPayload(payload) {
  const canonicalString = JSON.stringify(canonicalizeJson(payload));
  return crypto.createHash('sha256').update(canonicalString, 'utf8').digest('hex');
}
