// REAL Gemini smoke test (Phase 6). Manual only: `node tests/smoke/ai-live.mjs` (set AI_LIVE_DRY=1 to rehearse with the test
// provider and no network). It sends at most THREE generation requests in total, with synthetic, non-sensitive content only:
//   1. sticky note clustering   2. text-to-diagram   3. board summary
// Each goes through the real worker engine and the real realtime service (database: mirro_test_db). The "browsers" that watch the
// result are protocol-level test clients (Yjs over WebSocket), NOT real browsers: no UI is exercised here. Retries are turned off
// (maxAttempts = 1) and a hard counter refuses a fourth request, so failed attempts cannot eat the budget. The API key is read
// from .env by the provider and is never printed.
import fs from 'node:fs';
import { cleanupTestData } from '../helpers/api.js';
import { INTERNAL_SECRET, TestClient, createBoard, createFixture, startRealtime, waitUntil } from '../helpers/realtime.js';
import { addObject, patchOn, queueJob, readObjects, sticky, undoJob, waitDone, redoJob } from '../helpers/ai.js';
import { createLogger } from '@mirro/shared/logger';
import { createEngine } from '../../worker/src/engine.js';
import { loadWorkerConfig } from '../../worker/src/config.js';
import { createProvider } from '../../worker/src/providers/index.js';
import { TestProvider } from '../../worker/src/providers/TestProvider.js';

// AI_LIVE_ONLY=cluster|diagram|summary runs just that one case (one provider request). The budget below is still 3 in total.
const ONLY = process.env.AI_LIVE_ONLY ?? null;
// AI_LIVE_BUDGET lowers the hard cap (default 3). The follow-up verification of clustering uses 1.
const BUDGET = Math.min(3, Number(process.env.AI_LIVE_BUDGET ?? 3));
const DRY = process.env.AI_LIVE_DRY === '1';
const real = loadWorkerConfig();
if (!DRY && !real.aiStatus.configured) {
  console.error(`AI is not configured (missing ${real.aiStatus.missing.join(', ')}). Nothing was sent.`);
  process.exit(2);
}

const inner = DRY ? new TestProvider({ env: 'test' }) : createProvider(real);
const log = [];
let used = 0;
const provider = {
  name: inner.name,
  model: inner.model,
  async generate(args) {
    if (used >= BUDGET) throw new Error('smoke test budget exhausted: refusing a fourth generation request');
    used++;
    const entry = { n: used, status: null, latencyMs: null, usage: null, error: null };
    log.push(entry);
    try {
      const r = await inner.generate(args);
      Object.assign(entry, { status: r.status, latencyMs: r.latencyMs, usage: r.usage });
      return r;
    } catch (err) {
      Object.assign(entry, { status: err.status ?? null, error: `${err.kind ?? err.name}: ${err.message}` });
      throw err;
    }
  },
};

// Network-layer diagnostics that do NOT call the AI API: DNS lookup and a TLS handshake to the API host (no HTTP request is sent).
async function probeNetwork(host = 'generativelanguage.googleapis.com') {
  const out = {};
  const t0 = Date.now();
  try {
    const addrs = await (await import('node:dns')).promises.lookup(host, { all: true });
    out.dnsMs = Date.now() - t0;
    out.addresses = addrs.map((a) => `IPv${a.family}`).join(',');
  } catch (err) {
    out.dnsError = err.code ?? err.message;
  }
  const t1 = Date.now();
  await new Promise((resolve) => {
    import('node:tls').then(({ connect }) => {
      const c = connect({ host, port: 443, servername: host, timeout: 10_000 }, () => {
        out.tlsHandshakeMs = Date.now() - t1;
        c.destroy();
        resolve();
      });
      c.on('error', (e) => ((out.tlsError = e.code ?? e.message), resolve()));
      c.on('timeout', () => ((out.tlsError = 'timeout'), c.destroy(), resolve()));
    });
  });
  return out;
}
const network = DRY ? null : await probeNetwork();
if (network) console.log('network probe (no API call):', JSON.stringify(network));

const rt = await startRealtime();
const fx = await createFixture(rt.pool);
const owner = fx.users.owner.id;
const config = { ...real, env: DRY ? 'test' : real.env, internalSecret: INTERNAL_SECRET, realtimeUrl: rt.httpUrl, aiEngine: { ...real.aiEngine, maxAttempts: 1, pollMs: 50, workerId: 'ai-live-smoke' } };
const engine = createEngine({ pool: rt.pool, config, provider, logger: createLogger({ service: 'smoke', silent: true }) });
engine.start();


