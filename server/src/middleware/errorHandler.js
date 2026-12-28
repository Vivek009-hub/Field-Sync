import { AppError, NotFoundError } from '../utils/errors.js';
import { sanitizeErrorForLog } from '../utils/logger.js';

export function notFoundHandler(req, res, next) {
  const safePath = (req.originalUrl || req.url || '/').split('?')[0];
  next(new NotFoundError(`Route not found: ${req.method} ${safePath}`, 'ROUTE_NOT_FOUND'));
}

export function createErrorHandler(logger) {
  return (err, req, res, _next) => {
    const requestId = req.requestId || 'req-unknown';

    if (err instanceof AppError) {
      res.locals.errorCode = err.code;
      return res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          retryable: err.retryable,
          requestId,
          details: err.details || [],
        },
      });
    }

    if (err?.type === 'entity.too.large') {
      res.locals.errorCode = 'PAYLOAD_TOO_LARGE';
      return res.status(413).json({
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Request body exceeds maximum allowed size.',
          retryable: false,
          requestId,
          details: [],
        },
      });
    }

    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      res.locals.errorCode = 'INVALID_JSON';
      return res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Malformed JSON request body.',
          retryable: false,
          requestId,
          details: [],
        },
      });
    }

    if (err?.message === 'Origin not allowed by CORS') {
      res.locals.errorCode = 'CORS_ORIGIN_DENIED';
      return res.status(403).json({
        error: {
          code: 'CORS_ORIGIN_DENIED',
          message: 'Origin is not permitted by CORS policy.',
          retryable: false,
          requestId,
          details: [],
        },
      });
    }

    const safePath = (req.originalUrl || req.url || '/').split('?')[0];
    const route = req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : safePath;
    res.locals.errorCode = 'INTERNAL_SERVER_ERROR';

    logger.error('unhandled_error', {
      requestId,
      method: req.method,
      route,
      path: safePath,
      statusCode: 500,
      errorCode: 'INTERNAL_SERVER_ERROR',
      userId: req.user?.id ?? null,
      error: sanitizeErrorForLog(err),
    });

    return res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred.',
        retryable: true,
        requestId,
        details: [],
      },
    });
  };
}
