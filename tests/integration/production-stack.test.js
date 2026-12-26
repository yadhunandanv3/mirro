import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createObject, getObjects, listObjects } from '@mirro/shared/doc';
import { createPool } from '@mirro/shared/db';
import { AI_LOCK_WAIT_MS, lockAiTests } from '../helpers/ai.js';
import { dbAvailable, testDbConfig } from '../helpers/api.js';
import { TestClient, waitUntil } from '../helpers/realtime.js';

/**
 * The real production launcher (`scripts/start-all.mjs`, NODE_ENV=production) against mirro_test_db with a simulated platform PORT.
 * Everything is reached through the ONE public port; the private realtime and worker ports are only probed to prove they are private.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC = 5290;
const RT = 5291;
const WK = 5292;
const base = `http://127.0.0.1:${PUBLIC}`;
const wsUrl = `ws://127.0.0.1:${PUBLIC}/ws`;
const built = fs.existsSync(path.join(root, 'client', 'dist', 'index.html'));
const available = (await dbAvailable()) && built;
if (!available) console.warn('[production-stack.test] skipped: MySQL or client/dist (npm run build) is missing.');

const json = async (method, url, { token, body } = {}) => {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, data, text, headers: res.headers };
};
const listening = (port, host) => new Promise((resolve) => {
  const s = net.connect({ port, host, timeout: 1500 });
  s.once('connect', () => (s.destroy(), resolve(true)));
  s.once('error', () => resolve(false));
  s.once('timeout', () => (s.destroy(), resolve(false)));
});

describe.skipIf(!available)('production launcher through the single public port', () => {
  let stack;
  let pids = {};
  let log = '';
  let exited = null;
  let session;
  let lockPool;
  let unlock;

  beforeAll(async () => {
    const db = testDbConfig();
    // The launcher starts a REAL AI worker, and the AI job queue is global: its engine claims any queued job of the database, including the
    // ones of the AI test files (it cannot reach their realtime service, so those jobs stall). Like every file that runs a worker, hold the AI test lock.
    lockPool = createPool({ ...db, poolSize: 1 });
    unlock = await lockAiTests(lockPool);
    stack = spawn(process.execPath, ['scripts/start-all.mjs'], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'production', PORT: String(PUBLIC), REALTIME_PORT: String(RT), WORKER_PORT: String(WK), DB_NAME: db.database, COOKIE_SECURE: '', EVAL_ENABLED: 'true', RATE_LIMIT_ENABLED: 'false', BCRYPT_COST: '4' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const onData = (d) => { log += d.toString(); };
    stack.stdout.on('data', onData);
    stack.stderr.on('data', onData);
    stack.on('exit', (code) => { exited = code ?? 'signal'; });
    await waitUntil(async () => (await fetch(`${base}/api/health`).then((r) => r.json()).catch(() => null))?.status === 'ok', { timeout: 40_000, interval: 300, label: 'stack healthy' });
    for (const m of log.matchAll(/started (\w+) pid=(\d+)/g)) pids[m[1]] = Number(m[2]);
    session = (await json('POST', `${base}/api/eval/session`)).data;
  }, AI_LOCK_WAIT_MS + 60_000);

  afterAll(async () => {
    if (stack && exited === null) {
      // On Windows a signal terminates a process immediately, so kill each child tree explicitly (this test started them).
      for (const pid of Object.values(pids)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      try { stack.kill('SIGKILL'); } catch { /* gone */ }
      await waitUntil(() => exited !== null, { timeout: 8000, label: 'launcher exit' }).catch(() => {});
    }
    await unlock?.();
    await lockPool?.end();
  });

  it('starts three independent processes on three distinct ports', () => {
    expect(Object.keys(pids).sort()).toEqual(['realtime', 'server', 'worker']);
    expect(new Set(Object.values(pids)).size).toBe(3);
    expect(log).toMatch(new RegExp(`server pid=\\d+ on 0\\.0\\.0\\.0:${PUBLIC}`));
    expect(log).toMatch(new RegExp(`realtime pid=\\d+ on 127\\.0\\.0\\.1:${RT}`));
    expect(log).toMatch(new RegExp(`worker pid=\\d+ on 127\\.0\\.0\\.1:${WK}`));
  });

  it('reports every service healthy through the public API, and the private ports are loopback only', async () => {
    const { data } = await json('GET', `${base}/api/health`);
    expect(data).toMatchObject({ status: 'ok' });
    expect(JSON.stringify(data)).toMatch(/realtime/);
    expect(await listening(RT, '127.0.0.1')).toBe(true);
    expect(await listening(WK, '127.0.0.1')).toBe(true);
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (lan) {
      expect(await listening(PUBLIC, lan.address)).toBe(true); // the public port is reachable on the network address
      expect(await listening(RT, lan.address)).toBe(false); // the private ports are not
      expect(await listening(WK, lan.address)).toBe(false);
    }
  });

  it('serves the production client, deep links and a JSON 404 for unknown API routes; no internal gateway', async () => {
    for (const p of ['/', '/board/00000000-0000-0000-0000-000000000000', '/login']) {
      const r = await json('GET', base + p);
      expect(r.status).toBe(200);
      expect(r.text).toContain('<div id="root"');
      expect(r.headers.get('cache-control')).toMatch(/no-cache|no-store|max-age=0/);
    }
    expect((await json('GET', `${base}/api/nope`)).status).toBe(404);
    expect((await json('GET', `${base}/internal/boards/x/objects`)).status).toBe(404);
    const csp = (await fetch(base)).headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).not.toMatch(/localhost|127\.0\.0\.1/);
  });

  it('registers through the public port and issues an HttpOnly, Secure, SameSite=Lax refresh cookie, refreshes and logs out with a same-origin Origin', async () => {
    const email = `stack-${Date.now()}@test.mirro.invalid`;
    const reg = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'mirro' }, body: JSON.stringify({ email, password: 'correct horse battery', name: 'Stack Test' }) });
    expect(reg.status).toBeLessThan(300);
    const cookie = (reg.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    const attrs = (reg.headers.getSetCookie?.() ?? []).join(' ');
    expect(/HttpOnly/i.test(attrs)).toBe(true);
    expect(/;\s*Secure/i.test(attrs)).toBe(true); // production default; a browser accepts it on https only
    expect(/SameSite=Lax/i.test(attrs)).toBe(true);
    expect(cookie.length).toBeGreaterThan(10);
    // The page's own origin is accepted without any CORS_ORIGIN setting (the deployment hostname is not known in advance); a foreign one is not.
    const call = (path, origin) => fetch(`${base}/api/auth/${path}`, { method: 'POST', headers: { cookie, origin, 'x-requested-with': 'mirro' } });
    expect((await call('refresh', 'https://evil.example')).status).toBe(403);
    const refreshed = await call('refresh', base);
    expect(refreshed.status).toBe(200);
    const cookie2 = (refreshed.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    const out = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie: cookie2 || cookie, origin: base, 'x-requested-with': 'mirro' } });
    expect(out.status).toBeLessThan(300);
  });

  it('evaluation API works through the public port with the exact contract', async () => {
    expect(Object.keys(session).sort()).toEqual(['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token']);
    const post = await json('POST', `${base}/api/boards/${session.board_id}/objects`, { token: session.editor_token, body: { type: 'sticky', x: 5, y: 6, w: 100, h: 80, text: 'rest' } });
    expect(post.status).toBe(200);
    expect(Object.keys(post.data)).toEqual(['id']);
    const get = await json('GET', `${base}/api/boards/${session.board_id}/objects`, { token: session.viewer_token });
    expect(get.data.objects.find((o) => o.id === post.data.id)).toMatchObject({ type: 'sticky', text: 'rest' });
    expect((await json('POST', `${base}/api/boards/${session.board_id}/objects`, { token: session.viewer_token, body: { type: 'sticky', x: 1, y: 1 } })).status).toBe(403);
  });

  it('WebSocket through /ws: REST creates reach the browser client and browser edits reach REST', async () => {
    const editor = await TestClient.join(wsUrl, session.editor_token, session.board_id);
    const viewer = await TestClient.join(wsUrl, session.viewer_token, session.board_id);
    const commenter = await TestClient.join(wsUrl, session.commenter_token, session.board_id);
    try {
      const post = await json('POST', `${base}/api/boards/${session.board_id}/objects`, { token: session.owner_token, body: { type: 'rect', x: 1, y: 2, w: 50, h: 50, text: 'from rest' } });
      await waitUntil(() => getObjects(editor.doc).has(post.data.id) && getObjects(viewer.doc).has(post.data.id), { label: 'REST create reached the sockets' });
      const id = createObject(editor.doc, { type: 'sticky', x: 9, y: 9, text: 'from socket' });
      await waitUntil(async () => (await json('GET', `${base}/api/boards/${session.board_id}/objects`, { token: session.owner_token })).data.objects.some((o) => o.id === id), { timeout: 8000, label: 'socket edit visible over REST' });
      createObject(viewer.doc, { type: 'sticky', x: 1, y: 1, text: 'viewer must not write' });
      createObject(commenter.doc, { type: 'sticky', x: 1, y: 1, text: 'commenter must not write' });
      await new Promise((r) => setTimeout(r, 500));
      const all = (await json('GET', `${base}/api/boards/${session.board_id}/objects`, { token: session.owner_token })).data.objects.map((o) => o.text);
      expect(all).not.toContain('viewer must not write');
      expect(all).not.toContain('commenter must not write');
      expect(listObjects(editor.doc).length).toBeGreaterThanOrEqual(2);
    } finally {
      await Promise.all([editor.close(), viewer.close(), commenter.close()]);
    }
  });

  it('refuses a foreign Origin and bad credentials on /ws', async () => {
    const res = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { origin: 'https://evil.example' } });
      ws.on('unexpected-response', (_r, response) => resolve(response.statusCode));
      ws.on('open', () => resolve('open'));
      ws.on('error', () => resolve('error'));
    });
    expect(res).toBe(403);
    const c = await TestClient.open(wsUrl, { origin: `http://127.0.0.1:${PUBLIC}` });
    await expect(c.authenticate('garbage', session.board_id)).rejects.toMatchObject({ close: expect.any(Object) });
  });

  it('loads a 2,000-object board through the proxy', async () => {
    const owner = await TestClient.join(wsUrl, session.owner_token, session.board_id);
    for (let i = 0; i < 2000; i += 100) {
      await owner.editAndAck(() => { for (let j = 0; j < 100; j++) createObject(owner.doc, { type: 'sticky', x: (i + j) * 7, y: j * 3, w: 120, h: 80, text: `n${i + j}` }); }, { timeout: 20_000 });
    }
    const started = Date.now();
    const fresh = await TestClient.join(wsUrl, session.viewer_token, session.board_id);
    const ms = Date.now() - started;
    expect(listObjects(fresh.doc).length).toBeGreaterThanOrEqual(2000);
    console.log(`[production-stack] 2,000-object board synced through /ws in ${ms} ms (local, not a hosted prediction)`);
    await Promise.all([owner.close(), fresh.close()]);
  }, 120_000);

  it('stops the whole group with a non-zero code when one service dies', async () => {
    process.kill(pids.worker, 'SIGKILL');
    await waitUntil(() => exited !== null, { timeout: 40_000, label: 'launcher exits after a child died' });
    expect(exited).not.toBe(0);
    expect(log).toMatch(/worker exited/);
    await waitUntil(async () => !(await listening(PUBLIC, '127.0.0.1')) && !(await listening(RT, '127.0.0.1')), { timeout: 40_000, label: 'other services stopped, no orphans' });
  }, 90_000);
});
