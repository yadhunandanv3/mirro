import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

export { z };

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Load <project root>/.env into process.env (existing variables win). Safe if the file is missing. */
export function loadRootEnv() {
  const file = path.join(PROJECT_ROOT, '.env');
  const result = loadDotenv({ path: file, quiet: true });
  return { file, loaded: !result.error };
}

export class ConfigError extends Error {
  /** @param {string} label @param {{key:string,message:string}[]} problems */
  constructor(label, problems) {
    super(`Invalid ${label} configuration: ${problems.map((p) => `${p.key} ${p.message}`).join('; ')}`);
    this.name = 'ConfigError';
    this.label = label;
    this.problems = problems;
  }
}

/** Human-readable multi-line report. Never includes values, only variable names. */
export function formatConfigError(err) {
  const lines = err.problems.map((p) => `  - ${p.key}: ${p.message}`);
  return [`Invalid ${err.label} configuration:`, ...lines, 'Check your .env file (see .env.example).'].join('\n');
}

/** Validate `env` against `schema`. Throws ConfigError listing problems without echoing values. */
export function parseConfig(schema, env = process.env, label = 'application') {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => ({
      key: issue.path.join('.') || '(root)',
      message: issue.message,
    }));
    throw new ConfigError(label, problems);
  }
  return result.data;
}

const emptyToUndefined = (value) => (value === '' || value === null ? undefined : value);

/** Boolean env var: true/1/yes/on are true, anything else is false. Empty or missing -> `fallback`. */
export const bool = (fallback = false) =>
  z.preprocess((v) => {
    const value = emptyToUndefined(v);
    if (value === undefined) return fallback;
    return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
  }, z.boolean());

/** Boolean env var with no default (undefined when unset). */
export const optionalBool = () =>
  z.preprocess((v) => {
    const value = emptyToUndefined(v);
    if (value === undefined) return undefined;
    return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
  }, z.boolean().optional());

/** Integer env var with default and bounds. Empty or missing -> `fallback`. */
export const int = (fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).max(max).default(fallback));

/** Optional string env var (empty string is treated as unset). */
export const optionalString = () => z.preprocess(emptyToUndefined, z.string().optional());

/** String env var with a default. Empty or missing -> `fallback`. */
export const stringWithDefault = (fallback) => z.preprocess(emptyToUndefined, z.string().default(fallback));

/** Optional secret: unset is allowed, but when set it must be at least 32 characters. */
export const secret = () =>
  z.preprocess(emptyToUndefined, z.string().min(32, 'must be at least 32 characters').optional());

export const baseShape = {
  NODE_ENV: z.preprocess(emptyToUndefined, z.enum(['development', 'test', 'production']).default('development')),
};

export const dbShape = {
  DB_HOST: stringWithDefault('127.0.0.1'),
  DB_PORT: int(3306, { min: 1, max: 65535 }),
  DB_USER: optionalString(),
  DB_PASSWORD: z.string().default(''),
  DB_NAME: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .regex(/^[A-Za-z0-9_]{1,64}$/, 'must contain only letters, digits and underscores')
      .default('mirro_db'),
  ),
  DB_SSL: bool(false),
  DB_SSL_REJECT_UNAUTHORIZED: bool(true),
  DB_POOL_SIZE: int(3, { min: 1, max: 20 }),
  // Idle pooled connections older than this are closed (0 = never). Hosted databases close or drop idle connections after a few minutes.
  DB_POOL_IDLE_TIMEOUT_MS: int(60000, { min: 0, max: 3_600_000 }),
  // Path to the MySQL server's RSA public key (PEM). Needed by a local MySQL 8 that uses caching_sha2_password
  // WITHOUT TLS: the driver then encrypts the password with this trusted key instead of fetching one over the wire.
  DB_SERVER_PUBLIC_KEY_FILE: optionalString(),
};

/**
 * Build an env schema. `requiredInProduction` lists variables that must be present when NODE_ENV=production.
 */
export function buildEnvSchema(shape, { requiredInProduction = [] } = {}) {
  return z.object(shape).superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;
    for (const key of requiredInProduction) {
      if (env[key] === undefined || env[key] === '') {
        ctx.addIssue({ code: 'custom', path: [key], message: 'is required when NODE_ENV=production' });
      }
    }
  });
}

/** Normalised database settings from a parsed env. `configured` is false until DB_USER is set. */
export function getDbConfig(env) {
  let serverPublicKey;
  if (env.DB_SERVER_PUBLIC_KEY_FILE) {
    try {
      serverPublicKey = readFileSync(env.DB_SERVER_PUBLIC_KEY_FILE, 'utf8');
    } catch {
      throw new ConfigError('database', [{ key: 'DB_SERVER_PUBLIC_KEY_FILE', message: 'file cannot be read' }]);
    }
  }
  return {
    serverPublicKey,
    configured: Boolean(env.DB_USER),
    host: env.DB_HOST,
    port: env.DB_PORT,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
    ssl: env.DB_SSL ? { rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED } : undefined,
    poolSize: env.DB_POOL_SIZE,
    poolIdleTimeoutMs: env.DB_POOL_IDLE_TIMEOUT_MS,
  };
}

/** Split a comma-separated origin list. */
export function parseOrigins(value) {
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const sharedUrlDefaults = {
  corsOrigin: 'http://localhost:5173,http://127.0.0.1:5173',
  realtimeUrl: 'http://127.0.0.1:5001',
  workerUrl: 'http://127.0.0.1:5002',
};