/** Everything the clustering verification asks for, beyond "the job succeeded". */
async function clusterChecks({ boardId, jobId, notesBefore, watchers }) {
  const out = {};
  const viewObjects = async (client = rt) => (client === rt ? await readObjects(rt, boardId, owner) : null);
  const objs = await viewObjects();
  const byId = new Map(objs.map((o) => [o.id, o]));
  const frames = objs.filter((o) => o.type === 'frame' && o.aiJobId === jobId);
  out.themes = frames.map((f) => ({ label: f.text, notes: objs.filter((o) => o.parentId === f.id).map((o) => o.text) }));
  out.frameCount = frames.length;
  out.originalIdsAndTextPreserved = notesBefore.every((n) => byId.get(n.id)?.text === n.text && byId.get(n.id)?.w === n.w && byId.get(n.id)?.h === n.h && byId.get(n.id)?.fill === n.fill);
  out.everyNoteInAFrame = notesBefore.every((n) => frames.some((f) => f.id === byId.get(n.id)?.parentId));
  out.noInventedObjects = objs.length === notesBefore.length + frames.length;
  const countFrames = (c) => [...c.doc.getMap('objects').values()].filter((m) => m.get('type') === 'frame').length;
  await waitUntil(() => watchers.every((w) => countFrames(w) === frames.length), { timeout: 8000, label: 'both protocol-level clients show the frames' });
  out.twoProtocolClientsSawFrames = watchers.map(countFrames);
  const [rows] = await rt.pool.query('SELECT seq, kind FROM board_updates WHERE board_id = ? ORDER BY seq', [boardId]);
  const [[op]] = await rt.pool.query('SELECT state, cas_version, JSON_LENGTH(created_hashes) AS created FROM ai_operations WHERE job_id = ?', [jobId]);
  out.mysql = { updateRows: rows.map((r) => r.kind), operation: op };
  // Undo AI and Redo AI, seen by both protocol-level clients
  const undone = await undoJob(rt, boardId, owner, jobId);
  const afterUndo = await readObjects(rt, boardId, owner);
  await waitUntil(() => watchers.every((w) => countFrames(w) === 0), { timeout: 8000, label: 'both protocol-level clients show the undo' });
  out.undo = { status: undone.status, state: undone.body?.state, frames: afterUndo.filter((o) => o.type === 'frame').length, notesBackWhereTheyWere: notesBefore.every((n) => { const a = afterUndo.find((o) => o.id === n.id); return a && a.x === n.x && a.y === n.y && (a.parentId ?? null) === null; }), clientsSawUndo: true };
  const redone = await redoJob(rt, boardId, owner, jobId);
  await waitUntil(() => watchers.every((w) => countFrames(w) === frames.length), { timeout: 8000, label: 'both protocol-level clients show the redo' });
  out.redo = { status: redone.status, state: redone.body?.state, frames: (await readObjects(rt, boardId, owner)).filter((o) => o.type === 'frame').length, clientsSawRedo: true };
  // persistence after a reload: the realtime service is restarted (the room is rebuilt from MySQL) and a brand new protocol-level client joins
  const port = rt.port;
  await rt.stop();
  const fresh = await startRealtime({ port });
  const reloaded = await readObjects(fresh, boardId, owner);
  const late = await TestClient.join(fresh.url, fx.users.viewer.token, boardId);
  await waitUntil(() => late.doc.getMap('objects').size === reloaded.length, { timeout: 8000, label: 'a new client syncs after the restart' });
  const [[opAfter]] = await fresh.pool.query('SELECT state FROM ai_operations WHERE job_id = ?', [jobId]);
  const re = new Map(reloaded.map((o) => [o.id, o]));
  out.afterReload = { frames: reloaded.filter((o) => o.type === 'frame' && o.aiJobId === jobId).length, notesStillInFrames: notesBefore.every((n) => re.get(n.id)?.parentId), operationState: opAfter.state, newClientSawAll: late.doc.getMap('objects').size === reloaded.length };
  // the created frames are ordinary editable objects: rename one and move a note through the normal gateway
  const frame = reloaded.find((o) => o.type === 'frame' && o.aiJobId === jobId);
  const rename = await patchOn(fresh, boardId, owner, frame.id, { text: `${frame.text} (edited)` });
  const move = await patchOn(fresh, boardId, owner, notesBefore[0].id, { x: re.get(notesBefore[0].id).x + 10 });
  out.editable = { frameRenameStatus: rename.status, noteMoveStatus: move.status, frameTextNow: rename.body?.object?.text };
  await late.close();
  await fresh.stop();
  await fresh.end();
  rtAfterRestart = true;
  return out;
}
let rtAfterRestart = false;

let seededIds = [];
const report = { network, mode: DRY ? 'DRY RUN (test provider, no network)' : 'REAL GEMINI', model: provider.model, tests: [] };

