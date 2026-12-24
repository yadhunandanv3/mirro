import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { AppError, toErrorBody } from '@mirro/shared/errors';

/** Does this Origin header name the host the request was sent to? */
export function isSameOrigin(origin, host, allowedHosts = []) {
  if (!origin || !host) return false;
  if (allowedHosts.length && !allowedHosts.includes(String(host).toLowerCase())) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.host.toLowerCase() === String(host).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * CSRF guard for the endpoints that are authenticated by the refresh COOKIE (refresh, logout).
 * A forged cross-site request cannot set a custom header (browsers require a CORS preflight, and our CORS policy
 * only allows the configured origin), and a browser always sends a real Origin header on cross-origin POSTs.
 */
export function csrfGuard(config) {
  return (req, _res, next) => {
    if (req.get('x-requested-with') !== 'mirro') {
      return next(new AppError(403, 'csrf_failed', 'Missing X-Requested-With header'));
    }
    const origin = req.get('origin');
    // Same-origin hosting (the API serves the client): the page's own origin is always allowed, so a deployment does not have to
    // know its public hostname in advance. A foreign site cannot forge this: its Origin names ITS host, not ours.
    const sameOrigin = Boolean(config.clientDistDir) && isSameOrigin(origin, req.get('host'), config.allowedHosts);
    if (origin && !sameOrigin && !config.corsOrigins.includes(origin)) {
      return next(new AppError(403, 'csrf_failed', 'Request origin is not allowed'));
    }
    next();
  };
}

const passThrough = (_req, _res, next) => next();

/**
 * Rate limiters. `overrides` lets tests use tiny limits. When disabled (RATE_LIMIT_ENABLED=false) they do nothing.
 * Failed logins are counted per IP and email; successful ones are not.
 */
export function createLimiters(config, overrides = {}) {
  if (!config.rateLimitEnabled) {
    return { login: passThrough, register: passThrough, refresh: passThrough, redeem: passThrough, api: passThrough, aiCreate: passThrough, evalSession: passThrough, evalApi: passThrough };
  }
  const make = (name, { windowMs, limit, key, skipSuccessfulRequests = false }) =>
    rateLimit({
      windowMs: overrides[name]?.windowMs ?? windowMs,
      limit: overrides[name]?.limit ?? limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      skipSuccessfulRequests,
      keyGenerator: key ?? ((req) => ipKeyGenerator(req.ip)),
      handler: (_req, res) => res.status(429).json(toErrorBody('rate_limited', 'Too many attempts. Please wait a few minutes and try again.')),
    });
  return {
    login: make('login', {
      windowMs: 15 * 60_000,
      limit: 10,
      skipSuccessfulRequests: true,
      key: (req) => `${ipKeyGenerator(req.ip)}|${String(req.body?.email ?? '').toLowerCase().slice(0, 100)}`,
    }),
    register: make('register', { windowMs: 60 * 60_000, limit: 20 }),
    refresh: make('refresh', { windowMs: 60_000, limit: 60 }),
    redeem: make('redeem', { windowMs: 60_000, limit: 30 }),
    api: make('api', { windowMs: 60_000, limit: 600 }),
    aiCreate: make('aiCreate', { windowMs: 60_000, limit: 30 }),
    // The company's automated checks send bursts of requests from one address: 120 sessions and 6,000 object calls per minute.
    evalSession: make('evalSession', { windowMs: 60_000, limit: 120 }),
    evalApi: make('evalApi', { windowMs: 60_000, limit: 6000 }),
  };
}
