import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { baseShape, buildEnvSchema, dbShape, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';
import { createPool } from '@mirro/shared/db';
import { createLogger } from '@mirro/shared/logger';
import { runMigrations } from '../../database/lib/runner.js';
import { createApp } from '../../server/src/app.js';
import { noopNotifier } from '../../server/src/clients/realtimeNotifier.js';
import { parseServerConfig } from '../../server/src/config.js';

/**
 * Test harness for the HTTP API.
 * SAFETY: every write goes to the dedicated database "mirro_test_db". The helpers refuse to run against any other
 * database name, only ever delete rows belonging to users whose email ends in @test.mirro.invalid, and never drop anything.
 */
/**
 * The test database. Always `mirro_test_db` unless MIRRO_REMOTE_TEST_DB names the ONE isolated hosted test database that exists for this
 * purpose (Phase 9D). Only names on REMOTE_TEST_DATABASES are accepted (never mirro_db, mirro_production or anything else), and only
 * together with a non-loopback host and DB_SSL=true with certificate verification.
 */
export const REMOTE_TEST_DATABASES = Object.freeze(['mirro_compat_v2']);
export function resolveTestDbName(env = process.env) {
  const name = env.MIRRO_REMOTE_TEST_DB;
  if (!name) return 'mirro_test_db';
  if (!REMOTE_TEST_DATABASES.includes(name)) throw new Error(`MIRRO_REMOTE_TEST_DB "${name}" is not an allowed remote test database (allowed: ${REMOTE_TEST_DATABASES.join(', ')})`);
  const host = String(env.DB_HOST ?? '').toLowerCase();
  if (!host || host === 'localhost' || host === '::1' || host.startsWith('127.')) throw new Error('MIRRO_REMOTE_TEST_DB needs a remote DB_HOST');
  if (!['true', '1'].includes(String(env.DB_SSL).toLowerCase()) || String(env.DB_SSL_REJECT_UNAUTHORIZED).toLowerCase() === 'false') throw new Error('MIRRO_REMOTE_TEST_DB needs DB_SSL=true with certificate verification');
  return name;
}
export const TEST_DB = resolveTestDbName();
/** True when the suites run against the hosted test database (round trips cost about 50 ms there instead of well under 1 ms). */
export const REMOTE_TEST = TEST_DB !== 'mirro_test_db' || process.env.MIRRO_TEST_SLOW_DB === '1'; // MIRRO_TEST_SLOW_DB=1: local MySQL behind tests/perf/db-latency-proxy.mjs
/**
 * Scales a per-test timeout ONLY for the hosted test database, for tests whose work is a long chain of sequential database round trips
 * (the number of round trips is fixed by the test, so the budget scales with the measured latency). Local limits are unchanged.
 */
export const remoteTimeout = (ms, factor = 5) => (REMOTE_TEST ? ms * factor : ms);
export const TEST_EMAIL_DOMAIN = 'test.mirro.invalid';
export const TEST_SECRET = 'unit-test-secret-'.padEnd(48, 'x');

loadRootEnv();

export function testDbConfig() {
  const db = getDbConfig(parseConfig(buildEnvSchema({ ...baseShape, ...dbShape }), { ...process.env, DB_NAME: TEST_DB }, 'database-test'));
  if (db.database !== TEST_DB) throw new Error(`Refusing to run API tests against database "${db.database}"`);
  return db;
}

export async function dbAvailable() {
  const db = testDbConfig();
  if (!db.configured) return false;
  try {
    const conn = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password, ssl: db.ssl, serverPublicKey: db.serverPublicKey, connectTimeout: 3000 });
    await conn.end();
    return true;
  } catch {
    return false;
  }
}

// Each test file (module instance) gets its own run id, so parallel test files never delete each other's data.
const RUN_ID = crypto.randomBytes(4).toString('hex');
export const RUN_EMAIL_SUFFIX = `@${RUN_ID}.${TEST_EMAIL_DOMAIN}`;
export const uniqueEmail = (label = 'user') => `${label}-${crypto.randomBytes(5).toString('hex')}${RUN_EMAIL_SUFFIX}`;
export const PASSWORD = 'correct horse battery';

