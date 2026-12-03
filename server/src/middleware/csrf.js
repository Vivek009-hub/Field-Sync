import crypto from 'node:crypto';
import { ForbiddenError } from '../utils/errors.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from './auth.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies double-submit CSRF cookie AND matches it against the CSRF token
 * cryptographically bound inside the verified HttpOnly JWT session.
 */
export function requireCsrf(req, res, next) {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const cookieToken = req.cookies?.[CSRF_COOKIE_NAME];
  const headerToken = req.get(CSRF_HEADER_NAME);
  const sessionToken = req.user?.csrfToken;

  if (
    !cookieToken ||
    !headerToken ||
    !sessionToken ||
    !timingSafeEqualString(cookieToken, headerToken) ||
    !timingSafeEqualString(headerToken, sessionToken)
  ) {
    return next(new ForbiddenError('Missing or invalid CSRF token.', 'CSRF_VALIDATION_FAILED'));
  }

  return next();
}
