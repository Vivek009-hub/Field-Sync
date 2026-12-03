import jwt from 'jsonwebtoken';
import { AuthError, ForbiddenError } from '../utils/errors.js';

export const AUTH_COOKIE_NAME = 'fieldsync_auth';
export const CSRF_COOKIE_NAME = 'fieldsync_csrf';
export const CSRF_HEADER_NAME = 'x-csrf-token';

export function createAuthMiddleware({ config, userRepo }) {
  return async function requireAuth(req, res, next) {
    try {
      const token = req.cookies?.[AUTH_COOKIE_NAME];
      if (!token) {
        return next(new AuthError('Authentication cookie is missing.', 'UNAUTHORIZED'));
      }

      let payload;
      try {
        payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
      } catch {
        return next(new AuthError('Invalid or expired authentication token.', 'TOKEN_INVALID'));
      }

      const user = await userRepo.findById(payload.sub);
      if (!user || !user.isActive) {
        return next(new AuthError('User account is inactive or no longer exists.', 'ACCOUNT_INACTIVE'));
      }

      // Attach authoritative DB user + CSRF token bound inside JWT
      req.user = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        csrfToken: payload.csrfToken,
      };
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return next(new AuthError('Authentication required.', 'UNAUTHORIZED'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(new ForbiddenError('You do not have permission to perform this action.', 'INSUFFICIENT_ROLE'));
    }
    return next();
  };
}
