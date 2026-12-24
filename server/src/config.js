import {
  baseShape,
  bool,
  buildEnvSchema,
  dbShape,
  getDbConfig,
  int,
  loadRootEnv,
  optionalString,
  parseConfig,
  parseOrigins,
  secret,
  sharedUrlDefaults,
  stringWithDefault,
  z,
} from '@mirro/shared/config';

const schema = buildEnvSchema(
  {
    ...baseShape,
    ...dbShape,
    SERVER_PORT: int(5000, { min: 1, max: 65535 }),
    // Optional bind address (SERVER_HOST). Unset = all interfaces. The single-port launcher sets 0.0.0.0 explicitly.
    SERVER_HOST: optionalString(),
    // Optional hardening for same-origin acceptance: when set, a page is treated as same-origin only if its Host is one of these (comma separated).
    ALLOWED_HOSTS: optionalString(),
    // The public /ws WebSocket proxy to the private realtime process. Unset = on exactly when the API serves the client (CLIENT_DIST_DIR).
    WS_PROXY_ENABLED: z.preprocess((v) => (v === '' ? undefined : v), z.union([z.boolean(), z.string()]).optional()),
    WS_PROXY_MAX_CONNECTIONS: int(400, { min: 1, max: 100000 }),
    WS_PROXY_CONNECT_TIMEOUT_MS: int(5000, { min: 100, max: 60000 }),
    CORS_ORIGIN: stringWithDefault(sharedUrlDefaults.corsOrigin),
    TRUST_PROXY: int(0, { min: 0, max: 10 }),
    REALTIME_INTERNAL_URL: stringWithDefault(sharedUrlDefaults.realtimeUrl),
    WORKER_INTERNAL_URL: stringWithDefault(sharedUrlDefaults.workerUrl),
    PROBE_TIMEOUT_MS: int(1500, { min: 100, max: 10000 }),
    JWT_SECRET: secret(),
    INTERNAL_SECRET: secret(),
    EVAL_ENABLED: bool(false),
    // AI: the API only needs to know whether AI is usable (to answer 503 honestly) and the displayed limits. The key itself is the worker's business.
    AI_PROVIDER: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['gemini', 'mock']).default('gemini')),
    GEMINI_API_KEY: optionalString(),
    GEMINI_MODEL: optionalString(),
    AI_RPM_LIMIT: int(10, { min: 1, max: 100000 }),
    AI_DAILY_LIMIT: int(400, { min: 1, max: 10000000 }),
    // How long the five-token evaluation session tokens stay valid (bounded: 1 hour to 7 days).
    EVAL_TOKEN_TTL_HOURS: int(24, { min: 1, max: 168 }),
    ACCESS_TOKEN_TTL_MINUTES: int(15, { min: 1, max: 24 * 60 }),
    REFRESH_TOKEN_TTL_DAYS: int(14, { min: 1, max: 90 }),
    // Secure cookies need HTTPS. Default: on in production, off for local development.
    COOKIE_SECURE: z.preprocess((v) => (v === '' ? undefined : v), z.union([z.boolean(), z.string()]).optional()),
    COOKIE_SAMESITE: z.preprocess((v) => (v === '' ? undefined : String(v ?? '').toLowerCase() || undefined), z.enum(['lax', 'strict', 'none']).default('lax')),
    RATE_LIMIT_ENABLED: bool(true),
    // Optional same-origin hosting: when set, the API also serves the built client (client/dist) with single-page-app routing.
    CLIENT_DIST_DIR: optionalString(),
    // Extra origins the browser may connect to from that page (the realtime WebSocket origin, for example wss://realtime.example.com).
    CSP_CONNECT_SRC: optionalString(),
    BCRYPT_COST: int(10, { min: 4, max: 14 }),
  },
  { requiredInProduction: ['JWT_SECRET', 'INTERNAL_SECRET'] },
).superRefine((env, ctx) => {
  // The real provider is bound to the Gemini free tier (15 requests/minute, 500/day): the application limits must stay below it.
  // Only the deterministic test provider (which never leaves the machine) may use larger numbers, so end-to-end tests are not throttled.
  if (env.AI_PROVIDER !== 'mock') {
    if (env.AI_RPM_LIMIT > 14) ctx.addIssue({ code: 'custom', path: ['AI_RPM_LIMIT'], message: 'must be at most 14 (the free tier allows 15 per minute)' });
    if (env.AI_DAILY_LIMIT > 480) ctx.addIssue({ code: 'custom', path: ['AI_DAILY_LIMIT'], message: 'must be at most 480 (the free tier allows 500 per day)' });
  }
  if (env.AI_PROVIDER === 'mock' && env.NODE_ENV !== 'test') {
    ctx.addIssue({ code: 'custom', path: ['AI_PROVIDER'], message: 'the mock provider is only allowed when NODE_ENV=test' });
  }
  if (env.COOKIE_SAMESITE === 'none' && !isSecure(env)) {
    ctx.addIssue({ code: 'custom', path: ['COOKIE_SAMESITE'], message: 'SameSite=None requires COOKIE_SECURE=true' });
  }
});

