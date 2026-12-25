import fs from 'node:fs';
import * as Y from 'yjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createObject, getObjects, listObjects, snapshotJson, validateObjectMap, touchedObjectIds } from '@mirro/shared/doc';
import { loadBoardState } from '../../realtime/src/persistence/loader.js';
import { REMOTE_TEST, cleanupEvalSessions, cleanupTestData, dbAvailable, remoteTimeout, startApi } from '../helpers/api.js';
import { TestClient, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[eval-concurrency.test] skipped: MySQL is not configured or not reachable.');

const metrics = {};
const stats = (latencies) => {
  const s = [...latencies].sort((a, b) => a - b);
  const at = (q) => +(s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(1);
  return { count: s.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: +(s[s.length - 1] ?? 0).toFixed(1), avgMs: +(s.reduce((a, b) => a + b, 0) / Math.max(s.length, 1)).toFixed(1) };
};

/** Simulates the company's automated run: real concurrent HTTP against the real Express app, realtime service and MySQL. */
describe.skipIf(!available)('evaluation API under concurrency', () => {
  let rt;
  let api;
  let loads = 0;
  const boardIds = [];

  const call = async (token, method, path, body) => {
    const t0 = performance.now();
    const res = await fetch(`${api.base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json, ms: performance.now() - t0 };
  };
  const session = async () => {
    const res = await fetch(`${api.base}/api/eval/session`, { method: 'POST' });
    const body = await res.json();
    boardIds.push(body.board_id);
    return { ...body, path: `/api/boards/${body.board_id}/objects` };
  };
  const replay = async (boardId) => {
    const [rows] = await rt.pool.query('SELECT update_data FROM board_updates WHERE board_id = ? ORDER BY seq', [boardId]);
    const doc = new Y.Doc();
    for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.update_data));
    return doc;
  };

  beforeAll(async () => {
    rt = await startRealtime({
      env: { EVAL_ENABLED: 'true' },
      loadFn: async (...args) => {
        loads++;
        return loadBoardState(...args);
      },
    });
    api = await startApi({ env: { EVAL_ENABLED: 'true', REALTIME_INTERNAL_URL: rt.httpUrl }, rateLimit: true }); // the REAL rate limiters stay on
  });
  afterAll(async () => {
    fs.mkdirSync('docs', { recursive: true });
    // The hosted-database run (Phase 9D) records its latency distributions in its own file and never overwrites the local measurements;
    // a run through the local latency proxy (MIRRO_TEST_SLOW_DB=1) is a simulation and is not recorded at all.
    const hosted = Boolean(process.env.MIRRO_REMOTE_TEST_DB);
    const simulated = !hosted && REMOTE_TEST;
    const target = hosted ? 'docs/eval-concurrency-hosted-db.json' : 'docs/eval-concurrency.json';
    const note = hosted ? 'Real Express and realtime on one machine, hosted MySQL-compatible test database over TLS (about 50 ms round trip), rate limiters enabled.' : 'Local run: real Express, realtime and MySQL on one machine, rate limiters enabled.';
    if (!simulated) fs.writeFileSync(target, JSON.stringify({ measuredAt: new Date().toISOString(), note, ...metrics }, null, 2));
    await api.close();
    await rt.stop().catch(() => {});
    await cleanupEvalSessions(rt.pool, boardIds);
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  it('120 concurrent creations alternating owner and editor: every one succeeds with a unique id and none is lost', async () => {
    const s = await session();
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: 120 }, (_, i) => call(i % 2 ? s.editor_token : s.owner_token, 'POST', s.path, { type: ['sticky', 'rect', 'ellipse', 'text', 'frame', 'connector'][i % 6], x: i * 10, y: i, w: 100, h: 60, text: `object ${i}` })),
    );
    const elapsed = performance.now() - started;
    const ok = results.filter((r) => r.status === 200);
    const failed = results.filter((r) => r.status !== 200);
    const rateLimited = results.filter((r) => r.status === 429);
    expect(failed.map((f) => f.status)).toEqual([]);
    expect(rateLimited).toHaveLength(0);
    const ids = ok.map((r) => r.body.id);
    expect(new Set(ids).size).toBe(120);

    const list = (await call(s.viewer_token, 'GET', s.path)).body.objects;
    expect(list).toHaveLength(120);
    expect(new Set(list.map((o) => o.id))).toEqual(new Set(ids));
    expect(new Set(list.map((o) => o.text)).size).toBe(120); // each creation kept its own content
    // durable: MySQL replay equals what the API reports
    const doc = await replay(s.board_id);
    expect(snapshotJson(doc)).toBe(JSON.stringify(listObjects(doc)));
    expect(listObjects(doc)).toHaveLength(120);
    metrics.concurrentCreate = { requests: 120, successful: ok.length, failed: failed.length, rateLimited: rateLimited.length, objectsAfter: list.length, uniqueIds: new Set(ids).size, totalMs: +elapsed.toFixed(0), latency: stats(results.map((r) => r.ms)), finalConsistency: 'API list == MySQL replay' };
  });

  it('concurrent PATCHes of different fields of the same object all survive', async () => {
    const s = await session();
    const created = await Promise.all(Array.from({ length: 15 }, (_, i) => call(s.owner_token, 'POST', s.path, { type: 'sticky', x: 0, y: 0, w: 180, h: 180, text: `start ${i}` })));
    const ids = created.map((c) => c.body.id);
    const patches = ids.flatMap((id, i) => [
      call(s.owner_token, 'PATCH', `${s.path}/${id}`, { x: 100 + i }),
      call(s.editor_token, 'PATCH', `${s.path}/${id}`, { y: 200 + i }),
      call(i % 2 ? s.owner_token : s.editor_token, 'PATCH', `${s.path}/${id}`, { text: `text ${i}` }),
      call(s.editor_token, 'PATCH', `${s.path}/${id}`, { w: 250 + i, h: 190 + i }),
    ]);
    const results = await Promise.all(patches);
    expect(results.filter((r) => r.status !== 200)).toEqual([]);
    const list = (await call(s.commenter_token, 'GET', s.path)).body.objects;
    for (const [i, id] of ids.entries()) {
      expect(list.find((o) => o.id === id)).toMatchObject({ x: 100 + i, y: 200 + i, text: `text ${i}`, w: 250 + i, h: 190 + i, type: 'sticky' });
    }
    metrics.concurrentIndependentPatch = { requests: results.length, successful: results.length, failed: 0, objects: ids.length, latency: stats(results.map((r) => r.ms)), independentFieldsLost: 0 };
  });

  it('conflicting PATCHes of the SAME field converge: one of the written values wins, and every reader agrees', async () => {
    const s = await session();
    const { id } = (await call(s.owner_token, 'POST', s.path, { type: 'rect', x: 0, y: 0, w: 100, h: 100, text: 'conflict' })).body;
    const ws = await TestClient.join(rt.url, s.viewer_token, s.board_id);
    const values = Array.from({ length: 30 }, (_, i) => 1000 + i);
    const results = await Promise.all(values.map((x, i) => call(i % 2 ? s.editor_token : s.owner_token, 'PATCH', `${s.path}/${id}`, { x, text: `conflict ${i}` })));
    expect(results.filter((r) => r.status !== 200)).toEqual([]);
    const reads = await Promise.all([call(s.owner_token, 'GET', s.path), call(s.viewer_token, 'GET', s.path), call(s.editor_token, 'GET', s.path)]);
    const finals = reads.map((r) => r.body.objects[0]);
    expect(values).toContain(finals[0].x); // exactly one of the written values, not a blend
    expect(finals[1].x).toBe(finals[0].x);
    expect(finals[2].x).toBe(finals[0].x);
    expect(finals[1].text).toBe(finals[0].text);
    await waitUntil(() => ws.doc.getMap('objects').get(id)?.get('x') === finals[0].x, { label: 'socket client converged' });
    expect(snapshotJson(ws.doc)).toBe(JSON.stringify(listObjects(await replay(s.board_id)))); // same as the durable state
    expect(JSON.stringify(finals[0])).toBe(JSON.stringify(listObjects(ws.doc)[0]));
    await ws.close();
    metrics.conflictingSameFieldPatch = { requests: results.length, successful: results.length, winnerIsOneOfWrittenValues: true, allReadersAgree: true, latency: stats(results.map((r) => r.ms)) };
  });

  it('a cold board hit by concurrent GET, POST and WebSocket connections creates exactly one authoritative document', async () => {
    const s = await session();
    expect(rt.registry.rooms.has(s.board_id)).toBe(false);
    const before = loads;
    const sockets = [];
    const jobs = [
      ...Array.from({ length: 8 }, () => call(s.viewer_token, 'GET', s.path)),
      ...Array.from({ length: 8 }, (_, i) => call(i % 2 ? s.editor_token : s.owner_token, 'POST', s.path, { type: 'sticky', text: `cold ${i}` })),
      ...[s.owner_token, s.editor_token, s.commenter_token, s.viewer_token, s.viewer_token].map(async (token) => {
        const c = await TestClient.join(rt.url, token, s.board_id);
        sockets.push(c);
      }),
    ];
    const results = await Promise.all(jobs);
    expect(results.slice(0, 16).filter((r) => r.status !== 200)).toEqual([]);
    expect(loads - before).toBe(1); // the board was loaded from MySQL once
    expect([...rt.registry.rooms.keys()].filter((k) => k === s.board_id)).toHaveLength(1);
    await waitUntil(() => sockets.every((c) => getObjects(c.doc).size === 8), { label: 'every socket sees all eight REST objects' });
    const list = (await call(s.owner_token, 'GET', s.path)).body.objects;
    expect(list).toHaveLength(8);
    for (const c of sockets) expect(JSON.stringify(listObjects(c.doc))).toBe(JSON.stringify(list));
    await Promise.all(sockets.map((c) => c.close()));
    metrics.coldBoard = { simultaneousHttp: 16, simultaneousWebSockets: 5, mysqlLoadsOfTheBoard: loads - before, roomsForBoard: 1, objectsAfter: list.length };
  });

  it('browsers (WebSockets) and REST writing at the same time converge to the same board in memory, over HTTP and in MySQL', async () => {
    const s = await session();
    const clients = await Promise.all([TestClient.join(rt.url, s.owner_token, s.board_id), TestClient.join(rt.url, s.editor_token, s.board_id), TestClient.join(rt.url, s.viewer_token, s.board_id)]);
    const [a, b, viewer] = clients;
    const restDone = Promise.all(Array.from({ length: 40 }, (_, i) => call(i % 2 ? s.editor_token : s.owner_token, 'POST', s.path, { type: 'rect', x: i, y: 0, text: `rest ${i}` })));
    const wsDone = (async () => {
      for (let i = 0; i < 20; i++) {
        createObject(a.doc, { type: 'sticky', x: i, y: 100, text: `ws-a ${i}` });
        createObject(b.doc, { type: 'ellipse', x: i, y: 200, text: `ws-b ${i}` });
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    const [rest] = await Promise.all([restDone, wsDone]);
    expect(rest.filter((r) => r.status !== 200)).toEqual([]);
    await waitUntil(() => a.pendingIds.size === 0 && b.pendingIds.size === 0, { timeout: 10_000, label: 'socket edits acknowledged' });
    const expected = 80;
    await waitUntil(() => clients.every((c) => getObjects(c.doc).size === expected), { timeout: 10_000, label: 'all clients hold 80 objects' });
    const list = (await call(s.viewer_token, 'GET', s.path)).body.objects;
    expect(list).toHaveLength(expected);
    expect(JSON.stringify(listObjects(viewer.doc))).toBe(JSON.stringify(list));
    expect(JSON.stringify(listObjects(a.doc))).toBe(JSON.stringify(list));
    expect(JSON.stringify(listObjects(await replay(s.board_id)))).toBe(JSON.stringify(list));
    await Promise.all(clients.map((c) => c.close()));
    metrics.restAndWebSocketMixed = { restRequests: 40, webSocketObjects: 40, objectsAfter: list.length, consistent: 'REST GET == every WebSocket client == MySQL replay' };
  });

  it('sequential request latency (one client, no concurrency)', async () => {
    const s = await session();
    const post = [];
    const get = [];
    const patch = [];
    const { id } = (await call(s.owner_token, 'POST', s.path, { type: 'sticky' })).body;
    for (let i = 0; i < 25; i++) {
      post.push((await call(s.owner_token, 'POST', s.path, { type: 'sticky', text: `n${i}` })).ms);
      patch.push((await call(s.owner_token, 'PATCH', `${s.path}/${id}`, { x: i })).ms);
      get.push((await call(s.owner_token, 'GET', s.path)).ms);
    }
    metrics.sequentialLatency = { post: stats(post), patch: stats(patch), get: stats(get), note: 'POST and PATCH include the MySQL commit' };
    expect(Math.max(...post)).toBeLessThan(5000);
  }, remoteTimeout(20_000));

  it('measures the cost of validating on the isolated copy (the Phase 2B guard) against applying directly, on a 2,000-object board', () => {
    const live = new Y.Doc();
    getObjects(live);
    for (let i = 0; i < 2000; i++) createObject(live, { type: i % 2 ? 'rect' : 'sticky', x: i, y: i, text: `o${i}` });
    const scratch = new Y.Doc();
    getObjects(scratch);
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(live));
    const client = new Y.Doc();
    Y.applyUpdate(client, Y.encodeStateAsUpdate(live));
    const target = [...getObjects(client).keys()][1000];
    const updates = [];
    client.on('update', (u) => updates.push(u));
    for (let i = 0; i < 300; i++) client.getMap('objects').get(target).set('x', i + 0.5);

    const direct = new Y.Doc();
    getObjects(direct);
    Y.applyUpdate(direct, Y.encodeStateAsUpdate(live));
    let t0 = performance.now();
    for (const u of updates) Y.applyUpdate(direct, u);
    const directMs = performance.now() - t0;

    t0 = performance.now();
    for (const u of updates) {
      const touched = new Set();
      const collect = (tr) => touchedObjectIds(tr, scratch).forEach((id) => touched.add(id));
      scratch.on('afterTransaction', collect);
      Y.applyUpdate(scratch, u);
      scratch.off('afterTransaction', collect);
      for (const id of touched) expect(validateObjectMap(getObjects(scratch).get(id)).ok).toBe(true);
      Y.applyUpdate(live, u);
    }
    const guardedMs = performance.now() - t0;
    metrics.validationOverhead = { boardObjects: 2000, updates: updates.length, directApplyMsPerUpdate: +(directMs / updates.length).toFixed(3), validatedApplyMsPerUpdate: +(guardedMs / updates.length).toFixed(3), note: 'validation copy + validation + live apply, versus live apply only' };
    expect(guardedMs / updates.length).toBeLessThan(5); // well under the MySQL commit time of a request
  });
});
