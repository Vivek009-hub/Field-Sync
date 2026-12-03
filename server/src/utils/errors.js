export class AppError extends Error {
  constructor({ statusCode = 500, code = 'INTERNAL_ERROR', message = 'Internal server error', retryable = false, details = [] }) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Validation failed', details = [], code = 'VALIDATION_ERROR') {
    super({ statusCode: 400, code, message, retryable: false, details });
  }
}

export class InvalidTransitionError extends AppError {
  constructor(message = 'Invalid state transition', details = []) {
    super({ statusCode: 422, code: 'INVALID_STATE_TRANSITION', message, retryable: false, details });
  }
}

export class AuthError extends AppError {
  constructor(message = 'Authentication required', code = 'UNAUTHORIZED') {
    super({ statusCode: 401, code, message, retryable: false });
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Access denied', code = 'FORBIDDEN') {
    super({ statusCode: 403, code, message, retryable: false });
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', code = 'NOT_FOUND') {
    super({ statusCode: 404, code, message, retryable: false });
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource conflict', details = [], code = 'CONFLICT') {
    super({ statusCode: 409, code, message, retryable: false, details });
  }
}
