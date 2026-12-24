import { ZodError } from 'zod';
import { AppError, ERROR_CODES, toErrorBody } from '@mirro/shared/errors';

export function notFoundHandler(_req, res) {
  res.status(404).json(toErrorBody(ERROR_CODES.NOT_FOUND, 'Route not found'));
}

/** Global error middleware. Unknown errors never leak details to the client. */
export function errorHandler(logger) {
  // Express identifies error middleware by its four-argument signature.
  return (err, req, res, _next) => {
    if (res.headersSent) return;

    if (err instanceof AppError) {
      return res.status(err.status).json(toErrorBody(err.code, err.message, err.details));
    }
    if (err instanceof ZodError) {
      const details = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      // The message is the first problem in plain words so simple clients can show it directly.
      return res.status(400).json(toErrorBody(ERROR_CODES.VALIDATION_FAILED, details[0]?.message ?? 'Validation failed', details));
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json(toErrorBody(ERROR_CODES.BAD_REQUEST, 'Request body is not valid JSON'));
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json(toErrorBody(ERROR_CODES.PAYLOAD_TOO_LARGE, 'Request body is too large'));
    }

    logger.error('unhandled error', { id: req.id, method: req.method, path: req.path, err });
    return res.status(500).json(toErrorBody(ERROR_CODES.INTERNAL, 'Internal server error'));
  };
}
