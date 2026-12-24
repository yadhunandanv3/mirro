import { randomUUID } from 'node:crypto';

/**
 * Logs one line per request: id, method, path (never the query string), status and duration.
 * Headers, bodies, cookies and IP addresses are deliberately not logged.
 */
export function requestLogger(logger) {
  return (req, res, next) => {
    const started = performance.now();
    req.id = randomUUID().slice(0, 8);
    res.setHeader('X-Request-Id', req.id);
    res.on('finish', () => {
      logger.info('request', {
        id: req.id,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Math.round(performance.now() - started),
      });
    });
    next();
  };
}
