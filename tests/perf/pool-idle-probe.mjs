/**
 * Idle-connection validation against the hosted TEST database, using the REAL application pool (shared/src/db createPool) and the REAL
 * Express app. Two modes:
 *
 *   node tests/perf/pool-idle-probe.mjs --expect-db=mirro_compat_v2 --remote-only [--idle-seconds=400]          (default mode "pool")
 *   node tests/perf/pool-idle-probe.mjs --expect-db=mirro_compat_v2 --remote-only --mode=curve                  (when do idle connections die?)
 *   add --dry-run to validate the guards only.
 *
 * "pool" mode: opens the production pool (idle eviction on) and a CONTROL pool (eviction off), plus one retained raw connection; uses each
 * once, leaves everything idle, then checks what happens on the first use afterwards: raw connection (informational: it is EXPECTED to be
 * dead if the host closes idle connections), control pool (informational), PRODUCTION pool (must recover: query, transaction, binary
 * write/read, an HTTP API request, no leaked connections, clean shutdown). Exit code 1 only if the PRODUCTION pool fails to recover.
 * "curve" mode: opens raw connections and tests each after a different idle time, to measure the host's real idle limit.
 *
 * Isolation: only mirro_compat_v2 (the guard accepts nothing else), scratch table mirro_idleprobe_<run>, one synthetic user that is
 * deleted again. Prints no credentials.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import mysql from 'mysql2/promise';
import { baseShape, buildEnvSchema, dbShape, ConfigError, formatConfigError, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';
import { createPool, withTransaction } from '@mirro/shared/db';
import { createLogger } from '@mirro/shared/logger';
import { createApp } from '../../server/src/app.js';
import { noopNotifier } from '../../server/src/clients/realtimeNotifier.js';
import { parseServerConfig } from '../../server/src/config.js';

const args = process.argv.slice(2);
const arg = (name, d) => (args.find((a) => a.startsWith(`--${name}=`)) ?? `--${name}=${d}`).split('=')[1];
loadRootEnv();
let db;
try {
  db = getDbConfig(parseConfig(buildEnvSchema({ ...baseShape, ...dbShape }), process.env, 'database'));
} catch (err) {
  if (err instanceof ConfigError) (console.error(formatConfigError(err)), process.exit(1));
  throw err;
}
const refuse = (m) => (console.error(`Refusing to run: ${m}`), process.exit(1));
const loopback = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(String(db.host).toLowerCase()) || /^127\./.test(db.host);
// MIRRO_PROBE_SELFTEST=1 is for checking this script itself against the LOCAL test database (mirro_test_db on a loopback host, no TLS).
// It is refused for any other database or host, so it cannot be used to point the probe at something else.
const selftest = process.env.MIRRO_PROBE_SELFTEST === '1';
if (!db.configured) refuse('DB_USER is not set.');
if (selftest) {
  if (db.database !== 'mirro_test_db' || !loopback) refuse('MIRRO_PROBE_SELFTEST only allows mirro_test_db on a loopback host.');
} else {
  if (db.database !== 'mirro_compat_v2') refuse(`the only database this probe may use is mirro_compat_v2 (DB_NAME is "${db.database}").`);
  if (arg('expect-db', '') && arg('expect-db', '') !== db.database) refuse('--expect-db does not match DB_NAME.');
  if (args.includes('--remote-only') && loopback) refuse('--remote-only was given but the host is a loopback address.');
  if (!db.ssl || db.ssl.rejectUnauthorized === false) refuse('TLS with certificate verification is required.');
}
if (args.includes('--dry-run')) (console.log('Dry run: the guards passed; no connection was attempted.'), process.exit(0));

const mode = arg('mode', 'pool');
const idleSeconds = Number(arg('idle-seconds', 400));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Number(process.hrtime.bigint()) / 1e6;
const results = [];
const record = (name, status, detail = '') => {
  results.push({ name, status });
  console.log(`  [${status.padEnd(4)}] ${name}${detail ? `: ${detail}` : ''}`);
};
const attempt = async (name, fn, { informational = false } = {}) => {
  try {
    const detail = await fn();
    record(name, 'PASS', detail ?? '');
    return true;
  } catch (err) {
    record(name, informational ? 'INFO' : 'FAIL', `${err.code ?? err.name}: ${String(err.message).slice(0, 140)}`);
    return false;
  }
};
const rawOptions = { host: db.host, port: db.port, user: db.user, password: db.password, database: db.database, ssl: db.ssl, charset: 'utf8mb4', connectTimeout: 15_000 };
const limit = (promise, ms, label) => Promise.race([promise, sleep(ms).then(() => { throw Object.assign(new Error(`no answer within ${ms / 1000} s (${label})`), { code: 'PROBE_TIMEOUT' }); })]);

async function curve() {
  const times = [15, 30, 60, 120, 240, 330];
  console.log(`Idle curve: ${times.length} raw connections, each tested after a different idle time (about ${times.at(-1)} s in total)`);
  const first = await mysql.createConnection(rawOptions);
  const [[wt]] = await first.query('SELECT @@wait_timeout AS w, @@interactive_timeout AS i').catch(() => [[{}]]);
  console.log(`  server wait_timeout=${wt.w ?? 'n/a'} s, interactive_timeout=${wt.i ?? 'n/a'} s (the session's own idle limit, if the server enforces one)`);
  await first.end();
  const conns = await Promise.all(times.map(() => mysql.createConnection(rawOptions)));
  await Promise.all(conns.map((c) => c.query('SELECT 1')));
  const started = now();
  await Promise.all(
    times.map(async (t, i) => {
      await sleep(t * 1000 - (now() - started));
      const t0 = now();
      try {
        await limit(conns[i].query('SELECT 1'), 30_000, 'SELECT 1');
        record(`idle ${t} s`, 'PASS', `connection still alive (${(now() - t0).toFixed(0)} ms)`);
      } catch (err) {
        record(`idle ${t} s`, 'INFO', `connection DEAD: ${err.code ?? err.name}, answered in ${(now() - t0).toFixed(0)} ms (${err.message.slice(0, 80)})`);
      }
      await conns[i].destroy();
    }),
  );
  console.log('The shortest idle time that shows DEAD (and the wait_timeout above) is the limit the pool must stay below.');
}

async function poolMode() {
  const table = `mirro_idleprobe_${crypto.randomBytes(3).toString('hex')}`;
  const email = `probe-${crypto.randomBytes(4).toString('hex')}@idleprobe.test.mirro.invalid`;
  const ids = new Set();
  const track = (pool) => pool.on('connection', (c) => ids.add(c.threadId));
  const production = createPool({ ...db, poolSize: 3 }); // exactly what the services build (eviction on, default 60 s)
  const control = createPool({ ...db, poolSize: 3, poolIdleTimeoutMs: 0 }); // same, but nothing evicts idle connections
  track(production);
  track(control);
  console.log(`Application pool probe: production pool maxIdle=${production.pool.config.maxIdle}, idleTimeout=${production.pool.config.idleTimeout} ms; control pool maxIdle=${control.pool.config.maxIdle}; idle ${idleSeconds} s`);
  const raw = await mysql.createConnection(rawOptions);
  let server;
  let base;
  try {
    const [[info]] = await production.query('SELECT VERSION() AS v, @@wait_timeout AS w');
    console.log(`  server ${/tidb/i.test(info.v) ? 'TiDB-compatible' : 'MySQL'}, wait_timeout=${info.w} s`);
    await production.query(`CREATE TABLE \`${table}\` (id INT NOT NULL AUTO_INCREMENT, token VARCHAR(40) NOT NULL, data LONGBLOB NULL, PRIMARY KEY (id), UNIQUE KEY uq_token (token)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    // the real Express app on the production pool, on a random local port
    const config = parseServerConfig({ JWT_SECRET: crypto.randomBytes(32).toString('hex'), INTERNAL_SECRET: crypto.randomBytes(32).toString('hex'), CORS_ORIGIN: 'http://localhost:5173', BCRYPT_COST: '4', RATE_LIMIT_ENABLED: 'false' });
    const up = async () => ({ status: 'up', latencyMs: 1 });
    const app = createApp({ config, db: production, notifier: noopNotifier, logger: createLogger({ service: 'probe', silent: true }), probes: { database: up, realtime: up, worker: up }, version: 'probe' });
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;

    // use everything once, then release: the connections are now idle
    await production.query('SELECT 1');
    const held = await Promise.all([control.getConnection(), control.getConnection(), control.getConnection()]);
    await Promise.all(held.map((c) => c.query('SELECT 1')));
    held.forEach((c) => c.release());
    await raw.query('SELECT 1');
    console.log(`  before idling: production pool all=${production.pool._allConnections.length} free=${production.pool._freeConnections.length}; control pool all=${control.pool._allConnections.length} free=${control.pool._freeConnections.length}`);

    for (let waited = 0; waited < idleSeconds; waited += 60) {
      await sleep(Math.min(60, idleSeconds - waited) * 1000);
      console.error(`  ... idle ${Math.min(waited + 60, idleSeconds)} of ${idleSeconds} s`);
    }
    console.log(`  after idling: production pool all=${production.pool._allConnections.length} free=${production.pool._freeConnections.length}; control pool all=${control.pool._allConnections.length} free=${control.pool._freeConnections.length}`);

    await attempt('raw connection kept idle for the whole time (information only)', async () => {
      await limit(raw.query('SELECT 1'), 30_000, 'raw');
      return 'still alive';
    }, { informational: true });
    await attempt('CONTROL pool (no eviction): first request after idle recovers', async () => {
      await limit(control.query('SELECT 1 AS one'), 30_000, 'control pool');
      return 'recovered';
    }, { informational: true });

    // ---- the production pool: every check below must pass ----
    let productionOk = true;
    const must = async (name, fn) => {
      productionOk = (await attempt(name, fn)) && productionOk;
    };
    await must('production pool: first query after idle', async () => {
      const t = now();
      const [[r]] = await limit(production.query('SELECT 1 AS one'), 30_000, 'production pool');
      if (r.one !== 1) throw new Error('wrong answer');
      return `${(now() - t).toFixed(0)} ms (includes opening a new connection if the old ones were evicted or closed)`;
    });
    await must('production pool: transaction commits', async () => {
      await limit(withTransaction(production, (c) => c.execute(`INSERT INTO \`${table}\` (token) VALUES (?)`, ['tx-after-idle'])), 30_000, 'transaction');
      const [[r]] = await production.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE token = 'tx-after-idle'`);
      if (Number(r.n) !== 1) throw new Error(`expected exactly one row, found ${r.n}`);
    });
    await must('production pool: persistence-style binary write and read (300 KB)', async () => {
      const data = crypto.randomBytes(300 * 1024);
      await withTransaction(production, (c) => c.execute(`INSERT INTO \`${table}\` (token, data) VALUES (?, ?)`, ['blob-after-idle', data]));
      const [[row]] = await production.execute(`SELECT data FROM \`${table}\` WHERE token = ?`, ['blob-after-idle']);
      if (Buffer.compare(row.data, data) !== 0) throw new Error('bytes differ');
    });
    await must('production pool: a real API request (register a synthetic user) succeeds', async () => {
      const res = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'mirro' }, body: JSON.stringify({ name: 'Idle Probe', email, password: 'correct horse battery' }) });
      if (res.status !== 201) throw new Error(`HTTP ${res.status}`);
      return 'HTTP 201';
    });
    await must('production pool: no leaked connections once everything is released', async () => {
      const all = production.pool._allConnections.length;
      const free = production.pool._freeConnections.length;
      if (all !== free) throw new Error(`${all} open but only ${free} free`);
      if (all > 3) throw new Error(`${all} connections exceed the limit of 3`);
      return `all=${all} free=${free} (limit 3)`;
    });

    // ---- clean-up of the synthetic data, then clean shutdown ----
    const [[u]] = await production.query('SELECT id FROM users WHERE email = ?', [email]);
    if (u) {
      await production.query('DELETE FROM workspaces WHERE owner_id = ?', [u.id]);
      await production.query('DELETE FROM users WHERE id = ?', [u.id]);
    }
    await production.query(`DROP TABLE IF EXISTS \`${table}\``);
    await new Promise((r) => server.close(r));
    server = null;
    await production.end();
    await control.end();
    await raw.end().catch(() => {});
    const checker = await mysql.createConnection(rawOptions);
    const open = async () => Number((await checker.query('SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ID IN (?)', [[...ids]]))[0][0].n);
    let left = await open();
    for (let i = 0; i < 20 && left > 0; i++) {
      await sleep(250);
      left = await open();
    }
    await checker.end();
    if (left === 0) record('clean shutdown: the database sees every pool connection closed', 'PASS', `${ids.size} connections opened by this probe, 0 left`);
    else {
      record('clean shutdown: the database sees every pool connection closed', 'FAIL', `${left} still open`);
      productionOk = false;
    }
    console.log(productionOk ? '\nRESULT: the production pool recovered from the idle period and passed every check.' : '\nRESULT: the production pool did NOT fully recover (see FAIL lines).');
    process.exitCode = productionOk ? 0 : 1;
  } catch (err) {
    console.log(`\nRESULT: probe aborted: ${err.code ?? err.name}: ${String(err.message).slice(0, 160)}`);
    process.exitCode = 1;
  } finally {
    if (server) server.close();
    await Promise.allSettled([production.end(), control.end(), raw.end()]);
  }
}

await (mode === 'curve' ? curve() : poolMode());
process.exit(process.exitCode ?? 0);
