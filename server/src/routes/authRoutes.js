import { Router } from 'express';
import { AUTH_COOKIE_NAME, CSRF_COOKIE_NAME, requireRoles } from '../middleware/auth.js';
import { requireCsrf } from '../middleware/csrf.js';
import { ValidationError } from '../utils/errors.js';
import { loginSchema, registerUserSchema, updateUserSchema, uuidSchema } from '../validators/schemas.js';

function parseDurationMs(expr) {
  const match = String(expr).match(/^(\d+)([smhd])$/i);
  if (!match) return 3600 * 1000;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = { s: 1000, m: 60 * 1000, h: 3600 * 1000, d: 86400 * 1000 };
  return amount * multipliers[unit];
}

function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.') || 'body',
    issue: issue.message,
  }));
}

export function createAuthRouter({ config, authService, requireAuth, loginRateLimiter }) {
  const router = Router();
  const maxAgeMs = parseDurationMs(config.jwtExpiresIn);

  router.post('/login', loginRateLimiter, async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid login request payload.', formatZodIssues(parsed.error)));
      }

      const { token, csrfToken, user } = await authService.login(parsed.data);

      res.cookie(AUTH_COOKIE_NAME, token, {
        httpOnly: true,
        secure: config.cookieSecure,
        sameSite: 'lax',
        path: '/',
        maxAge: maxAgeMs,
      });

      res.cookie(CSRF_COOKIE_NAME, csrfToken, {
        httpOnly: false,
        secure: config.cookieSecure,
        sameSite: 'lax',
        path: '/',
        maxAge: maxAgeMs,
      });

      return res.status(200).json({ user, csrfToken });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/logout', requireAuth, requireCsrf, (req, res) => {
    res.clearCookie(AUTH_COOKIE_NAME, {
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: 'lax',
      path: '/',
    });
    res.clearCookie(CSRF_COOKIE_NAME, {
      httpOnly: false,
      secure: config.cookieSecure,
      sameSite: 'lax',
      path: '/',
    });
    return res.status(204).send();
  });

  router.get('/me', requireAuth, (req, res) => {
    return res.status(200).json({
      user: {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role,
      },
    });
  });

  router.post('/register', requireAuth, requireCsrf, requireRoles('ADMIN'), async (req, res, next) => {
    try {
      const parsed = registerUserSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid user registration payload.', formatZodIssues(parsed.error)));
      }

      const created = await authService.registerUser(req.user, parsed.data);
      return res.status(201).json({ user: created });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/users', requireAuth, requireRoles('ADMIN', 'SUPERVISOR'), async (req, res, next) => {
    try {
      const roleFilter = req.query.role ? String(req.query.role) : null;
      const users = await authService.listUsers(req.user, { role: roleFilter });
      return res.status(200).json({ users });
    } catch (err) {
      return next(err);
    }
  });

  router.patch('/users/:id', requireAuth, requireCsrf, requireRoles('ADMIN'), async (req, res, next) => {
    try {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return next(new ValidationError('Invalid user ID.', [{ field: 'id', issue: 'Must be a valid UUID' }]));
      }
      const parsed = updateUserSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(new ValidationError('Invalid user update payload.', formatZodIssues(parsed.error)));
      }
      const updated = await authService.updateUser(req.user, idParsed.data, parsed.data);
      return res.status(200).json({ user: updated });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