function isSecure(env) {
  const v = env.COOKIE_SECURE;
  if (v === undefined) return env.NODE_ENV === 'production';
  return v === true || ['true', '1', 'yes', 'on'].includes(String(v).toLowerCase());
}

/** Parse and validate server configuration from an env object. Throws ConfigError when invalid. */
export function parseServerConfig(env = process.env) {
  // Hosting platforms inject PORT; it wins over SERVER_PORT.
  const e = parseConfig(schema, { ...env, SERVER_PORT: env.PORT || env.SERVER_PORT }, 'server');
  return {
    env: e.NODE_ENV,
    port: e.SERVER_PORT,
    host: e.SERVER_HOST ?? null,
    allowedHosts: parseOrigins(e.ALLOWED_HOSTS ?? '').map((h) => h.toLowerCase()),
    wsProxy: {
      enabled: e.WS_PROXY_ENABLED === undefined ? Boolean(e.CLIENT_DIST_DIR) : e.WS_PROXY_ENABLED === true || ['true', '1', 'yes', 'on'].includes(String(e.WS_PROXY_ENABLED).toLowerCase()),
      maxConnections: e.WS_PROXY_MAX_CONNECTIONS,
      connectTimeoutMs: e.WS_PROXY_CONNECT_TIMEOUT_MS,
    },
    corsOrigins: parseOrigins(e.CORS_ORIGIN),
    trustProxy: e.TRUST_PROXY,
    realtimeUrl: e.REALTIME_INTERNAL_URL,
    workerUrl: e.WORKER_INTERNAL_URL,
    probeTimeoutMs: e.PROBE_TIMEOUT_MS,
    evalEnabled: e.EVAL_ENABLED,
    ai: {
      provider: e.AI_PROVIDER,
      configured: e.AI_PROVIDER === 'mock' ? true : Boolean(e.GEMINI_API_KEY && e.GEMINI_MODEL),
      model: e.AI_PROVIDER === 'mock' ? 'test-model' : e.GEMINI_MODEL ?? null,
      rpmLimit: e.AI_RPM_LIMIT,
      dailyLimit: e.AI_DAILY_LIMIT,
    },
    evalTokenTtlSeconds: e.EVAL_TOKEN_TTL_HOURS * 3600,
    hasJwtSecret: Boolean(e.JWT_SECRET),
    jwtSecret: e.JWT_SECRET,
    internalSecret: e.INTERNAL_SECRET,
    auth: {
      accessTtlSeconds: e.ACCESS_TOKEN_TTL_MINUTES * 60,
      refreshTtlSeconds: e.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60,
      cookieSecure: isSecure(e),
      cookieSameSite: e.COOKIE_SAMESITE,
      bcryptCost: e.BCRYPT_COST,
    },
    rateLimitEnabled: e.RATE_LIMIT_ENABLED,
    clientDistDir: e.CLIENT_DIST_DIR ?? null,
    cspConnectSrc: parseOrigins(e.CSP_CONNECT_SRC ?? ''),
    db: getDbConfig(e),
  };
}

/** The API cannot issue or verify tokens without a secret. Called at startup so the failure is immediate and clear. */
export function assertAuthConfigured(config) {
  if (!config.jwtSecret) {
    throw new Error('JWT_SECRET is not set. Add a random value of at least 32 characters to .env (see .env.example).');
  }
  if (!config.db.configured) {
    throw new Error('Database is not configured. Set DB_USER and DB_PASSWORD in .env, then run npm run db:migrate.');
  }
}

export function loadServerConfig() {
  loadRootEnv();
  return parseServerConfig(process.env);
}
