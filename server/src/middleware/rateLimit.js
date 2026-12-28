import rateLimit from 'express-rate-limit';

export function createLoginRateLimiter(config) {
  return rateLimit({
    windowMs: config.loginRateLimitWindowMs,
    max: config.loginRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      res.locals.errorCode = 'RATE_LIMITED';
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many login attempts. Please try again later.',
          retryable: true,
          requestId: req.requestId || 'req-unknown',
          details: [],
        },
      });
    },
  });
}
