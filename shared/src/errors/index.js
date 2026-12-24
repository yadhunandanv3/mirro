export const ERROR_CODES = Object.freeze({
  BAD_REQUEST: 'bad_request',
  VALIDATION_FAILED: 'validation_failed',
  UNAUTHENTICATED: 'unauthenticated',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not_found',
  CONFLICT: 'conflict',
  PAYLOAD_TOO_LARGE: 'payload_too_large',
  RATE_LIMITED: 'rate_limited',
  UNAVAILABLE: 'service_unavailable',
  INTERNAL: 'internal_error',
});

/** An error that is safe to show to API clients. */
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message = 'Bad request', details) =>
  new AppError(400, ERROR_CODES.BAD_REQUEST, message, details);
export const validationFailed = (message = 'Validation failed', details) =>
  new AppError(400, ERROR_CODES.VALIDATION_FAILED, message, details);
export const unauthenticated = (message = 'Authentication required') =>
  new AppError(401, ERROR_CODES.UNAUTHENTICATED, message);
export const forbidden = (message = 'You do not have permission to do that') =>
  new AppError(403, ERROR_CODES.FORBIDDEN, message);
export const notFound = (message = 'Not found') => new AppError(404, ERROR_CODES.NOT_FOUND, message);
export const conflict = (message = 'Conflict') => new AppError(409, ERROR_CODES.CONFLICT, message);
export const unavailable = (message = 'Service temporarily unavailable') =>
  new AppError(503, ERROR_CODES.UNAVAILABLE, message);

/** The one JSON error envelope used by every HTTP endpoint (assumption A3). */
export function toErrorBody(code, message, details) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  return { error };
}
