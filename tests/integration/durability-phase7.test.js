import { spawn, spawnSync } from 'node:child_process';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObject, getObjects, snapshotJson } from '@mirro/shared/doc';
import { loadBoardState } from '../../realtime/src/persistence/loader.js';
import { TEST_SECRET, cleanupEvalSessions, cleanupTestData, dbAvailable, startApi, testDbConfig } from '../helpers/api.js';
import { INTERNAL_SECRET, TestClient, internalCall, createBoard, createFixture, listSeqs, sleep, snapshotMetas, startRealtime, waitUntil } from '../helpers/realtime.js';
import { lockAiTests, AI_LOCK_WAIT_MS, makeEngine, queueJob, readObjects, sticky, undoJob, waitDone } from '../helpers/ai.js';

const available = await dbAvailable();
if (!available) console.warn('[durability-phase7.test] skipped: MySQL is not configured or not reachable.');

/** Phase 7: durability with compaction, abrupt and graceful shutdown, AI and REST data across trimming. Isolated test processes only. */
describe.skipIf(!available)('durability with compaction (Phase 7)', () => {
  let fx;
  let base;
  let rt;
  const clients = [];
  const evalBoards = [];
  const compacting = { REALTIME_COMPACTION_ENABLED: 'true', REALTIME_FLUSH_MS: '5', REALTIME_AUTO_VERSION_INTERVAL_MS: '0' };
  const start = async (options = {}) => {
    rt = await startRealtime({ ...options, env: { ...compacting, ...(options.env ?? {}) } });
    return rt;
  };
  const join = async (role, boardId) => {
    const c = await TestClient.join(rt.url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };
  const owner = () => fx.users.owner.id;
  const commit = (c, text) => c.editAndAck(() => createObject(c.doc, { type: 'sticky', text }));

  let unlock;
  beforeAll(async () => {
    base = await startRealtime();
    unlock = await lockAiTests(base.pool);
    fx = await createFixture(base.pool);
  }, AI_LOCK_WAIT_MS);
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    if (rt) {
      await rt.stop().catch(() => {});
      await rt.end().catch(() => {});
      rt = null;
    }
  });
  afterAll(async () => {
    await cleanupEvalSessions(base.pool, evalBoards);
    await base.stop();
    await cleanupTestData(base.pool);
    await unlock?.();
    await base.end();
  });

  it('49-50. an AI operation survives compaction and log trimming: undo still works, and a retried apply is a harmless no-op', async () => {
    await start();
    const b = await createBoard(rt.pool, fx);
    await sticky(rt, b, owner(), 'We decided to ship', 0, 0);
    const worker = makeEngine(rt);
    worker.engine.start();
    const id = await queueJob(rt.pool, { boardId: b, userId: owner(), type: 'diagram', params: { prompt: 'url shortener' } });
    const job = await waitDone(rt, id);
    await worker.engine.stop();
    expect(job.status).toBe('succeeded');
    const [[op]] = await rt.pool.query('SELECT update_seq FROM ai_operations WHERE job_id = ?', [id]);
    const aiSeq = Number(op.update_seq);
    // enough later edits and compactions that the log row of the AI update is trimmed away
    // A real connection keeps the room loaded. Without one the room is unloaded REALTIME_ROOM_IDLE_MS (300 ms in the test harness) after its
    // last slot, which a database with a 170 ms commit makes likely between two steps: `room` would then be a stopped room and its compactions
    // would run against a stale sequence number instead of the live log.
    await join('viewer', b);
    const room = await rt.registry.acquire(b);
    const outcomes = [];
    for (let round = 0; round < 3; round++) {
      await sticky(rt, b, owner(), `later ${round}`, 300 + round * 10, 300);
      outcomes.push(await room.persistence.compact());
    }
    const seqs = await listSeqs(rt.pool, b);
    // the failure message shows what every compaction did (and the snapshots), so a skipped or stale compaction is visible at once
    expect(seqs, JSON.stringify({ outcomes, snapshots: (await snapshotMetas(rt.pool, b)).map((s) => s.up_to_seq ?? s.upToSeq) })).not.toContain(aiSeq); // the AI update row is gone: only snapshots and later rows remain
    const before = (await readObjects(rt, b, owner())).length;

    // a retried delivery of the same apply request (the worker lost the answer)
    const retry = await fetch(`${rt.httpUrl}/internal/boards/${b}/ai/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-secret': INTERNAL_SECRET, 'x-actor-user-id': owner() },
      body: JSON.stringify({ jobId: id, workerId: 'w', type: 'diagram', ops: [{ op: 'create', key: 'x', type: 'rect', x: 0, y: 0, w: 10, h: 10, text: 'dup' }] }),
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ applied: true, duplicate: true });
    expect((await readObjects(rt, b, owner())).length).toBe(before);

    // restart (the room is rebuilt from the newest snapshot) and undo
    const port = rt.port;
    await rt.stop();
    await rt.end();
    await start({ port });
    expect((await readObjects(rt, b, owner())).length).toBe(before);
    const undone = await undoJob(rt, b, owner(), id);
    expect(undone.body).toMatchObject({ state: 'undone', changed: true });
    expect((await readObjects(rt, b, owner())).length).toBe(before - 8);
  }, 60_000);

  it('52. abrupt termination while compactions are running never loses an acknowledged edit (repeated with different timings)', async () => {
    for (let round = 0; round < 5; round++) {
      await start({ env: { REALTIME_COMPACT_ROWS: '2' } });
      const b = await createBoard(rt.pool, fx);
      const c = await join('editor', b);
      for (let i = 0; i < 6; i++) await commit(c, `r${round}-${i}`);
      const room = rt.registry.get(b);
      const compaction = room.persistence.compactSafely();
      await sleep(round * 3); // kill at different moments of the compaction
      const acknowledged = snapshotJson(c.doc);
      rt.registry.abandonAll();
      await compaction.catch(() => {});
      await rt.stop().catch(() => {});
      await rt.end().catch(() => {});
      clients.splice(0).forEach((x) => x.terminate?.());
      await start();
      const state = await loadBoardState(rt.pool, b);
      const doc = state.doc;
      expect(getObjects(doc).size, `round ${round}`).toBe(6);
      const reader = await join('viewer', b);
      expect(snapshotJson(reader.doc), `round ${round}`).toBe(acknowledged);
      await reader.close();
      await rt.stop();
      await rt.end();
      rt = null;
    }
  }, 120_000);


  it('51. a REAL operating-system kill of an isolated realtime process loses no acknowledged edit (compaction running)', async () => {
    // A separate Node process on its own port against mirro_test_db. Only THIS pid is killed, with taskkill /F (the nearest thing to
    // kill -9 on Windows). Windows cannot deliver a graceful SIGTERM to a Node process, so graceful shutdown is verified through
    // the server's own stop() in test 53, not through an operating-system signal.
    const db = testDbConfig();
    const port = 5290 + Math.floor(Math.random() * 50);
    const env = { ...process.env, NODE_ENV: 'test', JWT_SECRET: TEST_SECRET, INTERNAL_SECRET: TEST_SECRET, DB_NAME: db.database, REALTIME_PORT: String(port), REALTIME_COMPACT_ROWS: '3', REALTIME_FLUSH_MS: '10', CORS_ORIGIN: 'http://localhost:5173' };
    const launch = () => spawn(process.execPath, ['realtime/src/index.js'], { cwd: process.cwd(), env, stdio: 'ignore', windowsHide: true });
    const waitUp = (ms = 20_000) => waitUntil(async () => (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)), { timeout: ms, interval: 100, label: 'the isolated realtime process' });
    const kill = (child) => {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(child.pid, 'SIGKILL');
    };
    const b = await createBoard(base.pool, fx);
    let child = launch();
    try {
      await waitUp();
      const url = `ws://127.0.0.1:${port}/ws`;
      const c = await TestClient.join(url, fx.users.editor.token, b);
      for (let i = 0; i < 9; i++) await c.editAndAck(() => createObject(c.doc, { type: 'sticky', text: `acked ${i}` }));
      const acknowledged = snapshotJson(c.doc);
      await c.close();
      kill(child);
      await waitUntil(() => child.exitCode !== null || child.killed || spawnSync('tasklist', ['/FI', `PID eq ${child.pid}`]).stdout?.toString().includes(String(child.pid)) === false, { timeout: 10_000, label: 'process gone' });
      child = launch();
      await waitUp();
      const reader = await TestClient.join(url, fx.users.viewer.token, b);
      clients.push(reader);
      expect(snapshotJson(reader.doc)).toBe(acknowledged);
      expect(getObjects(reader.doc).size).toBe(9);
      expect((await snapshotMetas(base.pool, b)).length).toBeGreaterThan(0); // compaction really ran in that process
    } finally {
      kill(child);
    }
  }, 90_000);

  it('53. a graceful shutdown flushes every active room, including ones whose database writes are slow', async () => {
    await start({ flaky: true });
    const boards = [await createBoard(rt.pool, fx), await createBoard(rt.pool, fx), await createBoard(rt.pool, fx)];
    const expected = [];
    const cs = [];
    for (const b of boards) cs.push(await join('editor', b));
    rt.db.delayMs = 250; // commits are slow: edits are still in flight when the shutdown begins
    for (const [i, c] of cs.entries()) {
      createObject(c.doc, { type: 'sticky', text: `room ${i} edit a` });
      createObject(c.doc, { type: 'rect', text: `room ${i} edit b` });
      expected.push(snapshotJson(c.doc));
    }
    await sleep(60);
    await rt.stop(); // graceful: flush, compact, close
    await rt.end();
    await start();
    for (const [i, b] of boards.entries()) {
      const reader = await join('viewer', b);
      expect(snapshotJson(reader.doc)).toBe(expected[i]);
      expect(getObjects(reader.doc).size).toBe(2);
    }
  }, 60_000);

  it('54-55. evaluation REST writes survive compaction and a restart, and the contract shape is unchanged', async () => {
    await start({ env: { EVAL_ENABLED: 'true', REALTIME_COMPACT_ROWS: '3' } });
    const api = await startApi({ env: { EVAL_ENABLED: 'true', REALTIME_INTERNAL_URL: rt.httpUrl } });
    try {
      const session = await (await fetch(`${api.base}/api/eval/session`, { method: 'POST' })).json();
      evalBoards.push(session.board_id);
      expect(Object.keys(session).sort()).toEqual(['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token']);
      const call = async (method, path, body, token = session.owner_token) => {
        const r = await fetch(`${api.base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json() };
      };
      const ids = [];
      for (let i = 0; i < 12; i++) {
        const r = await call('POST', `/api/boards/${session.board_id}/objects`, { type: 'sticky', x: i * 10, y: 0, w: 100, h: 100, text: `rest ${i}` });
        expect(r.status).toBe(200);
        expect(Object.keys(r.body)).toEqual(['id']);
        ids.push(r.body.id);
      }
      const patched = await call('PATCH', `/api/boards/${session.board_id}/objects/${ids[0]}`, { text: 'patched', x: 999 });
      expect(patched.status).toBe(200);
      await waitUntil(async () => (await snapshotMetas(rt.pool, session.board_id)).length >= 1, { label: 'an automatic compaction happened' });
      const port = rt.port;
      await rt.stop();
      await rt.end();
      await start({ port, env: { EVAL_ENABLED: 'true' } });
      const got = await call('GET', `/api/boards/${session.board_id}/objects`, undefined, session.viewer_token);
      expect(got.status).toBe(200);
      expect(Object.keys(got.body)).toEqual(['objects']);
      expect(got.body.objects).toHaveLength(12);
      expect(got.body.objects.find((o) => o.id === ids[0])).toMatchObject({ text: 'patched', x: 999 });
      for (const o of got.body.objects) for (const k of ['id', 'type', 'x', 'y', 'w', 'h', 'text']) expect(o).toHaveProperty(k);
    } finally {
      await api.close();
    }
  }, 60_000);

  it('57. a 2,000-object board compacts, restarts and loads exactly (and reports how long the load took)', async () => {
    await start();
    const b = await createBoard(rt.pool, fx);
    const c = await join('editor', b);
    for (let s = 0; s < 2000; s += 250) {
      c.doc.transact(() => {
        for (let i = s; i < s + 250; i++) createObject(c.doc, { type: ['sticky', 'rect', 'ellipse', 'text'][i % 4], x: (i % 50) * 220, y: Math.floor(i / 50) * 220, w: 180, h: 100, text: `Item ${i}` });
      });
    }
    await waitUntil(() => c.pendingIds.size === 0, { timeout: 30_000, label: 'seed acknowledged' });
    const room = rt.registry.get(b);
    const [[rowsBefore]] = await rt.pool.query('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(update_data)), 0) AS bytes FROM board_updates WHERE board_id = ?', [b]);
    const t0 = Date.now();
    const result = await room.persistence.compact();
    const compactMs = Date.now() - t0;
    expect(result).toMatchObject({ skipped: false, objectCount: 2000 });
    await c.close();
    await rt.stop();
    await rt.end();
    await start();
    const t1 = Date.now();
    const state = await loadBoardState(rt.pool, b);
    const loadMs = Date.now() - t1;
    expect(getObjects(state.doc).size).toBe(2000);
    const [[snap]] = await rt.pool.query('SELECT LENGTH(state) AS bytes FROM board_snapshots WHERE board_id = ? ORDER BY up_to_seq DESC LIMIT 1', [b]);
    process.stderr.write(`PHASE7-MEASURE compaction of 2000 objects: ${compactMs} ms, rows before ${rowsBefore.n} (${rowsBefore.bytes} bytes), snapshot ${snap.bytes} bytes, server-side load from snapshot ${loadMs} ms\n`);
    expect(loadMs).toBeLessThan(3000);
    const reader = await join('editor', b);
    await waitUntil(() => getObjects(reader.doc).size === 2000, { timeout: 15_000, label: 'a client loads the compacted board' });
    expect(Y.encodeStateVector(reader.doc).byteLength).toBeGreaterThan(0);

    // save a version, change a quarter of the board, restore: how long does a restore of 2,000 objects take?
    const saved = await internalCall(rt, 'POST', `/internal/boards/${b}/versions`, { actor: owner(), body: { name: 'bench' } });
    expect(saved.status).toBe(201);
    reader.doc.transact(() => {
      let n = 0;
      for (const [id, m] of getObjects(reader.doc)) {
        if (n++ % 4 === 0) getObjects(reader.doc).delete(id);
        else if (n % 7 === 0) m.set('x', 99999);
      }
    });
    await waitUntil(() => reader.pendingIds.size === 0, { timeout: 15_000, label: 'the changes are on the server' });
    const restored = await internalCall(rt, 'POST', `/internal/boards/${b}/versions/${saved.body.id}/restore`, { actor: owner() });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.objectCount).toBe(2000);
    process.stderr.write(`PHASE7-MEASURE restore of a 2000-object board (a quarter deleted, others moved): ${restored.body.ms} ms server-side, changes ${JSON.stringify(restored.body.changes)}\n`);
  }, 90_000);
});
