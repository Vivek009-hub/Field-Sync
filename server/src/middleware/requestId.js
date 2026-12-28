import crypto from 'node:crypto';

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HEALTH_PATHS = new Set(['/api/health', '/api/ready']);

function stripQueryString(url) {
  if (!url || typeof url !== 'string') return '/';
  const qIdx = url.indexOf('?');
  return qIdx === -1 ? url : url.slice(0, qIdx);
}

function resolveRouteTemplate(req, safePath) {
  if (req.route?.path) {
    const routePath = typeof req.route.path === 'string' ? req.route.path : safePath;
    return `${req.baseUrl || ''}${routePath}` || '/';
  }
  return safePath;
}

export function requestIdMiddleware(req, res, next) {
  const incoming = req.get('x-request-id');
  const requestId =
    incoming && SAFE_REQUEST_ID_RE.test(incoming) ? incoming : `req-${crypto.randomUUID()}`;

  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
}

export function requestLoggerMiddleware(logger, { logHealthChecks = false } = {}) {
  return (req, res, next) => {
    const start = process.hrtime.bigint();

    res.on('finish', () => {
      const safePath = stripQueryString(req.originalUrl || req.url);
      if (!logHealthChecks && res.statusCode < 400 && HEALTH_PATHS.has(safePath)) {
        return;
      }

      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      const route = resolveRouteTemplate(req, safePath);
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';

      logger[level]('http_request', {
        requestId: req.requestId || 'req-unknown',
        method: req.method,
        route,
        path: safePath,
        statusCode: res.statusCode,
        durationMs: Number(durationMs.toFixed(2)),
        userId: req.user?.id ?? null,
        ...(res.locals?.errorCode ? { errorCode: res.locals.errorCode } : {}),
        ...(Array.isArray(res.locals?.operationIds) && res.locals.operationIds.length > 0
          ? { operationIds: res.locals.operationIds }
          : {}),
      });
    });

    next();
  };
}
