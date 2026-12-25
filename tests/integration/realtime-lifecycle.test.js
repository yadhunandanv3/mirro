import crypto from 'node:crypto';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { signAccessToken } from '@mirro/shared/auth';
import { createObject, deleteObject, getObjects, listObjects, patchObject, snapshotJson, updateText, validateDocStructure } from '@mirro/shared/doc';
import { TEST_SECRET, cleanupTestData, dbAvailable, uniqueEmail } from '../helpers/api.js';
import { TestClient, countRows, createBoard, createFixture, internalCall, sleep, startRealtime, tokenFor, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[realtime-lifecycle.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('realtime connection lifecycle and robustness', () => {
  let rt;
  let fx;
  const clients = [];
  const servers = [];
  const join = async (role, boardId, server = rt) => {
    const c = await TestClient.join(server.url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };
  const docFromRows = async (pool, boardId) => {
    const [rows] = await pool.query('SELECT update_data FROM board_updates WHERE board_id = ? ORDER BY seq', [boardId]);
    const doc = new Y.Doc();
    for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.update_data));
    return doc;
  };
  const rawUpdate = (build) => {
    const doc = new Y.Doc();
    let update;
    doc.on('update', (u) => (update = u));
    build(doc);
    return update;
  };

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

  describe('reauthentication (token refresh on a live connection)', () => {
    it('tells the client when its token expires and that the connection is tied to the session', async () => {
      const c = await TestClient.open(rt.url);
      clients.push(c);
      const before = Date.now();
      const ready = await c.authenticate(tokenFor(fx.users.editor, 600), fx.boardId);
      expect(ready.sessionBound).toBe(true);
      expect(ready.expiresAt).toBeGreaterThan(before + 590_000);
      expect(ready.expiresAt).toBeLessThan(before + 620_000);
    });

    it('accepts a refreshed token for the same user and session and answers reauthed', async () => {
      const c = await join('editor', fx.boardId);
      const fresh = tokenFor(fx.users.editor, 1800);
      c.sendJson({ t: 'reauth', token: fresh });
      const msg = await c.waitForText((m) => m.t === 'reauthed', 'reauthed');
      expect(msg.role).toBe('editor');
      expect(msg.expiresAt).toBeGreaterThan(Date.now() + 1_700_000);
      expect(c.closeInfo).toBeNull();
      await c.editAndAck(() => createObject(c.doc, { type: 'sticky', text: 'still writing after reauth' }));
    });

    it('delivers a role change discovered during reauthentication', async () => {
      const user = await fx.mk('reauthrole');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'editor')", [fx.boardId, user.id]);
      const c = await TestClient.join(rt.url, user.token, fx.boardId);
      clients.push(c);
      await rt.pool.query("UPDATE board_members SET role = 'viewer' WHERE board_id = ? AND user_id = ?", [fx.boardId, user.id]);
      c.sendJson({ t: 'reauth', token: tokenFor(user, 900) });
      await c.waitForText((m) => m.t === 'role' && m.role === 'viewer', 'role downgrade');
      expect((await c.waitForText((m) => m.t === 'reauthed', 'reauthed')).role).toBe('viewer');
    });

    it.each([
      ['a token of another user', async () => tokenFor(fx.users.owner, 600), 'identity_mismatch'],
      ['an expired token', async () => signAccessToken({ secret: TEST_SECRET, userId: fx.users.editor.id, sid: fx.users.editor.sid, ttlSeconds: 60, now: Math.floor(Date.now() / 1000) - 3600 }), 'token_expired'],
      ['a forged token', async () => signAccessToken({ secret: 'another-secret-that-is-long-enough-1234567', userId: fx.users.editor.id, sid: fx.users.editor.sid, ttlSeconds: 60 }), 'unauthenticated'],
      ['garbage', async () => 'not a token', 'unauthenticated'],
      ['a missing token', async () => undefined, 'unauthenticated'],
      [
        'a token of the same user but another session',
        async () => {
          const sid = crypto.randomUUID();
          await rt.pool.query('INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)', [sid, fx.users.editor.id, crypto.randomBytes(32).toString('hex'), new Date(Date.now() + 3_600_000)]);
          return signAccessToken({ secret: TEST_SECRET, userId: fx.users.editor.id, sid, ttlSeconds: 600 });
        },
        'session_mismatch',
      ],
    ])('closes with 4401 on reauth with %s', async (_label, makeToken, code) => {
      const c = await join('editor', fx.boardId);
      c.sendJson({ t: 'reauth', token: await makeToken() });
      const info = await c.waitClosed();
      expect(info.code).toBe(4401);
      expect(c.find((m) => m.t === 'error')?.code).toBe(code);
    });

    it('closes with 4401 when the session was revoked, even if the presented token is still valid', async () => {
      const user = await fx.mk('reauthrevoked');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'viewer')", [fx.boardId, user.id]);
      const c = await TestClient.join(rt.url, user.token, fx.boardId);
      clients.push(c);
      await rt.pool.query('UPDATE auth_sessions SET revoked_at = ? WHERE id = ?', [new Date(), user.sid]);
      c.sendJson({ t: 'reauth', token: tokenFor(user, 600) });
      expect((await c.waitClosed()).code).toBe(4401);
    });

    it('keeps a browser connection open after its access token expires (it is tied to the session)', async () => {
      const c = await TestClient.open(rt.url);
      clients.push(c);
      await c.authenticate(tokenFor(fx.users.editor, 2), fx.boardId);
      await c.sync();
      c.autoSend = true;
      await sleep(3300); // the token has expired, and the role sweep (200 ms) has run several times
      expect(c.closeInfo).toBeNull();
      await c.editAndAck(() => createObject(c.doc, { type: 'rect', text: 'written after the token expired' }));
    });

    it('ends an evaluation connection when its token expires, unless the client reauthenticates', async () => {
      const on = await startRealtime({ env: { EVAL_ENABLED: 'true' } });
      servers.push(on);
      const evalId = crypto.randomUUID();
      await on.pool.query("INSERT INTO users (id, email, display_name, kind) VALUES (?, ?, 'Eval', 'eval')", [evalId, uniqueEmail('evalexp')]);
      await on.pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')", [fx.workspaceId, evalId]);
      const mint = (ttl) => signAccessToken({ secret: TEST_SECRET, userId: evalId, kind: 'eval', ttlSeconds: ttl });

      // Each socket is opened right before it authenticates: the 400 ms authentication timer of this harness starts when the socket connects, so
      // a second socket left waiting while the first one authenticates (several database round trips) would be closed with 4408 by design.
      const letExpire = await TestClient.open(on.url);
      clients.push(letExpire);
      // 3 s, not 1 s: JWT expiry has whole-second resolution, so a 1 s token can already be expired when it is presented
      await letExpire.authenticate(mint(3), fx.boardId);
      const extended = await TestClient.open(on.url);
      clients.push(extended);
      await extended.authenticate(mint(3), fx.boardId);
      await extended.sync();
      extended.sendJson({ t: 'reauth', token: mint(600) });
      await extended.waitForText((m) => m.t === 'reauthed', 'reauthed');

      const info = await letExpire.waitClosed(9000);
      expect(info.code).toBe(4401);
      expect(letExpire.find((m) => m.t === 'error')?.code).toBe('token_expired');
      await sleep(300);
      expect(extended.closeInfo).toBeNull(); // the extended connection is still open and can write
      extended.autoSend = true;
      await extended.editAndAck(() => createObject(extended.doc, { type: 'sticky', text: 'eval write' }));
    });
  });

  describe('malformed documents are kept out of the authoritative board', () => {
    const makeMap = (fields) => {
      const m = new Y.Map();
      for (const [k, v] of Object.entries(fields)) m.set(k, v);
      return m;
    };
    const serverObjects = async (board) => (await internalCall(rt, 'GET', `/internal/boards/${board}/objects`, { actor: fx.users.owner.id })).body.objects;

    it.each([
      ['an unknown type', { type: 'weird', x: 0, y: 0, w: 1, h: 1 }],
      ['non-numeric coordinates', { type: 'rect', x: 'zero', y: 0, w: 1, h: 1 }],
      ['an unknown field', { type: 'rect', x: 0, y: 0, w: 1, h: 1, evil: 'yes' }],
      ['a nested shared type', { type: 'rect', x: 0, y: 0, w: 1, h: 1, fill: new Y.Map() }],
      ['a missing size', { type: 'rect', x: 0, y: 0 }],
    ])('rejects a new object with %s and the board stays exactly as it was', async (_label, fields) => {
      const board = await createBoard(rt.pool, fx);
      const owner = await join('owner', board);
      const keep = createObject(owner.doc, { type: 'sticky', x: 5, y: 6, text: 'valid and saved' });
      await waitUntil(() => owner.pendingIds.size === 0, { label: 'valid object acknowledged' });
      const rowsBefore = await countRows(rt.pool, board);
      const editor = await join('editor', board);
      editor.autoSend = false;
      const update = rawUpdate((doc) => doc.getMap('objects').set('bad', makeMap(fields)));
      editor.sendClientUpdate(update, 1);
      const denied = await editor.waitForText((m) => m.t === 'denied' && m.reason === 'invalid' && m.clientUpdateId === 1, 'denied invalid');
      expect(denied.detail).toBe('bad_update');
      expect(denied.objectIds).toEqual(['bad']);
      await sleep(100);
      expect(editor.acked.has(1)).toBe(false); // never reported as saved
      expect(await countRows(rt.pool, board)).toBe(rowsBefore); // nothing was written to MySQL
      expect((await serverObjects(board)).map((o) => o.id)).toEqual([keep]);
      expect(getObjects(owner.doc).has('bad')).toBe(false); // and nothing was broadcast
    });

    it('an invalid edit of an EXISTING object is rejected and the previously valid object stays intact', async () => {
      const board = await createBoard(rt.pool, fx);
      const owner = await join('owner', board);
      const id = createObject(owner.doc, { type: 'rect', x: 10, y: 20, w: 100, h: 50, text: 'keep me' });
      await waitUntil(() => owner.pendingIds.size === 0, { label: 'acknowledged' });
      const attacker = await join('editor', board);
      await waitUntil(() => getObjects(attacker.doc).has(id), { label: 'attacker has the object' });
      attacker.autoSend = false;
      const before = snapshotJson(owner.doc);
      for (const [n, change] of [
        [1, (m) => m.set('x', 'not a number')],
        [2, (m) => m.set('type', 'weird')],
        [3, (m) => m.set('w', Number.NaN)],
        [4, (m) => m.set('mystery', 1)],
        [5, (m) => m.delete('h')],
      ]) {
        const update = (() => {
          let u;
          const handler = (x) => (u = x);
          attacker.doc.on('update', handler);
          attacker.doc.transact(() => change(getObjects(attacker.doc).get(id)));
          attacker.doc.off('update', handler);
          return u;
        })();
        attacker.sendClientUpdate(update, n);
        await attacker.waitForText((m) => m.t === 'denied' && m.clientUpdateId === n, `denied ${n}`);
        await sleep(30);
        expect(snapshotJson(owner.doc)).toBe(before); // the other client never saw the bad state
        expect((await serverObjects(board))[0]).toMatchObject({ id, type: 'rect', x: 10, y: 20, w: 100, h: 50, text: 'keep me' });
        // the attacker's own document now diverges, so use a fresh client identity for the next probe
        attacker.doc = new Y.Doc();
        Y.applyUpdate(attacker.doc, Y.encodeStateAsUpdate(owner.doc), 'remote');
        attacker.doc.on('update', (u, origin) => origin !== 'remote' && void u);
      }
      expect(attacker.acked.size).toBe(0);
    });

    it('rejects a MIXED update atomically: the valid part is not applied either, and the sender is told', async () => {
      const board = await createBoard(rt.pool, fx);
      const editor = await join('editor', board);
      editor.autoSend = false;
      const update = rawUpdate((doc) => {
        const objects = doc.getMap('objects');
        doc.transact(() => {
          objects.set('good', makeMap({ type: 'rect', x: 1, y: 2, w: 3, h: 4 }));
          objects.set('bad', makeMap({ type: 'rect', x: 'zero', y: 0, w: 1, h: 1 }));
        });
      });
      editor.sendClientUpdate(update, 7);
      await editor.waitForText((m) => m.t === 'denied' && m.clientUpdateId === 7, 'denied');
      await sleep(100);
      expect(await serverObjects(board)).toEqual([]);
      expect(await countRows(rt.pool, board)).toBe(0);
      // the board is still fully usable afterwards: a later valid update from another client is accepted and acknowledged
      const other = await join('owner', board);
      const id = createObject(other.doc, { type: 'sticky', text: 'works after a rejection' });
      await waitUntil(() => other.pendingIds.size === 0, { label: 'later valid update acknowledged' });
      expect((await serverObjects(board)).map((o) => o.id)).toEqual([id]);
    });

    it('rejects updates that depend on a rejected one (a clock gap) instead of acknowledging data that never became visible', async () => {
      const board = await createBoard(rt.pool, fx);
      const editor = await join('editor', board);
      editor.autoSend = false;
      const client = new Y.Doc();
      const updates = [];
      client.on('update', (u) => updates.push(u));
      client.getMap('objects').set('bad', makeMap({ type: 'weird', x: 0, y: 0, w: 1, h: 1 }));
      const sticky = createObject(client, { type: 'sticky', text: 'after the bad one' });
      editor.sendClientUpdate(updates[0], 1);
      editor.sendClientUpdate(updates[1], 2);
      await editor.waitForText((m) => m.t === 'denied' && m.clientUpdateId === 2, 'second denied');
      expect(editor.texts.find((m) => m.t === 'denied' && m.clientUpdateId === 1)?.detail).toBe('bad_update');
      expect(editor.texts.find((m) => m.t === 'denied' && m.clientUpdateId === 2)?.detail).toBe('unresolved_dependency');
      await sleep(100);
      expect(editor.acked.size).toBe(0);
      expect(await serverObjects(board)).toEqual([]);
      expect(sticky).toBeTruthy();
    });

    it('a rejected update in the sync handshake is reported and not acknowledged as synchronised data', async () => {
      const board = await createBoard(rt.pool, fx);
      const doc = new Y.Doc();
      doc.getMap('objects').set('bad', makeMap({ type: 'weird', x: 0, y: 0, w: 1, h: 1 }));
      const c = await TestClient.open(rt.url, { doc });
      clients.push(c);
      await c.authenticate(fx.users.editor.token, board);
      await c.sync();
      expect(c.find((m) => m.t === 'denied' && m.reason === 'invalid')).toBeTruthy();
      await sleep(80);
      expect(await serverObjects(board)).toEqual([]);
    });

    it('rejects an update that creates an unknown root type before it touches the document', async () => {
      const board = await createBoard(rt.pool, fx);
      const editor = await join('editor', board);
      editor.autoSend = false;
      const logsBefore = await countRows(rt.pool, board);
      editor.sendClientUpdate(rawUpdate((doc) => doc.getMap('evil').set('payload', 'x'.repeat(100))), 5);
      await editor.waitForText((m) => m.t === 'denied' && m.clientUpdateId === 5, 'denied');
      await sleep(80);
      expect(await countRows(rt.pool, board)).toBe(logsBefore);
      expect([...(await docFromRows(rt.pool, board)).share.keys()]).toEqual([]);
    });

    it('survives garbage, truncated and empty payloads without disturbing a healthy client', async () => {
      const board = await createBoard(rt.pool, fx);
      const good = await join('owner', board);
      const bad = await join('editor', board);
      bad.autoSend = false;
      const id = createObject(good.doc, { type: 'sticky', text: 'healthy' });
      await waitUntil(() => good.pendingIds.size === 0, { label: 'healthy edit acknowledged' });
      for (const [i, payload] of [new Uint8Array([255, 255, 255, 255]), crypto.randomBytes(64), new Uint8Array([]), new Uint8Array([1, 2])].entries()) bad.sendClientUpdate(payload, 100 + i);
      await bad.waitForText((m) => m.t === 'denied' && m.clientUpdateId === 103, 'last garbage denied');
      expect(bad.closeInfo).toBeNull();
      expect(getObjects(good.doc).has(id)).toBe(true);
      expect(listObjects(good.doc)).toHaveLength(1);
      expect(bad.acked.size).toBe(0);
    });
  });

  describe('read-only clients on a board with history', () => {
    it('a viewer or commenter joins a board whose items were overwritten and deleted without being refused (the handshake reply carries only the delete set)', async () => {
      const board = await createBoard(rt.pool, fx);
      const owner = await join('owner', board);
      const keep = createObject(owner.doc, { type: 'rect', x: 1, y: 1, text: 'kept' });
      const gone = createObject(owner.doc, { type: 'sticky', text: 'to be deleted' });
      for (let i = 0; i < 5; i++) patchObject(owner.doc, keep, { x: 10 + i });
      updateText(owner.doc, keep, 'kept and edited');
      deleteObject(owner.doc, gone);
      await waitUntil(() => owner.pendingIds.size === 0, { label: 'history written' });
      for (const role of ['viewer', 'commenter']) {
        const c = await join(role, board);
        expect(c.texts.filter((m) => m.t === 'denied')).toEqual([]);
        expect(c.closeInfo).toBeNull();
        expect(getObjects(c.doc).has(keep)).toBe(true);
        expect(getObjects(c.doc).has(gone)).toBe(false);
        expect(listObjects(c.doc)[0].text).toBe('kept and edited');
      }
    });

    it('but real new content from a read-only client is still refused', async () => {
      const board = await createBoard(rt.pool, fx);
      const v = await join('viewer', board);
      v.autoSend = true;
      createObject(v.doc, { type: 'sticky', text: 'sneaky' });
      await v.waitForText((m) => m.t === 'denied' && m.reason === 'read_only', 'denied');
      await sleep(80);
      expect(await countRows(rt.pool, board)).toBe(0);
    });
  });

  describe('reconnecting with offline edits', () => {
    it('uploads edits made while offline, merges with what happened meanwhile, and everyone converges durably', async () => {
      const board = await createBoard(rt.pool, fx);
      const a = await join('editor', board);
      const b = await join('owner', board);
      const shared = createObject(a.doc, { type: 'sticky', x: 0, y: 0, text: 'meeting notes' });
      await waitUntil(() => getObjects(b.doc).has(shared) && a.pendingIds.size === 0, { label: 'shared note everywhere and acknowledged' });

      a.terminate(); // the network drops
      await a.waitClosed();
      // A keeps working offline (the changes exist only in A's document)...
      const offlineA = createObject(a.doc, { type: 'rect', x: 5, y: 5, text: 'made offline by A' });
      updateText(a.doc, shared, 'meeting notes (A edited offline)');
      patchObject(a.doc, shared, { x: 111 });
      // ...while B keeps working online.
      const onlineB = createObject(b.doc, { type: 'ellipse', x: 9, y: 9, text: 'made online by B' });
      patchObject(b.doc, shared, { y: 222 });
      await waitUntil(() => b.pendingIds.size === 0, { label: "B's edits acknowledged" });
      expect(getObjects(b.doc).has(offlineA)).toBe(false); // nothing of A's has reached anyone yet

      await a.reconnect(fx.users.editor.token, board);
      await waitUntil(() => a.pendingIds.size === 0, { label: 'reconnect acknowledged' });
      await waitUntil(() => getObjects(b.doc).has(offlineA) && getObjects(a.doc).has(onlineB), { label: 'both sides have both objects' });
      await waitUntil(() => snapshotJson(a.doc) === snapshotJson(b.doc), { label: 'identical documents' });

      const merged = listObjects(a.doc);
      expect(merged).toHaveLength(3);
      const note = merged.find((o) => o.id === shared);
      expect(note).toMatchObject({ x: 111, y: 222 }); // different fields: both changes kept
      expect(note.text).toBe('meeting notes (A edited offline)');
      expect(snapshotJson(await docFromRows(rt.pool, board))).toBe(snapshotJson(a.doc)); // and it is all in MySQL
    });

    it('reports durable synchronisation of offline edits: the handshake answers synced only after the commit', async () => {
      const board = await createBoard(rt.pool, fx);
      const a = await join('editor', board);
      a.terminate();
      await a.waitClosed();
      createObject(a.doc, { type: 'frame', text: 'offline frame' });
      const rowsBefore = await countRows(rt.pool, board);
      await a.reconnect(fx.users.editor.token, board); // resolves only after `synced`
      expect(await countRows(rt.pool, board)).toBeGreaterThan(rowsBefore);
      const synced = a.find((m) => m.t === 'synced');
      expect(synced.seq).toBeGreaterThanOrEqual(1);
    });

    it('a viewer that was demoted while offline cannot upload its offline edits when it returns', async () => {
      const board = await createBoard(rt.pool, fx);
      const user = await fx.mk('demoted');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'editor')", [board, user.id]);
      const c = await TestClient.join(rt.url, user.token, board);
      clients.push(c);
      c.terminate();
      await c.waitClosed();
      createObject(c.doc, { type: 'sticky', text: 'offline edit by a user who lost editor rights' });
      await rt.pool.query("UPDATE board_members SET role = 'viewer' WHERE board_id = ? AND user_id = ?", [board, user.id]);
      await c.reconnect(user.token, board);
      expect(c.find((m) => m.t === 'denied' && m.reason === 'read_only')).toBeTruthy();
      await sleep(80);
      expect(await countRows(rt.pool, board)).toBe(0);
      expect((await internalCall(rt, 'GET', `/internal/boards/${board}/objects`, { actor: fx.users.owner.id })).body.objects).toEqual([]);
    });
  });

  describe('twelve simultaneous clients', () => {
    it('converge to one identical board, in the browsers, on the server and in MySQL; read-only clients receive everything', async () => {
      const board = await createBoard(rt.pool, fx);
      const roles = [...Array(5).fill('owner'), ...Array(5).fill('editor'), 'commenter', 'viewer'];
      const all = [];
      for (const role of roles) all.push(await join(role, board));
      const writers = all.slice(0, 10);
      const readers = all.slice(10);

      const sharedId = createObject(writers[0].doc, { type: 'sticky', x: 0, y: 0, text: 'shared:' });
      await waitUntil(() => all.every((c) => getObjects(c.doc).has(sharedId)), { label: 'shared sticky everywhere' });

      await Promise.all(
        writers.map(async (c, i) => {
          for (let k = 0; k < 6; k++) {
            createObject(c.doc, { type: ['sticky', 'rect', 'ellipse', 'text', 'frame'][k % 5], x: i * 20 + k, y: k * 10, text: `c${i}-${k}` });
            if (k % 2) await sleep(2);
          }
          patchObject(c.doc, sharedId, i % 2 ? { x: i } : { y: i }); // conflicting writes to the same field
          updateText(c.doc, sharedId, `${c.doc.getMap('objects').get(sharedId).get('text').toString()}[${i}]`);
        }),
      );

      const expectedCount = 1 + 10 * 6;
      await waitUntil(() => all.every((c) => getObjects(c.doc).size === expectedCount), { timeout: 12000, label: `${expectedCount} objects on all 12 clients` });
      await waitUntil(() => writers.every((c) => c.pendingIds.size === 0), { timeout: 8000, label: 'every edit acknowledged' });
      await waitUntil(() => all.every((c) => snapshotJson(c.doc) === snapshotJson(all[0].doc)), { timeout: 8000, label: 'twelve identical documents' });

      const serverView = (await internalCall(rt, 'GET', `/internal/boards/${board}/objects`, { actor: fx.users.owner.id })).body.objects;
      expect(JSON.stringify(serverView)).toBe(snapshotJson(all[0].doc)); // server == every client
      const text = serverView.find((o) => o.id === sharedId).text;
      for (let i = 0; i < 10; i++) expect(text).toContain(`[${i}]`); // all ten concurrent text edits survived
      expect(snapshotJson(await docFromRows(rt.pool, board))).toBe(snapshotJson(all[0].doc)); // and MySQL replays to the same board
      expect(readers.every((c) => c.closeInfo === null)).toBe(true);
      expect(validateDocStructure(all[0].doc).ok).toBe(true);
      // the two read-only clients did not (and could not) change anything
      expect(readers.every((c) => c.acked.size === 0)).toBe(true);
    });
  });
});
