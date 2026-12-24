import {
  baseShape,
  buildEnvSchema,
  dbShape,
  getDbConfig,
  int,
  loadRootEnv,
  optionalString,
  parseConfig,
  secret,
  stringWithDefault,
  z,
} from '@mirro/shared/config';

const schema = buildEnvSchema(
  {
    ...baseShape,
    ...dbShape,
    WORKER_PORT: int(5002, { min: 1, max: 65535 }),
    WORKER_HOST: optionalString(),
    DB_PROBE_TIMEOUT_MS: int(1500, { min: 100, max: 10000 }),
    AI_PROVIDER: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['gemini', 'mock']).default('gemini')),
    GEMINI_API_KEY: optionalString(),
    GEMINI_MODEL: optionalString(),
    // Free-tier safeguards. The Gemini free tier allows 15 requests/minute and 500/day; the application stays well below both.
    AI_RPM_LIMIT: int(10, { min: 1, max: 100000 }),
    AI_DAILY_LIMIT: int(400, { min: 1, max: 10000000 }),
    AI_LLM_TIMEOUT_MS: int(45000, { min: 1000, max: 120000 }),
    AI_MAX_ATTEMPTS: int(3, { min: 1, max: 4 }),
    AI_BACKOFF_BASE_MS: int(5000, { min: 10, max: 60000 }),
    AI_BACKOFF_MAX_MS: int(120000, { min: 100, max: 600000 }),
    AI_POLL_MS: int(1000, { min: 20, max: 10000 }),
    AI_LEASE_MS: int(120000, { min: 1000, max: 600000 }),
    AI_WORKER_ID: optionalString(),
    REALTIME_INTERNAL_URL: stringWithDefault('http://127.0.0.1:5001'),
    INTERNAL_SECRET: secret(),
  },
  { requiredInProduction: ['INTERNAL_SECRET'] },
).superRefine((env, ctx) => {
  // The real provider is bound to the Gemini free tier (15 requests/minute, 500/day): the application limits must stay below it.
  // Only the deterministic test provider (which never leaves the machine) may use larger numbers, so end-to-end tests are not throttled.
  if (env.AI_PROVIDER !== 'mock') {
    if (env.AI_RPM_LIMIT > 14) ctx.addIssue({ code: 'custom', path: ['AI_RPM_LIMIT'], message: 'must be at most 14 (the free tier allows 15 per minute)' });
    if (env.AI_DAILY_LIMIT > 480) ctx.addIssue({ code: 'custom', path: ['AI_DAILY_LIMIT'], message: 'must be at most 480 (the free tier allows 500 per day)' });
  }
  // Decision 9: mock AI exists for automated tests only, never for a running product.
  if (env.AI_PROVIDER === 'mock' && env.NODE_ENV !== 'test') {
    ctx.addIssue({ code: 'custom', path: ['AI_PROVIDER'], message: 'the mock provider is only allowed when NODE_ENV=test' });
  }
});

/** Which AI settings are missing. Reports variable names only, never values. */
export function describeAi(ai) {
  const missing = [];
  if (ai.provider === 'gemini') {
    if (!ai.apiKey) missing.push('GEMINI_API_KEY');
    if (!ai.model) missing.push('GEMINI_MODEL');
  }
  return { provider: ai.provider, configured: missing.length === 0, missing };
}

export function parseWorkerConfig(env = process.env) {
  const e = parseConfig(schema, env, 'worker');
  const ai = { provider: e.AI_PROVIDER, apiKey: e.GEMINI_API_KEY, model: e.GEMINI_MODEL };
  return {
    env: e.NODE_ENV,
    port: e.WORKER_PORT,
    host: e.WORKER_HOST ?? null,
    dbProbeTimeoutMs: e.DB_PROBE_TIMEOUT_MS,
    realtimeUrl: e.REALTIME_INTERNAL_URL,
    ai,
    aiStatus: describeAi(ai),
    aiEngine: {
      rpmLimit: e.AI_RPM_LIMIT,
      dailyLimit: e.AI_DAILY_LIMIT,
      llmTimeoutMs: e.AI_LLM_TIMEOUT_MS,
      maxAttempts: e.AI_MAX_ATTEMPTS,
      backoffBaseMs: e.AI_BACKOFF_BASE_MS,
      backoffMaxMs: e.AI_BACKOFF_MAX_MS,
      pollMs: e.AI_POLL_MS,
      leaseMs: e.AI_LEASE_MS,
      workerId: e.AI_WORKER_ID || `worker-${process.pid}`,
    },
    internalSecret: e.INTERNAL_SECRET,
    db: getDbConfig(e),
  };
}

export function loadWorkerConfig() {
  loadRootEnv();
  return parseWorkerConfig(process.env);
}
