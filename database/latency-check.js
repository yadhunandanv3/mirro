/**
 * Measures the REAL latency between this machine and a hosted MySQL-compatible database, for the operations Mirro performs.
 *
 *   node database/latency-check.js --expect-db=NAME --remote-only [--json] [--dry-run] [--idle-probe-seconds=N]
 *
 * --idle-probe-seconds=N additionally opens two idle connections (one without TCP keep-alive, one probing after 30 s like Mirro's pool) and
 * checks them after N seconds of silence. Use N=400 to test the common 350 s idle limit of cloud load balancers.
 *
 * Guards (same as compat-check): the database name must contain "test" or "compat" and match --expect-db when given, a loopback host is
 * refused with --remote-only, TLS verification is never switched off. It creates scratch tables named mirro_lat_<run>_* and drops them.
 * It prints no credentials. The numbers describe THIS network path (your machine to the database); a deployment next to the database
 * will see different (usually much lower) latency, so they are an upper-bound style estimate, not a prediction.
 */
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { baseShape, buildEnvSchema, dbShape, ConfigError, formatConfigError, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
loadRootEnv();
let db;
try {
  db = getDbConfig(parseConfig(buildEnvSchema({ ...baseShape, ...dbShape }), process.env, 'database'));
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(formatConfigError(err));
    process.exit(1);
  }
  throw err;
}
const expect = (args.find((a) => a.startsWith('--expect-db=')) ?? '').slice('--expect-db='.length);
const loopback = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(String(db.host).toLowerCase()) || /^127\./.test(db.host);
const refuse = (m) => (console.error(`Refusing to run: ${m}`), process.exit(1));
if (!db.configured) refuse('DB_USER is not set.');
if (!/^mirro_[a-z0-9_]*(test|compat)[a-z0-9_]*$/.test(db.database)) refuse(`database "${db.database}" is not an allowed test/candidate database.`);
if (expect && expect !== db.database) refuse(`DB_NAME is "${db.database}" but --expect-db requires "${expect}".`);
if (args.includes('--remote-only') && loopback) refuse('--remote-only was given but the host is a loopback address.');
if (db.ssl && db.ssl.rejectUnauthorized === false) refuse('certificate verification is disabled.');
if (args.includes('--dry-run')) {
  console.log('Dry run: the guards passed; no connection was attempted.');
  process.exit(0);
}

const open = () => mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password, database: db.database, ssl: db.ssl, serverPublicKey: db.serverPublicKey, charset: 'utf8mb4', timezone: 'Z', connectTimeout: 15_000, supportBigNumbers: true });
const now = () => Number(process.hrtime.bigint()) / 1e6;
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, minMs: +s[0].toFixed(1), medianMs: +q(0.5).toFixed(1), p95Ms: +q(0.95).toFixed(1), maxMs: +s[s.length - 1].toFixed(1) };
};
async function time(n, fn) {
  const xs = [];
  for (let i = 0; i < n; i++) {
    const t = now();
    await fn(i);
    xs.push(now() - t);
  }
  return stats(xs);
}

