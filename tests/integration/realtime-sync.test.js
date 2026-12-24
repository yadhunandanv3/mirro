import crypto from 'node:crypto';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObject, deleteObject, getObjects, listObjects, patchObject, readObject, snapshotJson } from '@mirro/shared/doc';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { TestClient, countRows, createBoard, createFixture, listSeqs, sleep, startRealtime, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[realtime-sync.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('realtime synchronisation', () => {
  let rt;
  let fx;
  const clients = [];
  const join = async (role, boardId = fx.boardId, server = rt) => {
    const c = await TestClient.join(server.url, fx.users[role].token, boardId);
    clients.push(c);
    return c;
  };
  const same = (a, b) => snapshotJson(a.doc) === snapshotJson(b.doc);

  beforeAll(async () => {
    rt = await startRealtime();
    fx = await createFixture(rt.pool);
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });
  afterAll(async () => {
    await rt.stop();
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  describe('convergence', () => {
    it('two editors see each other\'s objects and end up with identical documents', async () => {
      const board = await createBoard(rt.pool, fx);
      const a = await join('editor', board);
      const b = await join('owner', board);
      const idA = createObject(a.doc, { type: 'sticky', x: 1, y: 1, text: 'from A' });
      const idB = createObject(b.doc, { type: 'rect', x: 2, y: 2, text: 'from B' });
      await waitUntil(() => getObjects(a.doc).has(idB) && getObjects(b.doc).has(idA), { label: 'both objects everywhere' });
      expect(same(a, b)).toBe(true);
      expect(listObjects(a.doc).map((o) => o.text).sort()).toEqual(['from A', 'from B']);
    });

    it('a client that joins later receives the whole existing board during the handshake', async () => {
      const board = await createBoard(rt.pool, fx);
      const first = await join('editor', board);
      await first.editAndAck(() => {
        for (let i = 0; i < 20; i++) createObject(first.doc, { type: 'sticky', x: i, y: i, text: `n${i}` });
      });
      const late = await join('viewer', board);
      expect(getObjects(late.doc).size).toBe(20);
      expect(same(first, late)).toBe(true);
    });

    it('a viewer and a commenter receive live updates', async () => {
      const board = await createBoard(rt.pool, fx);
      const editor = await join('editor', board);
      const viewer = await join('viewer', board);
      const commenter = await join('commenter', board);
      const id = createObject(editor.doc, { type: 'frame', text: 'Live' });
      await waitUntil(() => getObjects(viewer.doc).has(id) && getObjects(commenter.doc).has(id), { label: 'live delivery to readers' });
      patchObject(editor.doc, id, { x: 42 });
      await waitUntil(() => readObject(viewer.doc, id).x === 42, { label: 'live patch' });
    });

    it('concurrent edits to the same text merge and concurrent field changes are both kept', async () => {
      const board = await createBoard(rt.pool, fx);
      const a = await join('editor', board);
      const b = await join('owner', board);
      const id = createObject(a.doc, { type: 'sticky', text: 'hello world' });
      await waitUntil(() => getObjects(b.doc).has(id), { label: 'object on B' });
      patchObject(a.doc, id, { text: 'hello brave world' });
      getObjects(b.doc).get(id).get('text').insert(0, '>> ');
      patchObject(b.doc, id, { fill: '#ff0' });
      await waitUntil(() => readObject(a.doc, id).text === '>> hello brave world' && readObject(b.doc, id).text === '>> hello brave world', { label: 'merged text' });
      await waitUntil(() => readObject(a.doc, id).fill === '#ff0', { label: 'fill reached A' });
      expect(same(a, b)).toBe(true);
    });

    it('edit versus delete converges to the delete, on every client and on the server', async () => {
      const board = await createBoard(rt.pool, fx);
      const a = await join('editor', board);
      const b = await join('owner', board);
      const id = createObject(a.doc, { type: 'sticky', text: 'x' });
      await waitUntil(() => getObjects(b.doc).has(id), { label: 'object on B' });
      deleteObject(a.doc, id);
      patchObject(b.doc, id, { x: 500 });
      await waitUntil(() => !getObjects(a.doc).has(id) && !getObjects(b.doc).has(id), { label: 'delete wins' });
      const late = await join('viewer', board);
      expect(getObjects(late.doc).has(id)).toBe(false);
    });

    it('many editors working at once converge to the same board and every edit is durable', async () => {
      const board = await createBoard(rt.pool, fx);
      const editors = [];
      for (let i = 0; i < 6; i++) editors.push(await join(i % 2 ? 'editor' : 'owner', board));
      await Promise.all(
        editors.map(async (c, i) => {
          for (let k = 0; k < 8; k++) {
            createObject(c.doc, { type: 'sticky', x: i * 100 + k, y: k, text: `u${i}-${k}` });
            if (k % 3 === 0) await sleep(5);
          }
        }),
      );
      await waitUntil(() => editors.every((c) => getObjects(c.doc).size === 48), { timeout: 8000, label: '48 objects on all 6 clients' });
      expect(editors.every((c) => same(c, editors[0]))).toBe(true);
      await waitUntil(() => editors.every((c) => c.pendingIds.size === 0), { label: 'every edit acknowledged' });
      const viewer = await join('viewer', board);
      expect(same(viewer, editors[0])).toBe(true);
    });
  });

  describe('duplicate and retried updates', () => {
    it('applying the same client update twice changes nothing, persists one row, and is acknowledged both times', async () => {
      const board = await createBoard(rt.pool, fx);
      const c = await join('editor', board);
      const forger = new Y.Doc();
      let update;
      forger.on('update', (u) => (update = u));
      createObject(forger, { type: 'sticky', text: 'once' });
      c.autoSend = false;
      c.sendClientUpdate(update, 7);
      await waitUntil(() => c.acked.has(7), { label: 'first ack' });
      const rowsAfterFirst = await countRows(rt.pool, board);
      c.acked.delete(7);
      c.sendClientUpdate(update, 7); // an exact retry (for example after a reconnect)
      c.sendClientUpdate(update, 8); // the same content under a new id
      await waitUntil(() => c.acked.has(7) && c.acked.has(8), { label: 'acks for the retries' });
      expect(await countRows(rt.pool, board)).toBe(rowsAfterFirst); // no duplicate rows
      const room = rt.registry.get(board);
      expect(getObjects(room.doc).size).toBe(1); // no duplicate object
    });

    it('an update that is still waiting to be committed is NOT acknowledged early when it is sent again', async () => {
      const slow = await startRealtime({ flaky: true, env: { REALTIME_FLUSH_MS: '5' } });
      try {
        slow.db.delayMs = 200;
        const board = await createBoard(slow.pool, fx);
        const c = await TestClient.join(slow.url, fx.users.editor.token, board);
        clients.push(c);
        const forger = new Y.Doc();
        let update;
        forger.on('update', (u) => (update = u));
        createObject(forger, { type: 'rect' });
        c.autoSend = false;
        c.sendClientUpdate(update, 1);
        await sleep(60); // the commit (200 ms) is now in flight
        c.sendClientUpdate(update, 2); // duplicate of data that is not yet durable
        await sleep(60);
        expect(c.acked.size).toBe(0); // neither is acknowledged before the commit
        await waitUntil(() => c.acked.has(1) && c.acked.has(2), { label: 'both acked after commit' });
        expect(await countRows(slow.pool, board)).toBe(1);
        expect(c.ackSeq.get(1)).toBe(c.ackSeq.get(2));
      } finally {
        await slow.stop();
        await slow.end();
      }
    });
  });

  describe('single-flight rooms over real connections', () => {
    it('many simultaneous connections to a cold board share one room and one document', async () => {
      const board = await createBoard(rt.pool, fx);
      const before = rt.registry.stats.loads;
      const joined = await Promise.all(Array.from({ length: 12 }, (_, i) => TestClient.join(rt.url, fx.users[i % 2 ? 'editor' : 'viewer'].token, board)));
      clients.push(...joined);
      expect(rt.registry.stats.loads - before).toBe(1);
      expect(rt.registry.size).toBeGreaterThanOrEqual(1);
      const room = rt.registry.get(board);
      expect(room.conns.size).toBe(12);
      const id = createObject(joined[1].doc, { type: 'sticky', text: 'shared' });
      await waitUntil(() => joined.every((c) => getObjects(c.doc).has(id)), { label: 'all 12 see it' });
    });

    it('keeps boards separate: edits on one board never reach another', async () => {
      const b1 = await createBoard(rt.pool, fx);
      const b2 = await createBoard(rt.pool, fx);
      const a = await join('editor', b1);
      const other = await join('editor', b2);
      createObject(a.doc, { type: 'sticky', text: 'only on b1' });
      await waitUntil(() => countRows(rt.pool, b1).then((n) => n >= 1), { label: 'b1 persisted' });
      await sleep(100);
      expect(getObjects(other.doc).size).toBe(0);
      expect(await countRows(rt.pool, b2)).toBe(0);
    });
  });

  describe('awareness (presence)', () => {
    it('shares cursors between clients with the identity stamped by the server', async () => {
      const board = await createBoard(rt.pool, fx);
      const a = await join('editor', board);
      const v = await join('viewer', board); // viewers may share presence
      a.awareness.setLocalState({ user: { id: 'forged', name: 'Forged Name' }, cursor: { x: 10, y: 20 } });
      await waitUntil(() => v.awareness.getStates().get(a.doc.clientID), { label: 'presence arrives' });
      const state = v.awareness.getStates().get(a.doc.clientID);
      expect(state.cursor).toEqual({ x: 10, y: 20 });
      expect(state.user).toEqual({ id: fx.users.editor.id, name: 'Test editor', color: '#4F46E5', role: 'editor' }); // Phase 5: the server also states the connection's role
      v.awareness.setLocalState({ cursor: { x: 1, y: 2 } });
      await waitUntil(() => a.awareness.getStates().get(v.doc.clientID), { label: 'viewer presence arrives' });
    });

    it('sends the current presence to a client that joins later, and removes it when the client leaves', async () => {
      const board = await createBoard(rt.pool, fx);
      const a = await join('editor', board);
      a.awareness.setLocalState({ cursor: { x: 5, y: 5 } });
      await waitUntil(() => rt.registry.get(board).awareness.getStates().has(a.doc.clientID), { label: 'server has it' });
      const late = await join('viewer', board);
      await waitUntil(() => late.awareness.getStates().has(a.doc.clientID), { label: 'late joiner sees presence' });
      await a.close();
      await waitUntil(() => !late.awareness.getStates().has(a.doc.clientID), { label: 'presence removed on disconnect' });
      expect(rt.registry.get(board).awarenessOwners.size).toBe(0);
    });

    it('refuses to let a client speak for another client id', async () => {
      const board = await createBoard(rt.pool, fx);
      const a = await join('editor', board);
      const mallory = await join('viewer', board);
      a.awareness.setLocalState({ cursor: { x: 1, y: 1 } });
      await waitUntil(() => mallory.awareness.getStates().has(a.doc.clientID), { label: 'A is visible' });
      // Mallory sends an update claiming A's client id.
      const spoof = new Y.Doc();
      spoof.clientID = a.doc.clientID;
      const { Awareness, encodeAwarenessUpdate } = await import('y-protocols/awareness');
      const fake = new Awareness(spoof);
      fake.setLocalState({ cursor: { x: 999, y: 999 } });
      fake.meta.get(spoof.clientID).clock = 50;
      mallory.sendBinary(1, encodeAwarenessUpdate(fake, [spoof.clientID]));
      await mallory.waitForText((m) => m.t === 'denied' && m.reason === 'invalid');
      expect(rt.registry.get(board).awareness.getStates().get(a.doc.clientID).cursor).toEqual({ x: 1, y: 1 });
      fake.destroy();
    });
  });

  describe('permission changes while connected', () => {
    it('a role downgrade reaches the connection (role message) and its writes are then refused', async () => {
      const u = await fx.mk('downgrade');
      await rt.pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')", [fx.workspaceId, u.id]);
      const board = await createBoard(rt.pool, fx);
      const c = await TestClient.join(rt.url, u.token, board);
      clients.push(c);
      await c.editAndAck(() => createObject(c.doc, { type: 'sticky', text: 'allowed while editor' }));
      await rt.pool.query("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, u.id]);
      await c.waitForText((m) => m.t === 'role' && m.role === 'viewer', 'role downgrade message'); // arrives via the periodic sweep
      const rows = await countRows(rt.pool, board);
      createObject(c.doc, { type: 'sticky', text: 'after downgrade' });
      await c.waitForText((m) => m.t === 'denied' && m.reason === 'read_only', 'denial');
      await sleep(80);
      expect(await countRows(rt.pool, board)).toBe(rows);
      expect(rt.registry.get(board).readyConnections.length).toBeGreaterThan(0);
    });

    it('removing access closes the connection with 4403 and later connection attempts fail', async () => {
      const u = await fx.mk('revokedaccess');
      await rt.pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')", [fx.workspaceId, u.id]);
      const c = await TestClient.join(rt.url, u.token, fx.boardId);
      clients.push(c);
      await rt.pool.query('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [fx.workspaceId, u.id]);
      expect((await c.waitClosed()).code).toBe(4403);
      const again = await TestClient.open(rt.url);
      clients.push(again);
      await expect(again.authenticate(u.token, fx.boardId)).rejects.toMatchObject({ close: { code: 4403 } });
    });

    it('ending the session (logout) closes the connection with 4401', async () => {
      const u = await fx.mk('loggedout');
      await rt.pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'viewer')", [fx.workspaceId, u.id]);
      const c = await TestClient.join(rt.url, u.token, fx.boardId);
      clients.push(c);
      await rt.pool.query('UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?', [u.sid]);
      expect((await c.waitClosed()).code).toBe(4401);
    });

    it('a deleted board closes its connections with 4404', async () => {
      const board = await createBoard(rt.pool, fx);
      const c = await join('viewer', board);
      await rt.pool.query('UPDATE boards SET deleted_at = UTC_TIMESTAMP(3) WHERE id = ?', [board]);
      expect((await c.waitClosed()).code).toBe(4404);
    });

    it('re-verifies the role on the very next write when the verified role is stale (no waiting for the sweep)', async () => {
      const strict = await startRealtime({ env: { REALTIME_ROLE_FRESH_MS: '0', REALTIME_ROLE_SWEEP_MS: '600000' } });
      try {
        const u = await fx.mk('stale');
        await strict.pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')", [fx.workspaceId, u.id]);
        const board = await createBoard(strict.pool, fx);
        const c = await TestClient.join(strict.url, u.token, board);
        clients.push(c);
        await c.editAndAck(() => createObject(c.doc, { type: 'rect' }));
        await strict.pool.query("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = ? AND user_id = ?", [fx.workspaceId, u.id]);
        const rows = await countRows(strict.pool, board);
        createObject(c.doc, { type: 'rect', text: 'must be refused' });
        await c.waitForText((m) => m.t === 'denied' && m.reason === 'read_only', 'immediate denial');
        expect(c.texts.find((m) => m.t === 'role')).toMatchObject({ role: 'viewer' });
        expect(await countRows(strict.pool, board)).toBe(rows);
      } finally {
        await strict.stop();
        await strict.end();
      }
    });

    it('a failed role re-check (database error) ends the connection instead of guessing', async () => {
      const strict = await startRealtime({ flaky: true, env: { REALTIME_ROLE_FRESH_MS: '0', REALTIME_ROLE_SWEEP_MS: '600000' } });
      try {
        const board = await createBoard(strict.pool, fx);
        const c = await TestClient.join(strict.url, fx.users.editor.token, board);
        clients.push(c);
        // break every query the role check makes
        strict.db.execute = async () => {
          throw Object.assign(new Error('database down'), { code: 'ECONNREFUSED' });
        };
        createObject(c.doc, { type: 'rect' });
        expect((await c.waitClosed()).code).toBe(4500);
        expect(c.texts.some((m) => m.t === 'ack')).toBe(false);
        // the client still has its edit and would re-send it after reconnecting
        expect(getObjects(c.doc).size).toBe(1);
      } finally {
        await strict.stop().catch(() => {});
        await strict.end();
      }
    });
  });

  describe('ordering', () => {
    it('handles one connection\'s messages strictly in order even when authorisation awaits the database', async () => {
      const strict = await startRealtime({ env: { REALTIME_ROLE_FRESH_MS: '0', REALTIME_ROLE_SWEEP_MS: '600000' } });
      try {
        const board = await createBoard(strict.pool, fx);
        const c = await TestClient.join(strict.url, fx.users.editor.token, board);
        clients.push(c);
        const id = createObject(c.doc, { type: 'sticky', text: '' });
        for (let i = 1; i <= 15; i++) patchObject(c.doc, id, { text: 'x'.repeat(i) });
        await waitUntil(() => c.pendingIds.size === 0, { label: 'all acknowledged' });
        const room = strict.registry.get(board);
        expect(readObject(room.doc, id).text).toBe('x'.repeat(15));
        expect(await listSeqs(strict.pool, board)).toEqual(expect.arrayContaining([1]));
        expect(crypto.randomUUID()).toBeTruthy();
      } finally {
        await strict.stop();
        await strict.end();
      }
    });
  });
});
