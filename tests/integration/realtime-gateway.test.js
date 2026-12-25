import crypto from 'node:crypto';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObject, getObjects, listObjects, patchObject, snapshotJson, updateText } from '@mirro/shared/doc';
import { loadBoardState } from '../../realtime/src/persistence/loader.js';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { TestClient, countRows, createBoard, createFixture, internalCall, sleep, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[realtime-gateway.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('internal board gateway', () => {
  let rt;
  let fx;
  const clients = [];
  const servers = [];
  const as = (role) => fx.users[role].id;
  const join = async (role, boardId, server = rt) => {
    const c = await TestClient.join(server.url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };
  const docFromRows = async (boardId) => {
    const [rows] = await rt.pool.query('SELECT update_data FROM board_updates WHERE board_id = ? ORDER BY seq', [boardId]);
    const doc = new Y.Doc();
    for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.update_data));
    return doc;
  };
  const objectsUrl = (board) => `/internal/boards/${board}/objects`;

  beforeAll(async () => {
    rt = await startRealtime();
    fx = await createFixture(rt.pool);
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    for (const s of servers.splice(0)) {
      await s.stop().catch(() => {});
      await s.end().catch(() => {});
    }
  });
  afterAll(async () => {
    await rt.stop();
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  describe('security', () => {
    it('requires the internal secret: missing, wrong and empty secrets get 401 and no data', async () => {
      const board = await createBoard(rt.pool, fx);
      for (const secret of [null, '', 'wrong-secret', `${'x'.repeat(48)}`]) {
        const res = await internalCall(rt, 'GET', objectsUrl(board), { actor: as('owner'), secret });
        expect(res.status, String(secret)).toBe(401);
        expect(res.body.error.code).toBe('unauthorized');
        expect(res.text).not.toMatch(/objects/);
      }
      const post = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), secret: 'nope', body: { type: 'sticky' } });
      expect(post.status).toBe(401);
      expect(await countRows(rt.pool, board)).toBe(0);
      expect((await internalCall(rt, 'GET', objectsUrl(board), { actor: as('owner') })).status).toBe(200);
    });

    it('refuses anything that looks like a browser (an Origin header), even with the right secret', async () => {
      const board = await createBoard(rt.pool, fx);
      const res = await internalCall(rt, 'GET', objectsUrl(board), { actor: as('owner'), headers: { origin: 'http://localhost:5173' } });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    });

    it('is disabled (503) when the server has no INTERNAL_SECRET', async () => {
      const bare = await startRealtime({ env: { INTERNAL_SECRET: '' } });
      servers.push(bare);
      const res = await internalCall(bare, 'GET', objectsUrl(fx.boardId), { actor: as('owner') });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('internal_unavailable');
    });

    it('answers 404 for unknown routes, 405 for the wrong method, 400 for bad JSON and 413 for a huge body', async () => {
      const board = await createBoard(rt.pool, fx);
      expect((await internalCall(rt, 'GET', '/internal/nothing', { actor: as('owner') })).status).toBe(404);
      expect((await internalCall(rt, 'PUT', objectsUrl(board), { actor: as('owner') })).status).toBe(405);
      expect((await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), raw: '{ not json' })).status).toBe(400);
      const huge = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), raw: JSON.stringify({ type: 'sticky', text: 'x'.repeat(2 * 1024 * 1024) }) });
      expect(huge.status).toBe(413);
      expect(await countRows(rt.pool, board)).toBe(0);
    });

    it('requires a valid acting user', async () => {
      const board = await createBoard(rt.pool, fx);
      for (const actor of [undefined, 'not-a-uuid', '']) {
        const res = await internalCall(rt, 'GET', objectsUrl(board), { actor });
        expect(res.status, String(actor)).toBe(401);
        expect(res.body.error.code).toBe('actor_required');
      }
      const ghost = await internalCall(rt, 'GET', objectsUrl(board), { actor: crypto.randomUUID() });
      expect(ghost.status).toBe(403); // a user that does not exist has no role
    });
  });

  describe('the acting user is re-authorised from MySQL on every request', () => {
    it('lets every role read, but only owners and editors write; denied writes change nothing', async () => {
      const board = await createBoard(rt.pool, fx);
      const seed = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', text: 'seed' } });
      expect(seed.status).toBe(201);
      const rowsBefore = await countRows(rt.pool, board);
      for (const role of ['owner', 'editor', 'commenter', 'viewer']) {
        const res = await internalCall(rt, 'GET', objectsUrl(board), { actor: as(role) });
        expect(res.status, role).toBe(200);
        expect(res.body.objects).toHaveLength(1);
      }
      for (const role of ['commenter', 'viewer', 'outsider']) {
        const id = seed.body.id;
        const post = await internalCall(rt, 'POST', objectsUrl(board), { actor: as(role), body: { type: 'rect' } });
        const patch = await internalCall(rt, 'PATCH', `${objectsUrl(board)}/${id}`, { actor: as(role), body: { x: 999 } });
        const del = await internalCall(rt, 'DELETE', `${objectsUrl(board)}/${id}`, { actor: as(role) });
        const read = await internalCall(rt, 'GET', objectsUrl(board), { actor: as(role) });
        expect([post.status, patch.status, del.status], role).toEqual([403, 403, 403]);
        expect(read.status).toBe(role === 'outsider' ? 403 : 200);
      }
      expect(await countRows(rt.pool, board)).toBe(rowsBefore);
      const after = await internalCall(rt, 'GET', objectsUrl(board), { actor: as('owner') });
      expect(after.body.objects[0]).toMatchObject({ text: 'seed', x: 0 });
      for (const role of ['owner', 'editor']) {
        expect((await internalCall(rt, 'POST', objectsUrl(board), { actor: as(role), body: { type: 'rect' } })).status, role).toBe(201);
      }
    });

    it('ignores any role the caller claims', async () => {
      const board = await createBoard(rt.pool, fx);
      const res = await internalCall(rt, 'POST', objectsUrl(board), {
        actor: as('viewer'),
        headers: { 'x-actor-role': 'owner', 'x-role': 'owner' },
        body: { type: 'sticky', role: 'owner', actorRole: 'owner' },
      });
      expect(res.status).toBe(403);
      expect(await countRows(rt.pool, board)).toBe(0);
    });

    it('sees a role change at once (nothing is cached) and a deleted board is gone', async () => {
      const board = await createBoard(rt.pool, fx);
      const user = await fx.mk('temp');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'editor')", [board, user.id]);
      expect((await internalCall(rt, 'POST', objectsUrl(board), { actor: user.id, body: { type: 'sticky' } })).status).toBe(201);
      await rt.pool.query("UPDATE board_members SET role = 'viewer' WHERE board_id = ? AND user_id = ?", [board, user.id]);
      expect((await internalCall(rt, 'POST', objectsUrl(board), { actor: user.id, body: { type: 'sticky' } })).status).toBe(403);
      await rt.pool.query('DELETE FROM board_members WHERE board_id = ? AND user_id = ?', [board, user.id]);
      expect((await internalCall(rt, 'GET', objectsUrl(board), { actor: user.id })).status).toBe(403);
      await rt.pool.query('UPDATE boards SET deleted_at = ? WHERE id = ?', [new Date(), board]);
      expect((await internalCall(rt, 'GET', objectsUrl(board), { actor: as('owner') })).status).toBe(404);
      expect((await internalCall(rt, 'GET', objectsUrl(crypto.randomUUID()), { actor: as('owner') })).status).toBe(404);
      expect((await internalCall(rt, 'GET', '/internal/boards/not-a-uuid/objects', { actor: as('owner') })).status).toBe(404);
    });
  });

  describe('operations', () => {
    it('creates an object in the exact evaluation shape, durably, and returns 201 with its id', async () => {
      const board = await createBoard(rt.pool, fx);
      const res = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('editor'), body: { type: 'sticky', x: 100, y: 100, w: 200, h: 200, text: 'Hello' } });
      expect(res.status).toBe(201);
      expect(res.body.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.body.object).toMatchObject({ id: res.body.id, type: 'sticky', x: 100, y: 100, w: 200, h: 200, text: 'Hello' });
      expect(res.body.seq).toBeGreaterThanOrEqual(1);
      // durable BEFORE the response: the committed rows already contain it
      expect(listObjects(await docFromRows(board)).map((o) => o.text)).toEqual(['Hello']);
      const list = await internalCall(rt, 'GET', objectsUrl(board), { actor: as('viewer') });
      expect(Object.keys(list.body.objects[0]).slice(0, 7)).toEqual(['id', 'type', 'x', 'y', 'w', 'h', 'z'].slice(0, 6).concat('z'));
      expect(list.body.objects[0].text).toBe('Hello');
    });

    it('serialises empty text as an empty string and fills the default size for each type', async () => {
      const board = await createBoard(rt.pool, fx);
      const made = {};
      for (const type of ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']) {
        const res = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { type, x: 1, y: 2 } });
        expect(res.status, type).toBe(201);
        made[type] = res.body.object;
      }
      expect(Object.values(made).every((o) => o.text === '')).toBe(true);
      expect(made.sticky).toMatchObject({ w: 180, h: 180 });
      expect(made.frame).toMatchObject({ w: 400, h: 300 });
    });

    it('accepts a chosen id once and rejects a duplicate with 409', async () => {
      const board = await createBoard(rt.pool, fx);
      const first = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { id: 'my-object_1', type: 'rect' } });
      expect(first.status).toBe(201);
      expect(first.body.id).toBe('my-object_1');
      const again = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { id: 'my-object_1', type: 'rect' } });
      expect(again.status).toBe(409);
      expect((await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { id: 'bad id!', type: 'rect' } })).status).toBe(400);
      expect(Object.keys((await internalCall(rt, 'GET', objectsUrl(board), { actor: as('owner') })).body.objects)).toHaveLength(1);
    });

    it('validates input with 400 and writes nothing', async () => {
      const board = await createBoard(rt.pool, fx);
      const bad = [
        { type: 'circle' },
        { type: 'sticky', x: 'abc' },
        { type: 'sticky', text: 'x'.repeat(10001) },
        { type: 'frame', w: -5 },
        {},
      ];
      for (const body of bad) {
        const res = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body });
        expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
        expect(res.body.error.code).toBe('validation_failed');
      }
      expect(await countRows(rt.pool, board)).toBe(0);
      const loose = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', x: '12.5', y: '3', junk: 1 } });
      expect(loose.status).toBe(201); // numeric strings are coerced, unknown fields ignored
      expect(loose.body.object).toMatchObject({ x: 12.5, y: 3 });
      expect(loose.body.object).not.toHaveProperty('junk');
    });

    it('patches only the supplied fields and returns the whole updated object', async () => {
      const board = await createBoard(rt.pool, fx);
      const { body: made } = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', x: 1, y: 2, w: 3, h: 4, text: 'keep me', fill: '#ff0' } });
      const res = await internalCall(rt, 'PATCH', `${objectsUrl(board)}/${made.id}`, { actor: as('editor'), body: { x: 50, type: 'frame', id: 'hijack' } });
      expect(res.status).toBe(200);
      expect(res.body.object).toMatchObject({ id: made.id, type: 'sticky', x: 50, y: 2, w: 3, h: 4, text: 'keep me', fill: '#ff0' });
      const text = await internalCall(rt, 'PATCH', `${objectsUrl(board)}/${made.id}`, { actor: as('editor'), body: { text: 'keep me please' } });
      expect(text.body.object.text).toBe('keep me please');
      expect((await internalCall(rt, 'PATCH', `${objectsUrl(board)}/${made.id}`, { actor: as('editor'), body: { x: 'abc' } })).status).toBe(400);
      expect((await internalCall(rt, 'PATCH', `${objectsUrl(board)}/nope`, { actor: as('editor'), body: { x: 1 } })).status).toBe(404);
      const noop = await internalCall(rt, 'PATCH', `${objectsUrl(board)}/${made.id}`, { actor: as('editor'), body: {} });
      expect(noop.status).toBe(200);
      expect(noop.body.object.x).toBe(50);
    });

    it('gets one object and deletes it; both answer 404 afterwards', async () => {
      const board = await createBoard(rt.pool, fx);
      const { body: made } = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'ellipse', text: 'bye' } });
      expect((await internalCall(rt, 'GET', `${objectsUrl(board)}/${made.id}`, { actor: as('viewer') })).body.object.text).toBe('bye');
      const del = await internalCall(rt, 'DELETE', `${objectsUrl(board)}/${made.id}`, { actor: as('editor') });
      expect(del.status).toBe(200);
      expect(del.body.deleted).toBe(true);
      expect((await internalCall(rt, 'GET', `${objectsUrl(board)}/${made.id}`, { actor: as('viewer') })).status).toBe(404);
      expect((await internalCall(rt, 'DELETE', `${objectsUrl(board)}/${made.id}`, { actor: as('editor') })).status).toBe(404);
      expect(getObjects(await docFromRows(board)).size).toBe(0); // the delete is durable too
    });

    it('lists with an optional id filter', async () => {
      const board = await createBoard(rt.pool, fx);
      const ids = [];
      for (let i = 0; i < 4; i++) ids.push((await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', text: `n${i}` } })).body.id);
      const res = await internalCall(rt, 'GET', `${objectsUrl(board)}?ids=${ids[1]},${ids[3]},missing`, { actor: as('viewer') });
      expect(res.body.objects.map((o) => o.text).sort()).toEqual(['n1', 'n3']);
    });
  });

  describe('browsers and the gateway share one document', () => {
    it('connected browsers see gateway changes live, and the gateway sees browser changes at once', async () => {
      const board = await createBoard(rt.pool, fx);
      const viewer = await join('viewer', board);
      const editor = await join('editor', board);
      const created = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', text: 'from REST' } });
      await waitUntil(() => getObjects(viewer.doc).has(created.body.id) && getObjects(editor.doc).has(created.body.id), { label: 'REST object on both browsers' });
      await internalCall(rt, 'PATCH', `${objectsUrl(board)}/${created.body.id}`, { actor: as('owner'), body: { x: 321 } });
      await waitUntil(() => listObjects(viewer.doc)[0]?.x === 321, { label: 'REST patch on the viewer' });

      const id = createObject(editor.doc, { type: 'rect', x: 7, y: 8, text: 'from browser' });
      await waitUntil(() => editor.pendingIds.size === 0, { label: 'browser edit acknowledged' });
      const list = await internalCall(rt, 'GET', objectsUrl(board), { actor: as('viewer') });
      expect(list.body.objects.map((o) => o.id)).toContain(id);

      await internalCall(rt, 'DELETE', `${objectsUrl(board)}/${created.body.id}`, { actor: as('owner') });
      await waitUntil(() => !getObjects(viewer.doc).has(created.body.id), { label: 'REST delete on the viewer' });
      expect(snapshotJson(viewer.doc)).toBe(snapshotJson(editor.doc));
    });

    it('simultaneous cold access through the gateway and WebSockets loads the board once and uses one document', async () => {
      // A dedicated server with a long idle time and a load log per board. The shared server unloads a room that has no connection 300 ms after
      // it was created (harness setting); with a database that needs several hundred ms to authenticate a WebSocket, the room could then be
      // unloaded and loaded AGAIN between the first REST request and the late browsers, which is a different property (see the next test).
      // The counter is per board, so loads of unrelated boards can never be counted.
      const loadLog = [];
      const own = await startRealtime({
        env: { REALTIME_ROOM_IDLE_MS: '60000' },
        loadFn: async (db, boardId, log) => {
          loadLog.push({ boardId, at: Date.now() });
          return loadBoardState(db, boardId, log);
        },
      });
      servers.push(own);
      const board = await createBoard(own.pool, fx);
      const [a, b, c, ...calls] = await Promise.all([
        join('editor', board, own),
        join('viewer', board, own),
        join('owner', board, own),
        ...Array.from({ length: 5 }, (_, i) => internalCall(own, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', text: `rest${i}` } })),
      ]);
      expect(calls.every((r) => r.status === 201)).toBe(true);
      expect(loadLog.filter((l) => l.boardId === board), `loads: ${JSON.stringify(loadLog.map((l) => [l.boardId.slice(0, 8), l.at - loadLog[0].at]))}`).toHaveLength(1);
      expect(own.registry.rooms.size).toBe(1); // one authoritative room for the board
      await waitUntil(() => [a, b, c].every((x) => getObjects(x.doc).size === 5), { label: 'five objects on every browser' });
      expect(snapshotJson(a.doc)).toBe(snapshotJson(b.doc));
      expect(snapshotJson(a.doc)).toBe(snapshotJson(c.doc));
    });

    it('a room with no connection is unloaded after its idle time and the next arrival loads the board again: one document at a time, no acknowledged edit lost', async () => {
      const loadLog = [];
      const own = await startRealtime({
        env: { REALTIME_ROOM_IDLE_MS: '150' },
        loadFn: async (db, boardId, log) => {
          loadLog.push(boardId);
          return loadBoardState(db, boardId, log);
        },
      });
      servers.push(own);
      const board = await createBoard(own.pool, fx);
      const first = await internalCall(own, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', text: 'acknowledged before the unload' } });
      expect(first.status).toBe(201); // answered only after the MySQL commit
      await waitUntil(() => own.registry.get(board) === undefined, { label: 'the idle room to be unloaded' });
      expect(own.registry.rooms.size).toBe(0);
      // two late arrivals at once (a browser and a REST call) after the unload. With a 150 ms idle time and a database that needs a while to
      // authenticate the browser, the room these arrivals create can itself be unloaded before the browser is in, so the board may be loaded
      // two or three times IN A ROW. What must never happen: two rooms for the board at the same moment, or a lost acknowledged edit.
      let maxRooms = 0;
      const watcher = setInterval(() => (maxRooms = Math.max(maxRooms, own.registry.rooms.size)), 5);
      let late;
      let second;
      try {
        [late, second] = await Promise.all([join('editor', board, own), internalCall(own, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', text: 'after the unload' } })]);
      } finally {
        clearInterval(watcher);
      }
      expect(second.status).toBe(201);
      expect(loadLog.filter((id) => id === board).length).toBeGreaterThanOrEqual(2); // the first load plus at least one after the unload
      expect(maxRooms).toBeLessThanOrEqual(1); // never two authoritative rooms (hence documents) for the board at once
      await waitUntil(() => getObjects(late.doc).size === 2, { label: 'both objects on the late browser' });
      expect(listObjects(late.doc).map((o) => o.text).sort()).toEqual(['acknowledged before the unload', 'after the unload']);
      const rows = await docFromRows(board);
      expect(getObjects(rows).size).toBe(2); // and MySQL holds both
    });

    it('keeps gateway edits of one board out of every other board', async () => {
      const one = await createBoard(rt.pool, fx);
      const two = await createBoard(rt.pool, fx);
      const watcher = await join('viewer', two);
      await internalCall(rt, 'POST', objectsUrl(one), { actor: as('owner'), body: { type: 'sticky', text: 'only on board one' } });
      await sleep(150);
      expect(getObjects(watcher.doc).size).toBe(0);
      expect((await internalCall(rt, 'GET', objectsUrl(two), { actor: as('owner') })).body.objects).toEqual([]);
    });

    it('concurrent gateway requests and browser edits all land, and everyone converges (browsers, gateway and MySQL)', async () => {
      const board = await createBoard(rt.pool, fx);
      const shared = await internalCall(rt, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', x: 0, y: 0, text: 'shared note' } });
      const sharedId = shared.body.id;
      const editors = [];
      for (let i = 0; i < 6; i++) editors.push(await join(i % 2 ? 'editor' : 'owner', board));
      await waitUntil(() => editors.every((c) => getObjects(c.doc).has(sharedId)), { label: 'shared object on all editors' });

      const browserWork = editors.map(async (c, i) => {
        for (let k = 0; k < 6; k++) {
          createObject(c.doc, { type: 'rect', x: i * 10 + k, y: i, text: `b${i}-${k}` });
          if (k % 2) await sleep(3);
        }
        updateText(c.doc, sharedId, c.doc.getMap('objects').get(sharedId).get('text').toString() + `|b${i}`);
      });
      const restWork = Array.from({ length: 20 }, async (_, i) => {
        const r = await internalCall(rt, 'POST', objectsUrl(board), { actor: as(i % 2 ? 'owner' : 'editor'), body: { type: 'ellipse', x: i, y: 100, text: `r${i}` } });
        expect(r.status).toBe(201);
        const p = await internalCall(rt, 'PATCH', `${objectsUrl(board)}/${sharedId}`, { actor: as('editor'), body: i % 2 ? { x: i } : { y: i } });
        expect(p.status).toBe(200);
      });
      await Promise.all([...browserWork, ...restWork]);

      const expectedCount = 1 + 6 * 6 + 20;
      await waitUntil(() => editors.every((c) => getObjects(c.doc).size === expectedCount), { timeout: 10000, label: `${expectedCount} objects on every browser` });
      await waitUntil(() => editors.every((c) => c.pendingIds.size === 0), { label: 'every browser edit acknowledged' });
      await waitUntil(() => editors.every((c, _i, all) => snapshotJson(c.doc) === snapshotJson(all[0].doc)), { label: 'browsers identical' });

      const viaGateway = (await internalCall(rt, 'GET', objectsUrl(board), { actor: as('owner') })).body.objects;
      expect(viaGateway).toHaveLength(expectedCount);
      expect(JSON.stringify(viaGateway)).toBe(snapshotJson(editors[0].doc)); // server == browsers
      const text = viaGateway.find((o) => o.id === sharedId).text;
      for (let i = 0; i < 6; i++) expect(text).toContain(`|b${i}`); // every browser's concurrent text edit survived
      expect(snapshotJson(await docFromRows(board))).toBe(snapshotJson(editors[0].doc)); // MySQL replay == live state
    });
  });

  describe('durability of gateway answers', () => {
    it('answers 503 not_durable when MySQL cannot commit, still shows the change live, and writes it once MySQL recovers', async () => {
      const flaky = await startRealtime({ flaky: true, env: { REALTIME_INTERNAL_COMMIT_TIMEOUT_MS: '300' } });
      servers.push(flaky);
      const board = await createBoard(flaky.pool, fx);
      const watcher = await TestClient.join(flaky.url, fx.users.viewer.token, board);
      clients.push(watcher);
      flaky.db.failInserts(true);
      const res = await internalCall(flaky, 'POST', objectsUrl(board), { actor: as('owner'), body: { type: 'sticky', text: 'not yet durable' } });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('not_durable');
      await waitUntil(() => listObjects(watcher.doc).some((o) => o.text === 'not yet durable'), { label: 'object visible live although not durable' });
      expect(await countRows(flaky.pool, board)).toBe(0);
      flaky.db.failInserts(false);
      await waitUntil(async () => (await countRows(flaky.pool, board)) === 1, { label: 'the retry committed the update exactly once' });
      expect(listObjects(await (async () => {
        const [rows] = await flaky.pool.query('SELECT update_data FROM board_updates WHERE board_id = ?', [board]);
        const doc = new Y.Doc();
        for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.update_data));
        return doc;
      })()).map((o) => o.text)).toEqual(['not yet durable']);
    });

    it('a read never touches the database log and works for an editor-less board', async () => {
      const board = await createBoard(rt.pool, fx);
      const rowsBefore = await countRows(rt.pool, board);
      for (let i = 0; i < 3; i++) expect((await internalCall(rt, 'GET', objectsUrl(board), { actor: as('commenter') })).status).toBe(200);
      expect(await countRows(rt.pool, board)).toBe(rowsBefore);
      void patchObject;
    });
  });
});
