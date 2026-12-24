#!/usr/bin/env node
/**
 * Deployment feasibility smoke checks V1-V8 (architecture section 15.3 plus the browser-session check).
 * Every check is NON-DESTRUCTIVE: it reads, pings, or uses session-scoped TEMPORARY tables. Nothing is created,
 * paid for, or published. Checks that need credentials or a deployed URL print "PENDING" instead of guessing.
 *
 * Usage:  npm run smoke -- <v1|v2|v3|v4|v5|v6|v7|v8|all> [--url=...] [--minutes=10] [--blob-mb=5] [--confirm]
 *
 * Inputs come from flags or the environment (also read from the project .env):
 *   SMOKE_STATIC_URL   deployed SPA URL (V1, V8)
 *   SMOKE_WS_URL       wss://.../ws of the realtime service (V2)       SMOKE_REALTIME_URL  its https base URL (V2)
 *   SMOKE_SERVER_URL   https base URL of the API (V4, V8)
 *   DB_*               database to test (V3)
 *   GEMINI_API_KEY, GEMINI_MODEL (V5; also needs --confirm because it sends ONE real request)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import WebSocket from 'ws';
import { baseShape, buildEnvSchema, dbShape, getDbConfig, loadRootEnv, parseConfig } from '@mirro/shared/config';

loadRootEnv();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = Object.fromEntries(
  process.argv.slice(3).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  }),
);
const arg = (name, envName) => args[name] || (envName ? process.env[envName] : undefined);

const results = [];
const record = (id, status, message) => {
  results.push({ id, status, message });
  const tag = { PASS: '[PASS]', FAIL: '[FAIL]', PENDING: '[PENDING]', INFO: '[info]', WARN: '[warn]' }[status];
  console.log(`  ${tag} ${id}: ${message}`);
};
const pending = (id, why) => record(id, 'PENDING', why);

async function timed(fn) {
  const started = performance.now();
  const value = await fn();
  return { value, ms: Math.round(performance.now() - started) };
}

// V1: static host serves the SPA over HTTPS
async function v1() {
  const url = arg('url', 'SMOKE_STATIC_URL');
  if (!url) return pending('V1', 'Set SMOKE_STATIC_URL (or --url=) to the deployed SPA address.');
  const { value: res, ms } = await timed(() => fetch(url, { redirect: 'follow' }));
  const https = new URL(res.url).protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(new URL(res.url).hostname);
  record('V1', res.ok && https ? 'PASS' : 'FAIL', `HTTP ${res.status} in ${ms} ms, ${https ? 'served over HTTPS' : 'NOT https'}, content-type ${res.headers.get('content-type')}`);
  record('V1', 'INFO', `security headers: HSTS ${res.headers.has('strict-transport-security') ? 'yes' : 'no'}, CSP ${res.headers.has('content-security-policy') ? 'yes' : 'no'}`);
  const deep = await fetch(new URL('/board/does-not-exist', url));
  record('V1', deep.ok ? 'PASS' : 'WARN', `SPA deep-link fallback returns HTTP ${deep.status} (needs 200 so /board/:id works on refresh)`);
}

// V2: WSS stays open when idle, and cold-start time
async function v2() {
  const wsUrl = arg('url', 'SMOKE_WS_URL');
  const httpUrl = process.env.SMOKE_REALTIME_URL;
  if (!wsUrl) return pending('V2', 'Set SMOKE_WS_URL=wss://<realtime-host>/ws (the target needs REALTIME_DEV_ENABLED=true) and optionally SMOKE_REALTIME_URL.');
  if (httpUrl) {
    const { value: res, ms } = await timed(() => fetch(new URL('/health', httpUrl)));
    record('V2', 'INFO', `first /health request took ${ms} ms (HTTP ${res.status}). Run again after >15 min idle to measure cold start.`);
  }
  const minutes = Number(args.minutes ?? 10);
  const opened = Date.now();
  await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let pongs = 0;
    let finished = false;
    const done = (status, message) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      clearTimeout(end);
      record('V2', status, message);
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve();
    };
    const timer = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'dev.ping', nonce: String(Date.now()) })), 25000);
    const end = setTimeout(() => done(pongs > 0 ? 'PASS' : 'FAIL', `connection stayed open ${minutes} min with 25 s pings (${pongs} pongs)`), minutes * 60000);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'dev.ping', nonce: 'first' })));
    ws.on('message', (d) => {
      if (JSON.parse(d.toString()).t === 'dev.pong') pongs++;
    });
    ws.on('close', (code) => done('FAIL', `connection closed after ${Math.round((Date.now() - opened) / 1000)} s (code ${code})`));
    ws.on('error', (e) => done('FAIL', `connection error: ${e.code ?? e.message}`));
  });
}

// V3: MySQL capabilities, using session-scoped TEMPORARY tables only
async function v3() {
  const db = getDbConfig(parseConfig(buildEnvSchema({ ...baseShape, ...dbShape }), process.env, 'database'));
  if (!db.configured) return pending('V3', 'Set DB_HOST, DB_PORT, DB_USER, DB_PASSWORD (and DB_SSL=true for hosted MySQL) in .env.');
  // TEMPORARY tables need a current database, so the target database must already exist (npm run db:migrate creates it).
  let conn;
  try {
    conn = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password, ssl: db.ssl, serverPublicKey: db.serverPublicKey, database: db.database, connectTimeout: 8000 });
  } catch (e) {
    if (e.code === 'ER_BAD_DB_ERROR') return pending('V3', `Database "${db.database}" does not exist yet. Create it (or run npm run db:migrate) and re-run.`);
    throw e;
  }
  try {
    const { value: row, ms } = await timed(async () => (await conn.query('SELECT VERSION() AS v, @@max_allowed_packet AS p, @@max_connections AS c'))[0][0]);
    record('V3', Number.parseInt(row.v, 10) >= 8 ? 'PASS' : 'FAIL', `server ${row.v}, round trip ${ms} ms, max_allowed_packet ${Math.round(row.p / 1048576)} MiB, max_connections ${row.c}`);
    const [[tls]] = await conn.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
    record('V3', 'INFO', `TLS cipher: ${tls.Value || 'none (connection not encrypted)'}`);

    await conn.query('CREATE TEMPORARY TABLE smoke_blob (id INT PRIMARY KEY, data LONGBLOB NOT NULL) ENGINE=InnoDB');
    const mb = Number(args['blob-mb'] ?? 5);
    const payload = crypto.randomBytes(mb * 1024 * 1024);
    try {
      await conn.execute('INSERT INTO smoke_blob (id, data) VALUES (1, ?)', [payload]);
      const [[len]] = await conn.query('SELECT LENGTH(data) AS n FROM smoke_blob WHERE id = 1');
      record('V3', Number(len.n) === payload.length ? 'PASS' : 'FAIL', `stored and read back a ${mb} MiB LONGBLOB`);
    } catch (e) {
      record('V3', 'FAIL', `a ${mb} MiB LONGBLOB insert failed (${e.code}). Snapshots can exceed this: check the host's single-row limit.`);
    }

    await conn.beginTransaction();
    await conn.query('INSERT INTO smoke_blob (id, data) VALUES (2, "x")');
    await conn.query('SELECT * FROM smoke_blob WHERE id = 2 FOR UPDATE');
    await conn.rollback();
    const [after] = await conn.query('SELECT id FROM smoke_blob WHERE id = 2');
    record('V3', after.length === 0 ? 'PASS' : 'FAIL', 'transactions with SELECT ... FOR UPDATE and ROLLBACK work');

    const [[lock]] = await conn.query("SELECT GET_LOCK('mirro_smoke', 1) AS got");
    await conn.query("SELECT RELEASE_LOCK('mirro_smoke')");
    record('V3', Number(lock.got) === 1 ? 'PASS' : 'FAIL', 'GET_LOCK advisory locks work (used by the migration runner)');

    try {
      await conn.query('CREATE TEMPORARY TABLE smoke_json (j JSON NOT NULL, k CHAR(36) NULL) ENGINE=InnoDB');
      await conn.query('INSERT INTO smoke_json (j) VALUES (?)', [JSON.stringify({ ok: true })]);
      record('V3', 'PASS', 'JSON columns work');
    } catch (e) {
      record('V3', 'FAIL', `JSON column failed (${e.code})`);
    }
  } finally {
    await conn.end();
  }
}

// V4: services can reach each other
async function v4() {
  const url = arg('url', 'SMOKE_SERVER_URL');
  if (!url) return pending('V4', 'Set SMOKE_SERVER_URL to the deployed API base URL.');
  const { value: res, ms } = await timed(() => fetch(new URL('/api/health', url)));
  const body = await res.json().catch(() => null);
  if (!body) return record('V4', 'FAIL', `HTTP ${res.status} but no JSON body`);
  record('V4', body.checks?.database?.status === 'up' ? 'PASS' : 'FAIL', `API -> database: ${body.checks?.database?.status} (API answered in ${ms} ms)`);
  record('V4', body.checks?.realtime?.status === 'up' ? 'PASS' : 'FAIL', `API -> realtime: ${body.checks?.realtime?.status}`);
  record('V4', body.checks?.worker?.status === 'up' ? 'PASS' : 'FAIL', `API -> worker: ${body.checks?.worker?.status}`);
}

// V5: ONE small real Gemini request. Never loops.
async function v5() {
  const key = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL;
  if (!key || !model) return pending('V5', 'Set GEMINI_API_KEY and GEMINI_MODEL (a current id from the official docs).');
  if (!args.confirm) return pending('V5', 'Not run: this sends exactly ONE real request. Re-run with --confirm after you approve it.');
  // NOTE: the request shape below must be re-checked against the current official Gemini docs before relying on it.
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const { value: res, ms } = await timed(() =>
    fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Reply with the JSON object {"ok":true} and nothing else.' }] }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 20, temperature: 0 },
      }),
    }),
  );
  const limits = [...res.headers.entries()].filter(([k]) => /retry-after|ratelimit/i.test(k)).map(([k, v]) => `${k}=${v}`);
  const body = await res.json().catch(() => ({}));
  const text = body?.candidates?.[0]?.content?.parts?.[0]?.text;
  let parsed = false;
  try {
    parsed = JSON.parse(text)?.ok === true;
  } catch {
    parsed = false;
  }
  record('V5', res.ok && parsed ? 'PASS' : 'FAIL', `HTTP ${res.status} in ${ms} ms, JSON answer ${parsed ? 'valid' : 'not valid'}${body?.error ? `, error: ${body.error.status ?? body.error.code}` : ''}`);
  if (limits.length) record('V5', 'INFO', `rate-limit headers: ${limits.join(', ')}`);
  record('V5', 'INFO', 'Check the free-tier RPM/RPD for this model in Google AI Studio; the public docs did not list them.');
}

// V6: secrets present on the server side, absent from the client bundle
async function v6() {
  const required = ['JWT_SECRET', 'INTERNAL_SECRET', 'DB_HOST', 'DB_USER', 'DB_PASSWORD'];
  const missing = required.filter((k) => !process.env[k]);
  record('V6', missing.length ? 'WARN' : 'PASS', missing.length ? `not set in this environment: ${missing.join(', ')}` : 'all required variables are set (values are never printed)');
  const dist = path.join(ROOT, 'client', 'dist');
  if (!fs.existsSync(dist)) return pending('V6', 'client/dist not found. Run `npm run build` first to scan the bundle.');
  const files = fs.readdirSync(dist, { recursive: true }).map((f) => path.join(dist, String(f))).filter((f) => fs.statSync(f).isFile());
  const text = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const leaked = ['JWT_SECRET', 'INTERNAL_SECRET', 'DB_PASSWORD', 'GEMINI_API_KEY']
    .map((k) => process.env[k])
    .filter((v) => v && v.length >= 8 && text.includes(v));
  record('V6', leaked.length ? 'FAIL' : 'PASS', leaked.length ? `${leaked.length} secret value(s) found in client/dist` : `no secret values found in ${files.length} client bundle file(s)`);
}

// V7: how many processes the host allows (manual)
async function v7() {
  record('V7', 'INFO', 'Manual check. Record in docs/DEPLOYMENT_FEASIBILITY.md for the chosen host:');
  for (const q of [
    'How many free web services / processes may run at once? (need server, realtime, worker, or one container running three)',
    'Does a free instance sleep? After how long, and does an open WebSocket keep it awake?',
    'Is a background worker (no inbound HTTP) free, or must it run as a web service with a health endpoint?',
    'Is a credit card required to sign up?',
    'Can services call each other internally (private network) or only over the public internet?',
  ]) console.log(`           - ${q}`);
  record('V7', 'PENDING', 'answers must be filled in by hand once a host is chosen');
}

// V8: browser session cookies need the SPA and API to be same-site (or a rewrite proxy)
const PUBLIC_SUFFIXES = ['vercel.app', 'onrender.com', 'netlify.app', 'pages.dev', 'koyeb.app', 'fly.dev', 'up.railway.app', 'workers.dev', 'github.io', 'herokuapp.com'];
function site(host) {
  const suffix = PUBLIC_SUFFIXES.find((s) => host === s || host.endsWith(`.${s}`));
  const labels = host.split('.');
  if (suffix) return labels.slice(-(suffix.split('.').length + 1)).join('.');
  return labels.slice(-2).join('.');
}
async function v8() {
  const staticUrl = process.env.SMOKE_STATIC_URL || args.static;
  const apiUrl = process.env.SMOKE_SERVER_URL || args.api;
  if (!staticUrl || !apiUrl) return pending('V8', 'Set SMOKE_STATIC_URL and SMOKE_SERVER_URL.');
  const a = site(new URL(staticUrl).hostname);
  const b = site(new URL(apiUrl).hostname);
  record('V8', a === b ? 'PASS' : 'WARN', a === b ? `same site (${a}): SameSite cookies will work` : `CROSS-SITE (${a} vs ${b}): the refresh cookie would be a third-party cookie and may be blocked. Put the API behind the SPA's domain (rewrite/proxy) or use one parent domain.`);
  const origin = new URL(staticUrl).origin;
  const res = await fetch(new URL('/api/health', apiUrl), { headers: { Origin: origin } });
  const ok = res.headers.get('access-control-allow-origin') === origin && res.headers.get('access-control-allow-credentials') === 'true';
  record('V8', ok ? 'PASS' : 'FAIL', ok ? 'CORS allows the SPA origin with credentials' : 'CORS does not allow the SPA origin with credentials (check CORS_ORIGIN)');
}

const checks = { v1, v2, v3, v4, v5, v6, v7, v8 };
const which = (process.argv[2] ?? '').toLowerCase();
if (!which || (which !== 'all' && !checks[which])) {
  console.log('Usage: npm run smoke -- <v1|v2|v3|v4|v5|v6|v7|v8|all> [--url=...] [--minutes=10] [--blob-mb=5] [--confirm]');
  process.exit(which ? 1 : 0);
}
for (const [name, fn] of Object.entries(checks)) {
  if (which !== 'all' && which !== name) continue;
  console.log(`\n${name.toUpperCase()}`);
  try {
    await fn();
  } catch (err) {
    record(name.toUpperCase(), 'FAIL', `${err.code ?? err.name}: ${err.message}`.slice(0, 200));
  }
}
const failed = results.filter((r) => r.status === 'FAIL').length;
const pend = results.filter((r) => r.status === 'PENDING').length;
console.log(`\nSummary: ${results.filter((r) => r.status === 'PASS').length} passed, ${failed} failed, ${pend} pending`);
process.exit(failed ? 1 : 0);