async function runCase(name, type, params, seed) {
  if (ONLY && ONLY !== type) return;
  const boardId = await createBoard(rt.pool, fx, name);
  await seed(boardId);
  const before = (await readObjects(rt, boardId, owner)).length;
  const watcher = await TestClient.join(rt.url, fx.users.viewer.token, boardId);
  const watcher2 = await TestClient.join(rt.url, fx.users.editor.token, boardId);
  const notesBefore = type === 'cluster' ? (await readObjects(rt, boardId, owner)).filter((o) => o.type === 'sticky') : [];
  const callsBefore = used;
  const id = await queueJob(rt.pool, { boardId, userId: owner, type, params: params(boardId) });
  const job = await waitDone(rt, id, 120_000);
  const call = log[callsBefore] ?? null;
  const objects = await readObjects(rt, boardId, owner);
  const created = objects.filter((o) => o.aiJobId === id);
  const [usage] = (await rt.pool.query('SELECT outcome, http_status, prompt_tokens, output_tokens, latency_ms FROM ai_usage_log WHERE job_id = ?', [id]))[0];
  const entry = {
    task: name,
    providerRequests: used - callsBefore,
    providerStatus: call?.status ?? null,
    providerError: call?.error ?? null,
    responseMs: call?.latencyMs ?? null,
    tokens: call?.usage ?? null,
    loggedOutcome: usage?.outcome ?? null,
    jobStatus: job.status,
    schemaAndSemanticValidation: job.status === 'succeeded' ? 'passed' : `not reached or failed (${job.error_code})`,
    errorCode: job.error_code,
    errorMessage: job.error_message,
    canvasObjectsCreated: created.length,
    boardObjectsBefore: before,
    boardObjectsAfter: objects.length,
  };
  if (job.status === 'succeeded') {
    try {
      await waitUntil(() => watcher.doc.getMap('objects').size === objects.length, { timeout: 8000, label: 'second client sync' });
      entry.realtimeSync = `a second connected protocol-level client (not a browser) saw all ${objects.length} objects`;
    } catch {
      entry.realtimeSync = 'FAILED: a second connected protocol-level client did not receive the result';
    }
    if (type === 'cluster') {
      entry.clusterVerification = await clusterChecks({ boardId, jobId: id, notesBefore, watchers: [watcher, watcher2] });
    } else if (created.length) {
      const undone = await undoJob(rt, boardId, owner, id);
      const after = (await readObjects(rt, boardId, owner)).length;
      entry.undo = { status: undone.status, state: undone.body?.state, objectsAfterUndo: after, restoredOriginalCount: after === before };
      const redone = await redoJob(rt, boardId, owner, id);
      entry.redo = { status: redone.status, state: redone.body?.state, objectsAfterRedo: (await readObjects(rt, boardId, owner)).length };
    }
    entry.sample = type === 'cluster' ? objects.filter((o) => o.type === 'frame').map((f) => f.text) : type === 'diagram' ? created.filter((o) => o.type !== 'connector').map((o) => `${o.type}:${o.text}`) : job.result?.summary?.summary;
  }
  await watcher.close();
  await watcher2.close();
  report.tests.push(entry);
  console.log(JSON.stringify(entry, null, 1));
}

try {
  await runCase('1 sticky note clustering', 'cluster', () => ({ selectedIds: seededIds }), async (boardId) => {
    const notes = ['Login API returns errors.', 'Database queries are slow.', 'Improve button colors.', 'Improve mobile navigation.', 'Add payment integration.', 'Add chatbot support.'];
    const ids = [];
    for (const [i, t] of notes.entries()) ids.push((await sticky(rt, boardId, owner, t, (i % 3) * 200, Math.floor(i / 3) * 200)).id);
    seededIds = ids;
  });
  await runCase('2 text-to-diagram', 'diagram', () => ({ prompt: 'Draw the architecture of a URL shortener including client, API service, cache and database.', viewport: { x: 0, y: 0 } }), async () => {});
  await runCase('3 board summary', 'summary', () => ({}), async (boardId) => {
    const texts = ['Q3 roadmap planning meeting', 'We decided to ship the mobile redesign in September.', 'Decision: keep the free tier for small teams.', 'Action: Priya will draft the pricing page copy.', 'Action: Marco will benchmark the search API.', 'Open question: should we localise to German first?', 'Customers asked for dark mode.', 'Support tickets about login are down 20 percent.'];
    for (const [i, t] of texts.entries()) await addObject(rt, boardId, owner, { type: 'sticky', x: (i % 4) * 200, y: Math.floor(i / 4) * 200, w: 180, h: 180, text: t });
  });
} finally {
  report.providerRequestsUsed = used;
  console.log(`\nProvider requests used: ${used} of ${BUDGET}`);
  const file = DRY ? '.tmp-ai-live-dry.json' : 'docs/ai-live-smoke.json';
  const current = { ...report, at: new Date().toISOString() };
  // keep earlier runs: the file is a history, newest last
  let history = [];
  if (!DRY && fs.existsSync(file)) {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    history = old.runs ?? [old];
  }
  fs.writeFileSync(file, JSON.stringify(DRY ? current : { runs: [...history, current] }, null, 2));
  await engine.stop();
  await cleanupTestData(rt.pool);
  if (!rtAfterRestart) await rt.stop();
  await rt.end();
}
