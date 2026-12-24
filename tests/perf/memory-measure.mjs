/**
 * Opt-in measurement of the memory used by the three production server processes (NOT part of `npm test`).
 *
 *   node tests/perf/memory-measure.mjs [--out docs/perf-phase9b-memory.json]
 *
 * It starts the real production launcher (scripts/start-all.mjs, NODE_ENV=production, database mirro_test_db, a simulated platform PORT),
 * drives it only through the public port and samples each process from outside with PowerShell (WorkingSet64 = resident memory,
 * PrivateMemorySize64 = committed private memory). The browser and the MySQL server are NOT included. Windows numbers: Linux RSS
 * differs somewhat (different allocator, shared libraries), so treat them as an estimate, not a guarantee for a 512 MB host.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createObject } from '@mirro/shared/doc';
import { testDbConfig } from '../helpers/api.js';
import { TestClient, sleep } from '../helpers/realtime.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC = 5290;
const base = `http://127.0.0.1:${PUBLIC}`;
const wsUrl = `ws://127.0.0.1:${PUBLIC}/ws`;
const outIdx = process.argv.indexOf('--out');
const outFile = outIdx > 0 ? process.argv[outIdx + 1] : null;

const db = testDbConfig();
let log = '';
const stack = spawn(process.execPath, ['scripts/start-all.mjs'], {
  cwd: root,
  env: { ...process.env, NODE_ENV: 'production', PORT: String(PUBLIC), REALTIME_PORT: '5291', WORKER_PORT: '5292', DB_NAME: db.database, EVAL_ENABLED: 'true', RATE_LIMIT_ENABLED: 'false', BCRYPT_COST: '4', COOKIE_SECURE: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
stack.stdout.on('data', (d) => (log += d));
stack.stderr.on('data', (d) => (log += d));

const json = async (method, url, { token, body } = {}) => {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
};
async function until(fn, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn().catch(() => false)) return; await sleep(300); }
  throw new Error('timed out');
}

function sample(pids) {
  const ids = Object.values(pids).join(',');
  const ps = spawnSync('powershell', ['-NoProfile', '-Command', `Get-Process -Id ${ids} | ForEach-Object { "$($_.Id) $($_.WorkingSet64) $($_.PrivateMemorySize64)" }`], { encoding: 'utf8' });
  const byPid = {};
  for (const line of ps.stdout.trim().split(/\r?\n/)) {
    const [pid, ws, priv] = line.split(' ').map(Number);
    byPid[pid] = { ws, priv };
  }
  const row = {};
  let totalWs = 0;
  let totalPriv = 0;
  for (const [name, pid] of Object.entries(pids)) {
    const m = byPid[pid] ?? { ws: 0, priv: 0 };
    row[name] = { workingSetMiB: +(m.ws / 1048576).toFixed(1), privateMiB: +(m.priv / 1048576).toFixed(1) };
    totalWs += m.ws;
    totalPriv += m.priv;
  }
  row.total = { workingSetMiB: +(totalWs / 1048576).toFixed(1), privateMiB: +(totalPriv / 1048576).toFixed(1) };
  return row;
}
/** Three samples one second apart; report the largest total (peak of the settled state). */
async function settle(pids, label) {
  await sleep(2500);
  let best = null;
  for (let i = 0; i < 3; i++) {
    const s = sample(pids);
    if (!best || s.total.workingSetMiB > best.total.workingSetMiB) best = s;
    await sleep(1000);
  }
  console.log(`${label}: total working set ${best.total.workingSetMiB} MiB (api ${best.server.workingSetMiB}, realtime ${best.realtime.workingSetMiB}, worker ${best.worker.workingSetMiB})`);
  return { label, ...best };
}