const P = `mirro_lat_${crypto.randomBytes(3).toString('hex')}_`;
const results = {};
const conns = [];
try {
  const connectTimes = [];
  for (let i = 0; i < 5; i++) {
    const t = now();
    const c = await open();
    connectTimes.push(now() - t);
    if (i === 0) {
      await c.query("SET time_zone = '+00:00'");
      conns.push(c);
    } else await c.end();
  }
  results.newConnectionWithTlsAndAuth = stats(connectTimes);
  const c = conns[0];
  const [[v]] = await c.query('SELECT VERSION() AS v');
  results.server = /tidb/i.test(v.v) ? 'TiDB-compatible' : 'MySQL';
  results.tls = c.connection.stream?.encrypted ? 'encrypted' : 'NOT encrypted';

  await c.query(`CREATE TABLE \`${P}rows\` (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, k INT NOT NULL, data LONGBLOB NULL, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  results.roundTripSelect1 = await time(60, () => c.query('SELECT 1'));
  results.insertAutocommit = await time(30, (i) => c.execute(`INSERT INTO \`${P}rows\` (k) VALUES (?)`, [i]));
  const update = Buffer.alloc(2048, 7);
  results.persistenceStyleCommit_begin_insert2KB_commit = await time(30, async (i) => {
    await c.beginTransaction();
    await c.execute(`INSERT INTO \`${P}rows\` (k, data) VALUES (?, ?)`, [1000 + i, update]);
    await c.commit();
  });
  results.threeStatementTransaction = await time(20, async (i) => {
    await c.beginTransaction();
    await c.execute(`INSERT INTO \`${P}rows\` (k) VALUES (?)`, [2000 + i]);
    await c.execute(`UPDATE \`${P}rows\` SET k = k + 1 WHERE k = ?`, [2000 + i]);
    await c.execute(`SELECT COUNT(*) FROM \`${P}rows\` WHERE k = ?`, [2001 + i]);
    await c.commit();
  });
  results.getLockRoundTrip = await time(15, async () => {
    await c.query('SELECT GET_LOCK(?, 2)', [`${P}l`]);
    await c.query('SELECT RELEASE_LOCK(?)', [`${P}l`]);
  });
  const snap = crypto.randomBytes(420 * 1024);
  let snapId = 0;
  results.snapshot420KB_write = await time(8, async () => {
    const [r] = await c.execute(`INSERT INTO \`${P}rows\` (k, data) VALUES (3000, ?)`, [snap]);
    snapId = r.insertId;
  });
  results.snapshot420KB_read = await time(8, () => c.execute(`SELECT data FROM \`${P}rows\` WHERE id = ?`, [snapId]));
  const big = crypto.randomBytes(5 * 1024 * 1024);
  let bigId = 0;
  results.blob5MiB_write = await time(3, async () => {
    const [r] = await c.execute(`INSERT INTO \`${P}rows\` (k, data) VALUES (4000, ?)`, [big]);
    bigId = r.insertId;
  });
  results.blob5MiB_read = await time(3, () => c.execute(`SELECT data FROM \`${P}rows\` WHERE id = ?`, [bigId]));

  // concurrency: 10 sessions, 10 committed transactions each
  const workers = [];
  for (let i = 0; i < 10; i++) workers.push(open());
  const ws = await Promise.all(workers);
  conns.push(...ws);
  const t0 = now();
  await Promise.all(ws.map(async (w, wi) => {
    for (let i = 0; i < 10; i++) {
      await w.beginTransaction();
      await w.execute(`INSERT INTO \`${P}rows\` (k, data) VALUES (?, ?)`, [5000 + wi * 100 + i, update]);
      await w.commit();
    }
  }));
  const total = now() - t0;
  results.concurrent10sessions_x10commits = { totalCommits: 100, wallMs: +total.toFixed(0), commitsPerSecond: +(100 / (total / 1000)).toFixed(1) };
  const [[cnt]] = await c.query(`SELECT COUNT(*) AS n FROM \`${P}rows\` WHERE k BETWEEN 5000 AND 5999`);
  results.concurrentRowsPresent = Number(cnt.n);

  const idleArg = args.find((a) => a.startsWith('--idle-probe-seconds='));
  const idleSeconds = idleArg ? Number(idleArg.split('=')[1]) : 0;
  if (idleSeconds > 0) {
    const openWith = (extra) => mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password, database: db.database, ssl: db.ssl, serverPublicKey: db.serverPublicKey, connectTimeout: 15_000, ...extra });
    const plainConn = await openWith({ enableKeepAlive: false });
    const keepConn = await openWith({ enableKeepAlive: true, keepAliveInitialDelay: 30_000 });
    conns.push(plainConn, keepConn);
    await plainConn.query('SELECT 1');
    await keepConn.query('SELECT 1');
    if (!asJson) console.error(`idle probe: waiting ${idleSeconds} s with two idle connections ...`);
    await new Promise((r) => setTimeout(r, idleSeconds * 1000));
    const probe = async (conn) => {
      const t = now();
      try {
        await Promise.race([conn.query('SELECT 1'), new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('no answer within 30 s'), { code: 'PROBE_TIMEOUT' })), 30_000))]);
        return `alive after ${idleSeconds} s idle (${(now() - t).toFixed(0)} ms)`;
      } catch (err) {
        return `DEAD after ${idleSeconds} s idle: ${err.code ?? err.name} (${(now() - t).toFixed(0)} ms)`;
      }
    };
    results.idleProbe = { idleSeconds, withoutKeepAlive: await probe(plainConn), withKeepAlive30s: await probe(keepConn) };
  }
} catch (err) {
  results.error = `${err.code ?? err.name}: ${String(err.message).slice(0, 160)}`;
} finally {
  await conns[0]?.query(`DROP TABLE IF EXISTS \`${P}rows\``).catch(() => {});
  for (const c of conns) await c.end().catch(() => {});
}
if (asJson) console.log(JSON.stringify({ database: db.database, results }, null, 2));
else {
  console.log(`Database latency (database "${db.database}", ${results.server ?? '?'}, ${results.tls ?? '?'}); times in milliseconds`);
  for (const [k, v] of Object.entries(results)) {
    if (typeof v === 'object' && k === 'idleProbe') console.log(`  idleProbe: ${JSON.stringify(v)}`);
    else if (typeof v === 'object') console.log(`  ${k.padEnd(52)} ${Object.entries(v).map(([a, b]) => `${a}=${b}`).join(' ')}`);
    else if (k !== 'server' && k !== 'tls') console.log(`  ${k}: ${v}`);
  }
}
process.exit(results.error ? 1 : 0);
