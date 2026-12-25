import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getObjects } from '@mirro/shared/doc';
import { cleanupTestData, dbAvailable, startApi } from '../helpers/api.js';
import { addObject, lockAiTests, AI_LOCK_WAIT_MS, makeEngine, patchOn, queueJob, readObjects, removeOn, sticky, undoJob, waitDone } from '../helpers/ai.js';
import { TestClient, createBoard, createFixture, internalCall, sleep, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[versions-restore.test] skipped: MySQL is not configured or not reachable.');

const canon = (objects) =>
  JSON.stringify(
    [...objects]
      .map((o) => ({ id: o.id, type: o.type, x: o.x, y: o.y, w: o.w, h: o.h, z: o.z, text: o.text, fill: o.fill ?? null, stroke: o.stroke ?? null, parentId: o.parentId ?? null, from: o.from ?? null, to: o.to ?? null, fontSize: o.fontSize ?? null }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  );

/** Phase 7B and 7C: versions, the API and permissions, restore semantics, restore safety. Real server, sockets, API and mirro_test_db. */
describe.skipIf(!available)('versions and restore (Phase 7B and 7C)', () => {
  let rt;
  let api;
  let fx;
  const clients = [];
  const owner = () => fx.users.owner.id;
  const editor = () => fx.users.editor.id;
  const call = (role, method, path, body) =>
    fetch(`${api.base}${path}`, { method, headers: { authorization: `Bearer ${fx.users[role].token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (r) => {
      const t = await r.text();
      return { status: r.status, body: t ? JSON.parse(t) : null };
    });
  const join = async (role, boardId) => {
    const c = await TestClient.join(rt.url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };
  const save = async (boardId, name, role = 'owner') => (await call(role, 'POST', `/api/boards/${boardId}/versions`, { name })).body.version;
  const restore = (boardId, versionId, role = 'owner') => call(role, 'POST', `/api/boards/${boardId}/versions/${versionId}/restore`);
  const board = () => createBoard(rt.pool, fx);
  const objects = (boardId) => readObjects(rt, boardId, owner());

  /** A board with all six object types, a frame with a child, an anchored connector, formatting and a layer order. */
  async function richBoard() {
    const b = await board();
    const frame = await addObject(rt, b, owner(), { type: 'frame', x: 0, y: 0, w: 500, h: 400, text: 'Sprint', fill: '#EEF2FF' });
    const note = await addObject(rt, b, owner(), { type: 'sticky', x: 40, y: 60, w: 180, h: 180, text: 'in the frame', fill: '#FBCFE8', parentId: frame.id });
    const rect = await addObject(rt, b, owner(), { type: 'rect', x: 600, y: 40, w: 160, h: 100, text: 'service', stroke: '#E11D48', fontSize: 20 });
    const ell = await addObject(rt, b, owner(), { type: 'ellipse', x: 600, y: 240, w: 160, h: 100, text: 'db' });
    const text = await addObject(rt, b, owner(), { type: 'text', x: 40, y: 480, w: 240, h: 40, text: 'a heading' });
    const conn = await addObject(rt, b, owner(), { type: 'connector', x: 680, y: 140, w: 0, h: 100, from: { id: rect.id }, to: { id: ell.id }, text: '' });
    return { b, ids: { frame: frame.id, note: note.id, rect: rect.id, ell: ell.id, text: text.id, conn: conn.id } };
  }

  let unlock;
  beforeAll(async () => {
    rt = await startRealtime();
    unlock = await lockAiTests(rt.pool); // this file runs an AI worker in one test: AI test files must not overlap
    api = await startApi({ env: { REALTIME_INTERNAL_URL: rt.httpUrl } });
    fx = await createFixture(rt.pool);
  }, AI_LOCK_WAIT_MS);
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });
  afterAll(async () => {
    await api.close();
    await rt.stop();
    await cleanupTestData(rt.pool);
    await unlock?.();
    await rt.end();
  });

  describe('saving and listing (API and permissions)', () => {
    it('13-14. owners and editors save named manual versions; the list carries metadata but never state', async () => {
      const { b } = await richBoard();
      const a = await call('owner', 'POST', `/api/boards/${b}/versions`, { name: '  Before   the workshop ' });
      expect(a.status).toBe(201);
      expect(a.body.version).toMatchObject({ name: 'Before the workshop', kind: 'manual', objectCount: 6, createdBy: { name: 'Test owner' } });
      expect(a.body.version.byteSize).toBeGreaterThan(100);
      const e = await call('editor', 'POST', `/api/boards/${b}/versions`, { name: 'Editor copy' });
      expect(e.status).toBe(201);
      const list = await call('viewer', 'GET', `/api/boards/${b}/versions`);
      expect(list.status).toBe(200);
      expect(list.body.versions.map((v) => v.name)).toEqual(['Editor copy', 'Before the workshop']); // newest first
      expect(JSON.stringify(list.body)).not.toMatch(/"state"/);
      expect(list.body).toMatchObject({ restoreGeneration: 0 });
    });

    it('15-17. viewers and commenters cannot save or restore but can list; nobody without a role can do anything', async () => {
      const { b } = await richBoard();
      const v = await save(b, 'v');
      for (const role of ['viewer', 'commenter']) {
        expect((await call(role, 'POST', `/api/boards/${b}/versions`, { name: 'x' })).status, role).toBe(403);
        expect((await restore(b, v.id, role)).status, role).toBe(403);
        expect((await call(role, 'GET', `/api/boards/${b}/versions`)).status, role).toBe(200);
      }
      expect((await call('outsider', 'GET', `/api/boards/${b}/versions`)).status).toBe(403);
      expect((await call('outsider', 'POST', `/api/boards/${b}/versions`, { name: 'x' })).status).toBe(403);
      const noAuth = await fetch(`${api.base}/api/boards/${b}/versions`);
      expect(noAuth.status).toBe(401);
      expect((await objects(b)).length).toBe(6); // nothing changed
    });

    it('validates names and ids', async () => {
      const { b } = await richBoard();
      for (const body of [{}, { name: '' }, { name: '   ' }, { name: 'x'.repeat(121) }, { name: 5 }, { name: 'ok', extra: 1 }]) expect((await call('owner', 'POST', `/api/boards/${b}/versions`, body)).status, JSON.stringify(body)).toBe(400);
      expect((await call('owner', 'POST', `/api/boards/${b}/versions/not-a-uuid/restore`)).status).toBe(404);
      expect((await call('owner', 'POST', `/api/boards/${b}/versions/00000000-0000-4000-8000-000000000000/restore`)).status).toBe(404);
    });

    it('18. a version of another board is invisible and cannot be restored through this one', async () => {
      const a = await richBoard();
      const other = await richBoard();
      const va = await save(a.b, 'board A');
      expect((await call('owner', 'GET', `/api/boards/${other.b}/versions`)).body.versions).toEqual([]);
      const cross = await restore(other.b, va.id);
      expect(cross.status).toBe(404);
      expect(await objects(other.b)).toHaveLength(6);
    });

    it('21. the 50 newest manual versions are kept', async () => {
      const b = await board();
      for (let i = 0; i < 52; i++) await internalCall(rt, 'POST', `/internal/boards/${b}/versions`, { actor: owner(), body: { name: `v${i}` } });
      const [rows] = await rt.pool.query("SELECT label FROM board_versions WHERE board_id = ? AND kind = 'manual' ORDER BY created_at, id", [b]);
      expect(rows).toHaveLength(50);
      expect(rows[0].label).toBe('v2');
    }, 60_000);
  });

  describe('restore semantics', () => {
    it('23-30. restores deleted objects, all six types, connectors, frame membership, formatting and order; and Undo restore brings the later board back', async () => {
      const { b, ids } = await richBoard();
      const before = canon(await objects(b));
      const v = await save(b, 'full board');
      // wreck the board: delete, move, restyle, add
      await removeOn(rt, b, owner(), ids.frame); // un-parents the note
      await removeOn(rt, b, owner(), ids.ell); // leaves the connector with a free end
      await patchOn(rt, b, owner(), ids.rect, { x: 5, y: 5, fill: '#000000', text: 'changed', z: 99 });
      await patchOn(rt, b, owner(), ids.note, { text: 'edited', fill: '#FFFFFF' });
      const extra = await sticky(rt, b, owner(), 'added later', 900, 900);
      const wrecked = canon(await objects(b));
      expect(wrecked).not.toBe(before);

      const res = await restore(b, v.id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ restored: true, versionId: v.id, generation: 1 });
      expect(res.body.preRestoreVersionId).toMatch(/^[0-9a-f-]{36}$/);
      const after = await objects(b);
      expect(canon(after)).toBe(before); // exactly: same ids, positions, sizes, text, colours, z order, membership, connector ends
      expect(after.find((o) => o.id === extra.id)).toBeUndefined();
      const connector = after.find((o) => o.id === ids.conn);
      expect(connector.from.id).toBe(ids.rect);
      expect(connector.to.id).toBe(ids.ell);
      expect(after.find((o) => o.id === ids.note).parentId).toBe(ids.frame);

      // the pre_restore version is exactly the board as it was before the restore, and restoring it reverses the restore
      const list = (await call('owner', 'GET', `/api/boards/${b}/versions`)).body;
      const pre = list.versions.find((x) => x.id === res.body.preRestoreVersionId);
      expect(pre).toMatchObject({ kind: 'pre_restore', objectCount: 5, changesSince: 0 }); // 6 - frame - ellipse + the later note
      expect(list.restoreGeneration).toBe(1);
      const undo = await restore(b, pre.id);
      expect(undo.body.generation).toBe(2);
      expect(canon(await objects(b))).toBe(wrecked);
    });

    it('24-25. restoring an empty version empties the board, and an empty board can be restored to a full one', async () => {
      const b = await board();
      const empty = await save(b, 'empty');
      expect(empty.objectCount).toBe(0);
      await sticky(rt, b, owner(), 'one', 0, 0);
      await sticky(rt, b, owner(), 'two', 200, 0);
      const full = await save(b, 'two notes');
      expect((await restore(b, empty.id)).status).toBe(200);
      expect(await objects(b)).toEqual([]);
      expect((await restore(b, full.id)).status).toBe(200);
      expect((await objects(b)).map((o) => o.text).sort()).toEqual(['one', 'two']);
    });

    it('keeps the CRDT identity of objects the restore does not need to change (a minimal change, not a rebuild)', async () => {
      const { b, ids } = await richBoard();
      const v = await save(b, 'same');
      await join('viewer', b); // a connection keeps the room loaded: without one it is unloaded 300 ms after its last slot (slow databases hit that)
      await patchOn(rt, b, owner(), ids.rect, { x: 700 });
      const room = rt.registry.get(b);
      expect(room, 'the room must still be loaded for the CRDT identity check').toBeDefined();
      const itemOf = (id) => getObjects(room.doc).get(id);
      const untouched = itemOf(ids.ell);
      await restore(b, v.id);
      expect(itemOf(ids.ell)).toBe(untouched); // same Y.Map instance: not replaced
      expect(itemOf(ids.rect)).not.toBe(undefined);
      expect((await objects(b)).find((o) => o.id === ids.rect).x).toBe(600);
    });

    it('rebuilds objects exactly as the version had them, including objects that have no author (regression)', async () => {
      const b = await board();
      const c = await join('editor', b);
      const { createObject } = await import('@mirro/shared/doc');
      const id = c.doc.transact(() => createObject(c.doc, { type: 'sticky', text: 'no author', x: 1, y: 2 })) ?? null;
      await waitUntil(() => c.pendingIds.size === 0, { label: 'acked' });
      const one = (await objects(b))[0];
      expect(one.createdBy).toBeUndefined();
      const v = await save(b, 'authorless');
      await patchOn(rt, b, owner(), one.id, { text: 'changed', x: 500 });
      expect((await restore(b, v.id)).status).toBe(200);
      const back = (await objects(b))[0];
      expect(canon([back])).toBe(canon([one]));
      expect(back.createdBy).toBeUndefined(); // the restoring user did not become the author
      expect(id).toBeDefined();
    });

    it('31. every connected user gets the restore as an ordinary update plus a restored message, and can keep editing afterwards (58)', async () => {
      const { b, ids } = await richBoard();
      const v = await save(b, 'v');
      const a1 = await join('owner', b);
      const a2 = await join('editor', b);
      const viewer = await join('viewer', b);
      await removeOn(rt, b, owner(), ids.text);
      await waitUntil(() => getObjects(a2.doc).size === 5, { label: 'delete seen' });
      await restore(b, v.id);
      for (const c of [a1, a2, viewer]) {
        await waitUntil(() => getObjects(c.doc).size === 6, { label: 'restore seen' });
        expect(c.texts.some((m) => m.t === 'restored' && m.versionId === v.id && m.generation === 1)).toBe(true);
      }
      // keep working: an edit after the restore is accepted, persisted and seen by the others
      await a2.editAndAck(() => getObjects(a2.doc).get(ids.rect).set('x', 123));
      await waitUntil(() => getObjects(viewer.doc).get(ids.rect).get('x') === 123, { label: 'post-restore edit seen' });
      expect((await objects(b)).find((o) => o.id === ids.rect).x).toBe(123);
    });

    it('36. a restart after a restore rebuilds the restored board, and the generation survives', async () => {
      const { b, ids } = await richBoard();
      const v = await save(b, 'v');
      await patchOn(rt, b, owner(), ids.rect, { text: 'later' });
      await restore(b, v.id);
      const expected = canon(await objects(b));
      const port = rt.port;
      await rt.stop();
      rt = await startRealtime({ port });
      expect(canon(await objects(b))).toBe(expected);
      const c = await join('viewer', b);
      expect(c.texts.find((m) => m.t === 'ready')?.restoreGeneration).toBe(1);
      expect((await call('owner', 'GET', `/api/boards/${b}/versions`)).body.restoreGeneration).toBe(1);
    });

    it('22. the 20 newest pre_restore versions are kept', async () => {
      const b = await board();
      await sticky(rt, b, owner(), 'x', 0, 0);
      const v = await save(b, 'only');
      for (let i = 0; i < 22; i++) expect((await restore(b, v.id)).status).toBe(200);
      const [rows] = await rt.pool.query("SELECT COUNT(*) AS n FROM board_versions WHERE board_id = ? AND kind = 'pre_restore'", [b]);
      expect(Number(rows[0].n)).toBe(20);
      expect((await call('owner', 'GET', `/api/boards/${b}/versions`)).body.restoreGeneration).toBe(22);
    }, 60_000);
  });

  describe('restore safety', () => {
    it('34. simultaneous restores are serialised: both succeed, one after the other, and the board ends as the second one says', async () => {
      const { b, ids } = await richBoard();
      const v1 = await save(b, 'first');
      await patchOn(rt, b, owner(), ids.rect, { text: 'second state' });
      const v2 = await save(b, 'second');
      await patchOn(rt, b, owner(), ids.rect, { text: 'third state' });
      const results = await Promise.all([restore(b, v1.id, 'owner'), restore(b, v2.id, 'editor')]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(results.map((r) => r.body.generation).sort()).toEqual([1, 2]);
      const text = (await objects(b)).find((o) => o.id === ids.rect).text;
      const winner = results.find((r) => r.body.generation === 2).body.versionId;
      expect(text).toBe(winner === v1.id ? 'service' : 'second state');
      const [rows] = await rt.pool.query("SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ? AND kind = 'restore'", [b]);
      expect(Number(rows[0].n)).toBe(2);
    });

    it('33. a role downgrade while the restore waits for the board stops it before anything is prepared', async () => {
      const { b, ids } = await richBoard();
      const v = await save(b, 'v');
      await patchOn(rt, b, owner(), ids.rect, { text: 'newer' });
      const room = await rt.registry.acquire(b);
      let release;
      const gate = new Promise((r) => (release = r));
      const blocker = room.exclusive(() => gate); // somebody else holds the board's slot
      const pending = restore(b, v.id, 'editor'); // the editor's restore queues behind it
      await sleep(150);
      await rt.pool.query("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, editor()]);
      try {
        release();
        await blocker;
        const res = await pending;
        expect(res.status).toBe(403);
        expect((await objects(b)).find((o) => o.id === ids.rect).text).toBe('newer'); // untouched
        const [rows] = await rt.pool.query("SELECT COUNT(*) AS n FROM board_versions WHERE board_id = ? AND kind = 'pre_restore'", [b]);
        expect(Number(rows[0].n)).toBe(0);
      } finally {
        await rt.pool.query("UPDATE workspace_members SET role = 'editor' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, editor()]);
      }
    });

    it('35. a failed restore (database refuses the commit) leaves the board, the versions and the generation exactly as they were', async () => {
      const flaky = await startRealtime({ flaky: true });
      try {
        const fx2 = await createFixture(flaky.pool);
        const b = fx2.boardId;
        const o = fx2.users.owner.id;
        const a = await addObject(flaky, b, o, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'original' });
        const created = await internalCall(flaky, 'POST', `/internal/boards/${b}/versions`, { actor: o, body: { name: 'v' } });
        expect(created.status).toBe(201);
        await patchOn(flaky, b, o, a.id, { text: 'newer' });
        const before = canon(await readObjects(flaky, b, o));
        flaky.db.failWhen = (sql) => /INSERT INTO board_versions/.test(sql);
        const res = await internalCall(flaky, 'POST', `/internal/boards/${b}/versions/${created.body.id}/restore`, { actor: o });
        expect(res.status).toBe(503);
        flaky.db.failWhen = null;
        expect(canon(await readObjects(flaky, b, o))).toBe(before);
        const [[g]] = await flaky.pool.query('SELECT restore_generation FROM boards WHERE id = ?', [b]);
        expect(Number(g.restore_generation)).toBe(0);
        const [kinds] = await flaky.pool.query('SELECT kind FROM board_updates WHERE board_id = ?', [b]);
        expect(kinds.map((k) => k.kind)).not.toContain('restore');
        // and the board still accepts a restore afterwards
        expect((await internalCall(flaky, 'POST', `/internal/boards/${b}/versions/${created.body.id}/restore`, { actor: o })).status).toBe(200);
        expect((await readObjects(flaky, b, o))[0].text).toBe('original');
      } finally {
        await flaky.stop();
        await flaky.end();
      }
    });

    it('a restore that cannot get the board ready within its time limit is abandoned: nothing is committed, now or later', async () => {
      const slow = await startRealtime({ flaky: true, env: { REALTIME_SLOT_LIMIT_MS: '200' } });
      try {
        const fx2 = await createFixture(slow.pool);
        const b = fx2.boardId;
        const o = fx2.users.owner.id;
        const a = await addObject(slow, b, o, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'original' });
        const v = await internalCall(slow, 'POST', `/internal/boards/${b}/versions`, { actor: o, body: { name: 'v' } });
        const room = await slow.registry.acquire(b);
        slow.db.delayMs = 700; // every board update now takes 700 ms to commit
        room.doc.transact(() => getObjects(room.doc).get(a.id).set('x', 55)); // an edit that is still waiting for MySQL
        const res = await internalCall(slow, 'POST', `/internal/boards/${b}/versions/${v.body.id}/restore`, { actor: o });
        expect(res.status).toBe(503);
        expect(res.body.error.code).toBe('board_busy');
        slow.db.delayMs = 0;
        await sleep(1500); // an abandoned restore must not wake up and commit later
        const [kinds] = await slow.pool.query("SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ? AND kind = 'restore'", [b]);
        expect(Number(kinds[0].n)).toBe(0);
        const [[g]] = await slow.pool.query('SELECT restore_generation FROM boards WHERE id = ?', [b]);
        expect(Number(g.restore_generation)).toBe(0);
        expect((await readObjects(slow, b, o))[0]).toMatchObject({ text: 'original', x: 55 }); // the edit that was waiting still got saved; the board was not restored
        // and the board is usable again
        expect((await internalCall(slow, 'POST', `/internal/boards/${b}/versions/${v.body.id}/restore`, { actor: o })).status).toBe(200);
      } finally {
        await slow.stop();
        await slow.end();
      }
    }, 30_000);

    it('37. commit succeeded but the publication was interrupted: the restore is in MySQL, the next load has it, and a retry does not apply it twice', async () => {
      const { b, ids } = await richBoard();
      const v = await save(b, 'v');
      await patchOn(rt, b, owner(), ids.rect, { text: 'before restore' });
      const room = await rt.registry.acquire(b);
      const realPublish = room.publishCommitted.bind(room);
      room.publishCommitted = () => {
        throw new Error('simulated crash before publishing');
      };
      const crashed = await restore(b, v.id);
      expect(crashed.status).toBe(503); // the caller is told honestly that the outcome was not confirmed
      room.publishCommitted = realPublish;
      const [[row]] = await rt.pool.query("SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ? AND kind = 'restore'", [b]);
      expect(Number(row.n)).toBe(1); // it IS committed
      const [[g]] = await rt.pool.query('SELECT restore_generation FROM boards WHERE id = ?', [b]);
      expect(Number(g.restore_generation)).toBe(1);
      // a restart (or room reload) rebuilds from MySQL and shows the restored board
      const port = rt.port;
      await rt.stop();
      rt = await startRealtime({ port });
      expect((await objects(b)).find((o) => o.id === ids.rect).text).toBe('service');
    });
  });

  describe('offline clients, AI and restore', () => {
    it('40-42. a client that was away during a restore learns it from the handshake (no message needed), keeps its offline work and merges', async () => {
      const { b, ids } = await richBoard();
      const sleeper = await join('editor', b);
      await waitUntil(() => getObjects(sleeper.doc).size === 6, { label: 'sleeper synced' });
      const gen0 = sleeper.texts.find((m) => m.t === 'ready').restoreGeneration;
      expect(gen0).toBe(0);
      await sleeper.close(); // offline from here on
      const v = await save(b, 'v');
      await removeOn(rt, b, owner(), ids.text);
      await restore(b, v.id); // restored while the sleeper is away: it never gets the message
      const back = await join('editor', b);
      await waitUntil(() => getObjects(back.doc).size === 6, { label: 'reconnected client sees the restored board' });
      expect(back.texts.find((m) => m.t === 'ready').restoreGeneration).toBe(1); // durable correctness: the generation is in the handshake
      expect(back.texts.some((m) => m.t === 'restored')).toBe(false); // ...even though it missed the informational message
    });

    it('a restore never lets a stale client resurrect deleted objects or overwrite restored state; new offline objects are kept', async () => {
      const { b, ids } = await richBoard();
      const Y = await import('yjs');
      const stale = await join('editor', b);
      await waitUntil(() => getObjects(stale.doc).size === 6, { label: 'synced' });
      const offlineState = Y.encodeStateAsUpdate(stale.doc);
      await stale.close();
      const v = await save(b, 'kept');
      await removeOn(rt, b, owner(), ids.ell); // deleted after the version...
      await restore(b, v.id); // ...and restored again
      await removeOn(rt, b, owner(), ids.text); // a later deletion the offline client does not know about
      // the offline client edits an existing object and creates a new one, then reconnects with its old copy
      const offline = await TestClient.open(rt.url, { doc: new Y.Doc() });
      Y.applyUpdate(offline.doc, offlineState);
      offline.autoSend = false;
      getObjects(offline.doc).get(ids.rect).set('x', 4242); // edit of an object the restore replaced or kept
      getObjects(offline.doc).get(ids.text).set('x', 7); // edit of an object that was deleted meanwhile
      const created = await (async () => {
        const { createObject } = await import('@mirro/shared/doc');
        return createObject(offline.doc, { type: 'sticky', text: 'made offline', x: 1000, y: 1000 });
      })();
      clients.push(offline);
      await offline.authenticate(fx.users.editor.token, b);
      await offline.sync(); // the handshake uploads the offline edits
      await waitUntil(async () => (await objects(b)).some((o) => o.id === created), { label: 'new offline object merged' });
      const now = await objects(b);
      expect(now.find((o) => o.id === ids.text)).toBeUndefined(); // the deleted object does NOT come back
      expect(now.find((o) => o.id === created).text).toBe('made offline'); // new work is kept
    });

    it('43. an AI job that started before a restore is not applied after it, and an older AI operation can no longer be undone', async () => {
      const b = await board();
      await sticky(rt, b, owner(), 'We decided to ship', 0, 0);
      const engine = makeEngine(rt).engine;
      engine.start();
      try {
        const done = await queueJob(rt.pool, { boardId: b, userId: owner(), type: 'diagram', params: { prompt: 'url shortener' } });
        const job = await waitDone(rt, done);
        expect(job.status).toBe('succeeded');
        const v = await save(b, 'with the diagram');
        await patchOn(rt, b, owner(), (await objects(b))[0].id, { text: 'changed' });
        await restore(b, v.id);
        // the diagram operation is older than the restore: undo is refused, honestly
        const undo = await undoJob(rt, b, owner(), done);
        expect(undo.status).toBe(409);
        expect(undo.body.error.code).toBe('stale_after_restore');
        // a job created BEFORE a restore and applied after it is canceled
        const room = await rt.registry.acquire(b);
        let release;
        const gate = new Promise((r) => (release = r));
        const held = room.exclusive(() => gate);
        const late = await queueJob(rt.pool, { boardId: b, userId: owner(), type: 'summary', params: {} });
        const restoring = restore(b, v.id);
        await sleep(100);
        release();
        await held;
        await restoring;
        const result = await waitDone(rt, late);
        expect(result).toMatchObject({ status: 'canceled', error_code: 'board_restored' });
      } finally {
        await engine.stop();
      }
    });
  });
});