const results = [];
try {
  await until(async () => (await fetch(`${base}/api/health`).then((r) => r.json())).status === 'ok');
  const pids = {};
  for (const m of log.matchAll(/started (\w+) pid=(\d+)/g)) pids[m[1]] = Number(m[2]);
  const nodeVersion = process.version;

  results.push(await settle(pids, 'idle (just started, no traffic)'));

  const fill = async (token, boardId, n) => {
    const c = await TestClient.join(wsUrl, token, boardId);
    for (let i = 0; i < n; i += 100) {
      await c.editAndAck(() => { for (let j = 0; j < Math.min(100, n - i); j++) createObject(c.doc, { type: 'sticky', x: (i + j) * 9, y: j * 5, w: 120, h: 80, text: `note ${i + j} with some typical sticky text` }); }, { timeout: 30_000 });
    }
    return c;
  };

  const s200 = (await json('POST', `${base}/api/eval/session`)).data;
  const c200 = await fill(s200.owner_token, s200.board_id, 200);
  results.push(await settle(pids, 'one board, 200 objects, 1 client'));

  const s2k = (await json('POST', `${base}/api/eval/session`)).data;
  const c2k = await fill(s2k.owner_token, s2k.board_id, 2000);
  results.push(await settle(pids, 'two boards loaded (200 + 2,000 objects), 2 clients'));

  const extra = [];
  for (let i = 0; i < 9; i++) extra.push(await TestClient.join(wsUrl, i % 2 ? s2k.editor_token : s2k.viewer_token, s2k.board_id));
  for (const [i, c] of extra.entries()) c.awareness.setLocalStateField('cursor', { x: i * 10, y: i * 5 });
  // some live editing from several clients so awareness and updates fan out
  for (let r = 0; r < 20; r++) { const c = extra[1 + (r % 4) * 2] ?? c2k; if (c.role !== 'viewer') c.doc.transact(() => createObject(c.doc, { type: 'rect', x: r * 11, y: 7, w: 60, h: 40, text: `live ${r}` })); }
  await sleep(1500);
  results.push(await settle(pids, '2,000-object board with 11 connected clients (10 editing/viewing + owner)'));

  let created = 0;
  for (let i = 0; i < 300; i++) {
    const r = await json('POST', `${base}/api/boards/${s2k.board_id}/comments`, { token: s2k.owner_token, body: { body: `Thread ${i}: a representative comment with a few words`, x: (i % 50) * 220 + 10, y: Math.floor(i / 50) * 220 + 10 } });
    if (r.status === 200 || r.status === 201) created++;
    if (i % 3 === 0 && r.data?.comment?.id) for (const reply of ['Agreed.', 'Let us discuss.']) await json('POST', `${base}/api/boards/${s2k.board_id}/comments`, { token: s2k.editor_token, body: { body: reply, parentId: r.data.comment.id } });
  }
  if (created < 290) throw new Error(`only ${created} comment threads were created`);
  for (let i = 0; i < 6; i++) await json('GET', `${base}/api/boards/${s2k.board_id}/comments?limit=100`, { token: s2k.viewer_token });
  results.push({ ...(await settle(pids, `same board plus ${created} comment threads (+ replies), comments listed`)), commentThreads: created });

  await Promise.all([c200.close(), c2k.close(), ...extra.map((c) => c.close())]);
  await sleep(1000);
  results.push(await settle(pids, 'all clients disconnected, rooms still cached or just unloaded'));
  await sleep(12_000);
  results.push(await settle(pids, '12 s later (idle again)'));

  const report = { measuredAt: new Date().toISOString(), node: nodeVersion, platform: process.platform, method: 'PowerShell Get-Process WorkingSet64 / PrivateMemorySize64 of the three child processes; browser and MySQL excluded', note: 'Windows numbers; Linux RSS can differ. Local only, not a hosted prediction.', results };
  if (outFile) fs.writeFileSync(path.resolve(root, outFile), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report.results.map((r) => ({ label: r.label, total: r.total.workingSetMiB, private: r.total.privateMiB })), null, 1));
} finally {
  for (const m of log.matchAll(/started (\w+) pid=(\d+)/g)) { try { process.kill(Number(m[2]), 'SIGKILL'); } catch { /* gone */ } }
  try { stack.kill('SIGKILL'); } catch { /* gone */ }
}
process.exit(0);
