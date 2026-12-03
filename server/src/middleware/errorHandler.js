import { AppError, NotFoundError } from '../utils/errors.js';

export function notFoundHandler(req, res, next) {
  next(new NotFoundError(`Route not found: ${req.method} ${req.originalUrl}`, 'ROUTE_NOT_FOUND'));
}

export function createErrorHandler(logger) {
  return (err, req, res, _next) => {
    const requestId = req.requestId || 'req-unknown';

    if (err instanceof AppError) {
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

    logger.error('unhandled_error', {
      requestId,
      name: err?.name,
      message: err?.message,
      code: err?.code,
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