/** A tiny HTTP client with a cookie jar and an in-memory access token, like the browser. */
export class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.token = null;
    this.user = null;
  }

  async request(method, path, { body, token = this.token, headers = {}, csrf = true, origin, cookies = true } = {}) {
    const h = { ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    if (token) h.authorization = `Bearer ${token}`;
    if (csrf) h['x-requested-with'] = 'mirro';
    if (origin) h.origin = origin;
    if (cookies && this.cookies.size) h.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(`${this.base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookie = res.headers.getSetCookie?.() ?? [];
    for (const line of setCookie) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (!value || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, body: json, text, headers: res.headers, setCookie };
  }

  get = (path, opts) => this.request('GET', path, opts);
  post = (path, body, opts) => this.request('POST', path, { body, ...opts });
  patch = (path, body, opts) => this.request('PATCH', path, { body, ...opts });
  put = (path, body, opts) => this.request('PUT', path, { body, ...opts });
  del = (path, opts) => this.request('DELETE', path, opts);

  /** Register a fresh user and keep the session (token + refresh cookie). */
  async register(label = 'user', password = PASSWORD) {
    const email = uniqueEmail(label);
    const res = await this.post('/api/auth/register', { name: `Test ${label}`, email, password });
    if (res.status !== 201) throw new Error(`register failed: ${res.status} ${res.text}`);
    this.token = res.body.accessToken;
    this.user = { ...res.body.user, password, workspaceId: res.body.workspaceId };
    return this.user;
  }
}

/** Start the real Express app on a random port, backed by the test database. */
export async function startApi({ limits, env = {}, rateLimit = false, notifier = noopNotifier } = {}) {
  const db = testDbConfig();
  await runMigrations({ db });
  const pool = createPool({ ...db, poolSize: 6 });
  const config = parseServerConfig({
    JWT_SECRET: TEST_SECRET,
    INTERNAL_SECRET: TEST_SECRET,
    CORS_ORIGIN: 'http://localhost:5173',
    BCRYPT_COST: '4',
    RATE_LIMIT_ENABLED: String(rateLimit),
    DB_HOST: db.host,
    DB_PORT: String(db.port),
    DB_USER: db.user,
    DB_PASSWORD: db.password,
    DB_NAME: db.database,
    ...env,
  });
  const up = async () => ({ status: 'up', latencyMs: 1 });
  const app = createApp({
    config,
    db: pool,
    limits,
    // By default API tests never call a realtime service (the real default would POST to http://127.0.0.1:5001).
    notifier,
    logger: createLogger({ service: 'test', silent: true }),
    probes: { database: up, realtime: up, worker: up },
    version: 'test',
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    pool,
    config,
    client: () => new Client(base),
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await pool.end();
    },
  };
}

/**
 * Delete what THIS test file created (users whose email ends with this run's suffix, and their workspaces), plus
 * leftovers from crashed runs that are more than two hours old. Never touches any other data.
 */
export async function cleanupTestData(pool) {
  const [[{ name }]] = await pool.query('SELECT DATABASE() AS name');
  if (name !== TEST_DB) throw new Error(`Refusing to clean up database "${name}"`);
  const [users] = await pool.query(
    'SELECT id FROM users WHERE email LIKE ? OR (email LIKE ? AND created_at < ?)',
    [`%${RUN_EMAIL_SUFFIX}`, `%.${TEST_EMAIL_DOMAIN}`, new Date(Date.now() - 2 * 3_600_000)],
  );
  const ids = users.map((u) => u.id);
  if (!ids.length) return 0;
  await pool.query('DELETE FROM workspaces WHERE owner_id IN (?)', [ids]);
  await pool.query('DELETE FROM users WHERE id IN (?)', [ids]);
  return ids.length;
}

/**
 * Remove evaluation sessions created by a test: the sandbox workspaces of the given board ids and their evaluation users
 * (and, through foreign keys, boards, memberships and update rows). Only touches the test database and only these boards.
 */
export async function cleanupEvalSessions(pool, boardIds) {
  const [[{ name }]] = await pool.query('SELECT DATABASE() AS name');
  if (name !== TEST_DB) throw new Error(`Refusing to clean up database "${name}"`);
  if (!boardIds.length) return 0;
  const [boards] = await pool.query('SELECT DISTINCT workspace_id FROM boards WHERE id IN (?) AND is_eval = 1', [boardIds]);
  const workspaceIds = boards.map((b) => b.workspace_id);
  if (!workspaceIds.length) return 0;
  const [users] = await pool.query("SELECT DISTINCT user_id FROM workspace_members wm JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id IN (?) AND u.kind = 'eval'", [workspaceIds]);
  await pool.query('DELETE FROM workspaces WHERE id IN (?)', [workspaceIds]);
  if (users.length) await pool.query("DELETE FROM users WHERE id IN (?) AND kind = 'eval'", [users.map((u) => u.user_id)]);
  return workspaceIds.length;
}

/** Decode the (unverified) payload of a token; only for tests that need the user id. */
export const tokenSubject = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub;
