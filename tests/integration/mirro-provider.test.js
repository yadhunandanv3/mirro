import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObject, getObjects, listObjects, patchObject, snapshotJson, updateText } from '@mirro/shared/doc';
import { MirroProvider } from '../../client/src/realtime/MirroProvider.js';
import { MemoryOutbox } from '../../client/src/realtime/outbox.js';
import { localOrigin } from '../../client/src/realtime/origins.js';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { TestClient, countRows, createBoard, createFixture, internalCall, sleep, startRealtime, tokenFor, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[mirro-provider.test] skipped: MySQL is not configured or not reachable.');

/**
 * The REAL browser provider (client/src/realtime/MirroProvider.js) against the REAL realtime server and mirro_test_db.
 * Only the storage is in memory (IndexedDB does not exist in Node); the browser-side storage is covered by Playwright.
 */
describe.skipIf(!available)('MirroProvider against the real realtime service', () => {
  let rt;
  let fx;
  const toClose = [];
  const FAST = { backoff: { min: 20, max: 100 }, reauthMinMs: 30 };

  beforeAll(async () => {
    rt = await startRealtime();
    fx = await createFixture(rt.pool);
  });
  afterEach(async () => {
    for (const x of toClose.splice(0)) await x().catch(() => {});
  });
  afterAll(async () => {
    await rt.stop().catch(() => {});
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  /** A provider as the browser builds it: its own document, an outbox, and a token source. */
  async function makeProvider(boardId, { user = fx.users.editor, doc = new Y.Doc(), outbox = new MemoryOutbox(), url = rt.url, getToken, role = null, start = true, extra = {} } = {}) {
    const tokens = { calls: 0, forced: 0 };
    const provider = new MirroProvider({
      boardId,
      url,
      doc,
      outbox,
      role,
      getToken:
        getToken ??
        (async ({ force }) => {
          tokens.calls++;
          if (force) tokens.forced++;
          return tokenFor(user, 900);
        }),
      ...FAST,
      ...extra,
    });
    await provider.init();
    toClose.push(() => provider.destroy());
    if (start) provider.connect();
    return { provider, doc, outbox, tokens };
  }
  const synced = (p) => waitUntil(() => p.getStatus().synced && p.getStatus().conn === 'connected', { timeout: 6000, label: 'provider synced' });
  const saved = (p) => waitUntil(() => p.getStatus().synced && p.getStatus().pending === 0, { timeout: 6000, label: 'everything acknowledged' });
  const rowsReplay = async (boardId) => {
    const [rows] = await rt.pool.query('SELECT update_data FROM board_updates WHERE board_id = ? ORDER BY seq', [boardId]);
    const d = new Y.Doc();
    for (const r of rows) Y.applyUpdate(d, new Uint8Array(r.update_data));
    return d;
  };

  it('connects, authenticates, synchronises, and a local edit stays pending until the durable acknowledgement', async () => {
    const board = await createBoard(rt.pool, fx);
    const { provider, doc } = await makeProvider(board, { start: false });
    expect(provider.getStatus().conn).toBe('idle');
    provider.connect();
    await synced(provider);
    expect(provider.getStatus().role).toBe('editor');
    const id = createObject(doc, { type: 'sticky', x: 4, y: 5, text: 'hello' }, { origin: localOrigin('create') });
    expect(provider.getStatus().pending).toBe(1); // nothing is "saved" just because the socket is open
    await saved(provider);
    expect(provider.getStatus().pending).toBe(0);
    expect((await rowsReplay(board)).getMap('objects').has(id)).toBe(true); // really in MySQL
  });

  it('a remote edit reaches the other provider and is never sent back (no echo loop, nothing pending)', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await makeProvider(board, { user: fx.users.owner });
    const b = await makeProvider(board, { user: fx.users.editor });
    await Promise.all([synced(a.provider), synced(b.provider)]);
    const id = createObject(a.doc, { type: 'rect', x: 1, y: 2 }, { origin: localOrigin('create') });
    await waitUntil(() => getObjects(b.doc).has(id), { label: 'b receives the rectangle' });
    // b receives the update as soon as the server has applied it, which is BEFORE the MySQL commit. Wait until a's create is acknowledged
    // (committed), then take the baseline, so a slow commit can never land between the baseline and the final count.
    await saved(a.provider);
    await sleep(150);
    expect(b.provider.getStatus().pending).toBe(0); // applying a remote update did not create outbox entries
    expect((await b.outbox.list()).length).toBe(0);
    const rows = await countRows(rt.pool, board);
    patchObject(b.doc, id, { x: 99 }, { origin: localOrigin('move') });
    await saved(b.provider);
    await waitUntil(() => getObjects(a.doc).get(id).get('x') === 99, { label: 'a receives the move' });
    await sleep(100);
    expect(await countRows(rt.pool, board)).toBeLessThanOrEqual(rows + 1); // exactly one write for the move, no echo
  });

  it('offline edits are uploaded by the handshake, confirmed by `synced`, and everyone converges', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await makeProvider(board, { user: fx.users.owner });
    const b = await makeProvider(board, { user: fx.users.editor });
    await Promise.all([synced(a.provider), synced(b.provider)]);
    const shared = createObject(a.doc, { type: 'sticky', text: 'notes' }, { origin: localOrigin('create') });
    await waitUntil(() => getObjects(b.doc).has(shared));
    await saved(a.provider);

    b.provider.disconnect(); // B goes offline
    expect(b.provider.getStatus().conn).toBe('idle');
    const offlineId = createObject(b.doc, { type: 'rect', x: 7, y: 7 }, { origin: localOrigin('create') });
    updateText(b.doc, shared, 'notes (B offline)', { origin: localOrigin('text') });
    expect(b.provider.getStatus().pending).toBe(2);
    createObject(a.doc, { type: 'ellipse', x: 1, y: 1 }, { origin: localOrigin('create') }); // meanwhile A keeps working
    await saved(a.provider);

    b.provider.connect();
    await saved(b.provider);
    expect(b.provider.getStatus().pending).toBe(0);
    await waitUntil(() => getObjects(a.doc).has(offlineId) && getObjects(a.doc).size === 3 && getObjects(b.doc).size === 3, { label: 'both have three objects' });
    await waitUntil(() => snapshotJson(a.doc) === snapshotJson(b.doc));
    expect(snapshotJson(await rowsReplay(board))).toBe(snapshotJson(a.doc));
    expect(listObjects(a.doc).find((o) => o.id === shared).text).toBe('notes (B offline)');
  });

  it('pending changes survive a "page reload": same outbox, rebuilt document, no duplicate objects, ids never reused', async () => {
    const board = await createBoard(rt.pool, fx);
    const outbox = new MemoryOutbox();
    const first = await makeProvider(board, { outbox, start: false });
    const id1 = createObject(first.doc, { type: 'sticky', text: 'typed while offline' }, { origin: localOrigin('create') });
    const id2 = createObject(first.doc, { type: 'rect' }, { origin: localOrigin('create') });
    expect(first.provider.getStatus().pending).toBe(2);
    await first.provider.flushIo();
    const idsBefore = (await outbox.list()).map((e) => e.id);
    expect(idsBefore).toHaveLength(2);
    const localState = Y.encodeStateAsUpdate(first.doc); // what y-indexeddb would have stored
    await first.provider.destroy(); // the tab is closed

    const doc = new Y.Doc();
    Y.applyUpdate(doc, localState, 'hydrate');
    const second = await makeProvider(board, { outbox, doc, start: false, extra: { ignoreOrigins: ['hydrate'] } });
    expect(second.provider.getStatus().pending).toBe(2); // still waiting for confirmation after the reload
    second.provider.connect();
    await saved(second.provider);
    expect(second.provider.getStatus().pending).toBe(0);
    expect((await outbox.list()).length).toBe(0);
    const server = (await internalCall(rt, 'GET', `/internal/boards/${board}/objects`, { actor: fx.users.owner.id })).body.objects;
    expect(server.map((o) => o.id).sort()).toEqual([id1, id2].sort()); // each exactly once
    const fresh = createObject(second.doc, { type: 'frame' }, { origin: localOrigin('create') });
    expect(fresh).toBeTruthy();
    await saved(second.provider);
    const allIds = [...idsBefore];
    const e = await second.outbox.reserveIds(1);
    expect(e).toBeGreaterThan(Math.max(...allIds)); // a later session never reuses an id
  });

  it('two tabs of the same user get disjoint update ids', async () => {
    const outbox = new MemoryOutbox();
    const board = await createBoard(rt.pool, fx);
    const t1 = await makeProvider(board, { outbox, start: false });
    const t2 = await makeProvider(board, { outbox, start: false });
    createObject(t1.doc, { type: 'rect' }, { origin: localOrigin('a') });
    createObject(t2.doc, { type: 'rect' }, { origin: localOrigin('b') });
    await Promise.all([t1.provider.flushIo(), t2.provider.flushIo()]);
    const ids = (await outbox.list()).map((x) => x.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('handles an ack that confirms several update ids at once', async () => {
    const board = await createBoard(rt.pool, fx);
    const { provider, doc } = await makeProvider(board);
    await synced(provider);
    for (let i = 0; i < 12; i++) createObject(doc, { type: 'rect', x: i }, { origin: localOrigin('burst') });
    expect(provider.getStatus().pending).toBe(12);
    await saved(provider);
    expect(getObjects(doc).size).toBe(12);
  });

  it('connect() called repeatedly opens only one connection', async () => {
    const board = await createBoard(rt.pool, fx);
    const { provider } = await makeProvider(board, { start: false });
    provider.connect();
    provider.connect();
    provider.connect();
    await synced(provider);
    provider.connect();
    await sleep(100);
    expect(rt.server.registry.rooms.get(board)?.conns.size).toBe(1);
  });

  it('destroy() closes the socket, stops timers and removes every listener', async () => {
    const board = await createBoard(rt.pool, fx);
    const { provider, doc } = await makeProvider(board);
    await synced(provider);
    await provider.destroy();
    await waitUntil(() => (rt.server.registry.rooms.get(board)?.conns.size ?? 0) === 0, { label: 'server saw the close' });
    expect(doc._observers.get('update')?.size ?? 0).toBe(0);
    expect(provider.getStatus().conn).toBe('closed');
    createObject(doc, { type: 'rect' }, { origin: localOrigin('after') }); // must not throw or queue
    expect(provider.getStatus().pending).toBe(0);
  });

  it('refreshes the token over the open connection (reauth) and keeps working', async () => {
    const board = await createBoard(rt.pool, fx);
    const { provider, doc, tokens } = await makeProvider(board);
    await synced(provider);
    const before = provider.getStatus().expiresAt;
    await provider.reauthenticate();
    await waitUntil(() => provider.getStatus().expiresAt !== before || tokens.forced > 0, { label: 'reauthed' });
    await sleep(50);
    expect(tokens.forced).toBeGreaterThanOrEqual(1);
    expect(provider.getStatus().conn).toBe('connected');
    createObject(doc, { type: 'rect' }, { origin: localOrigin('after reauth') });
    await saved(provider);
  });

  it('reconnects with bounded back-off after the server goes away, then resynchronises and confirms pending work', async () => {
    const board = await createBoard(rt.pool, fx);
    const rt2 = await startRealtime();
    const url = rt2.url;
    const { provider, doc } = await makeProvider(board, { url });
    await synced(provider);
    createObject(doc, { type: 'sticky', text: 'before the outage' }, { origin: localOrigin('create') });
    await saved(provider);
    await rt2.stop();
    await waitUntil(() => provider.getStatus().conn === 'reconnecting' && provider.getStatus().attempt >= 2, { label: 'retrying', timeout: 6000 });
    createObject(doc, { type: 'rect', text: 'during the outage' }, { origin: localOrigin('create') });
    expect(provider.getStatus().pending).toBe(1);
    expect(provider.getStatus().synced).toBe(false);
    const rt3 = await startRealtime({ port: rt2.port });
    try {
      await saved(provider);
      expect(provider.getStatus().attempt).toBe(0);
      expect(getObjects((await rowsReplay(board))).size).toBe(2);
    } finally {
      await rt3.stop();
      await rt3.end();
      await rt2.end();
    }
  });

  describe('permission and session events', () => {
    it('a role downgrade is reported live; later local edits are not sent but kept as rejected', async () => {
      const board = await createBoard(rt.pool, fx);
      const user = await fx.mk('downgrade');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'editor')", [board, user.id]);
      const { provider, doc, outbox } = await makeProvider(board, { user });
      await synced(provider);
      const events = [];
      provider.on('rejected', (e) => events.push(e));
      provider.on('reset-required', () => events.push('reset'));
      await rt.pool.query("UPDATE board_members SET role = 'viewer' WHERE board_id = ? AND user_id = ?", [board, user.id]);
      await rt.server.refreshUser(user.id);
      await waitUntil(() => provider.getStatus().role === 'viewer', { label: 'role message' });
      const rows = await countRows(rt.pool, board);
      createObject(doc, { type: 'rect' }, { origin: localOrigin('create') });
      expect(events.some((e) => e.reason === 'read_only')).toBe(true);
      expect(events).toContain('reset');
      expect(provider.getStatus().pending).toBe(0);
      expect(provider.getStatus().rejected).toBe(1);
      await provider.flushIo();
      expect((await outbox.list())[0].status).toBe('rejected'); // kept, not destroyed
      await sleep(150);
      expect(await countRows(rt.pool, board)).toBe(rows); // never sent
    });

    it('a write the server refuses (demoted while the edit was in flight) is rejected, never reported as saved, and not retried', async () => {
      // A server that re-checks the role on every write (freshness 1 ms) and has no periodic sweep, so only the write itself can notice.
      const strict = await startRealtime({ env: { REALTIME_ROLE_FRESH_MS: '1', REALTIME_ROLE_SWEEP_MS: '600000' } });
      toClose.push(async () => {
        await strict.stop();
        await strict.end();
      });
      const board = await createBoard(rt.pool, fx);
      const user = await fx.mk('inflight');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'editor')", [board, user.id]);
      const { provider, doc, outbox } = await makeProvider(board, { user, url: strict.url });
      await synced(provider);
      let resets = 0;
      provider.on('reset-required', () => resets++);
      await rt.pool.query("UPDATE board_members SET role = 'viewer' WHERE board_id = ? AND user_id = ?", [board, user.id]); // the client has not been told yet
      createObject(doc, { type: 'rect' }, { origin: localOrigin('create') });
      await waitUntil(() => resets === 1, { label: 'denied by the server' });
      expect(provider.getStatus().pending).toBe(0);
      await provider.flushIo();
      expect((await outbox.list()).every((e) => e.status === 'rejected')).toBe(true);
      await sleep(300);
      expect(resets).toBe(1);
      expect(provider.getStatus().conn).toBe('idle'); // it does not reconnect and resend by itself
    });

    it('offline edits by someone who lost write access while away are refused in the handshake, kept as rejected, and reported', async () => {
      const board = await createBoard(rt.pool, fx);
      const user = await fx.mk('awaydemoted');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'editor')", [board, user.id]);
      const { provider, doc, outbox } = await makeProvider(board, { user });
      await synced(provider);
      const events = [];
      provider.on('rejected', (e) => events.push(e));
      provider.on('reset-required', () => events.push({ reset: true }));
      provider.disconnect(); // goes offline
      createObject(doc, { type: 'sticky', text: 'written while offline' }, { origin: localOrigin('create') });
      expect(provider.getStatus().pending).toBe(1);
      await rt.pool.query("UPDATE board_members SET role = 'viewer' WHERE board_id = ? AND user_id = ?", [board, user.id]); // demoted while away
      provider.connect();
      await waitUntil(() => events.some((e) => e.reset), { label: 'handshake refused' });
      expect(events.find((e) => e.reason)).toMatchObject({ reason: 'read_only', count: 1 });
      expect(provider.getStatus().pending).toBe(0);
      expect(provider.getStatus().rejected).toBe(1);
      expect(provider.getStatus().role).toBe('viewer');
      await provider.flushIo();
      const [entry] = await outbox.list();
      expect(entry.status).toBe('rejected'); // kept, not silently destroyed
      expect(entry.update.length).toBeGreaterThan(0);
      await sleep(200);
      expect(await countRows(rt.pool, board)).toBe(0); // never reached the board
      await provider.discardRejected();
      expect((await outbox.list()).length).toBe(0);
    });

    it('an update the server judges invalid is rejected once and never retried endlessly', async () => {
      const board = await createBoard(rt.pool, fx);
      const { provider, doc, outbox } = await makeProvider(board);
      await synced(provider);
      let resets = 0;
      const rejected = [];
      provider.on('reset-required', () => resets++);
      provider.on('rejected', (e) => rejected.push(e));
      const bad = new Y.Map();
      bad.set('type', 'weird');
      doc.getMap('objects').set('bad', bad); // a buggy client writing straight into the document
      await waitUntil(() => resets === 1, { label: 'rejected by the server' });
      expect(rejected[0]).toMatchObject({ reason: 'invalid' });
      expect(provider.getStatus().pending).toBe(0);
      await provider.flushIo();
      expect((await outbox.list())[0].status).toBe('rejected');
      await sleep(300);
      expect(resets).toBe(1);
      expect(await countRows(rt.pool, board)).toBe(0);
    });

    it('removing the member stops reconnecting: 4403 is permanent', async () => {
      const board = await createBoard(rt.pool, fx);
      const user = await fx.mk('removed');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'viewer')", [board, user.id]);
      const { provider } = await makeProvider(board, { user });
      await synced(provider);
      await rt.pool.query('DELETE FROM board_members WHERE board_id = ? AND user_id = ?', [board, user.id]);
      await rt.server.refreshUser(user.id);
      await waitUntil(() => provider.getStatus().fatal === 'forbidden', { label: 'forbidden' });
      await sleep(250);
      expect(provider.getStatus().conn).toBe('failed');
      expect(provider.getStatus().attempt).toBe(0); // no reconnect attempts were made
    });

    it('a deleted board is permanent too (4404)', async () => {
      const board = await createBoard(rt.pool, fx);
      const { provider } = await makeProvider(board);
      await synced(provider);
      await rt.pool.query('UPDATE boards SET deleted_at = UTC_TIMESTAMP(3) WHERE id = ?', [board]);
      await rt.server.refreshBoard(board);
      await waitUntil(() => provider.getStatus().fatal === 'not_found', { label: 'not found' });
    });

    it('an ended session (logout) is permanent: one refresh is tried, then it stops', async () => {
      const board = await createBoard(rt.pool, fx);
      const user = await fx.mk('logout');
      await rt.pool.query("INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, 'viewer')", [board, user.id]);
      const calls = { forced: 0 };
      const { provider } = await makeProvider(board, {
        user,
        getToken: async ({ force }) => {
          if (force) {
            calls.forced++;
            return null; // the refresh cookie no longer works
          }
          return tokenFor(user, 900);
        },
      });
      await synced(provider);
      await rt.pool.query('UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?', [user.sid]);
      await rt.server.refreshUser(user.id);
      await waitUntil(() => provider.getStatus().fatal === 'session_expired', { label: 'session expired' });
      await sleep(250);
      expect(calls.forced).toBeLessThanOrEqual(1);
      expect(provider.getStatus().conn).toBe('failed');
    });

    it('a bad token gets one forced refresh and then stops (no authentication loop)', async () => {
      const board = await createBoard(rt.pool, fx);
      const calls = { total: 0 };
      const { provider } = await makeProvider(board, {
        getToken: async () => {
          calls.total++;
          return 'not-a-valid-token';
        },
      });
      await waitUntil(() => provider.getStatus().fatal === 'session_expired', { label: 'gave up', timeout: 6000 });
      await sleep(300);
      expect(calls.total).toBeLessThanOrEqual(3);
    });

    it('a token source with no session at all is fatal immediately', async () => {
      const board = await createBoard(rt.pool, fx);
      const { provider } = await makeProvider(board, { getToken: async () => null });
      await waitUntil(() => provider.getStatus().fatal === 'session_expired');
    });
  });

  it('presence: collaborators appear in awareness and disappear on disconnect', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await makeProvider(board, { user: fx.users.owner });
    const b = await makeProvider(board, { user: fx.users.editor });
    await Promise.all([synced(a.provider), synced(b.provider)]);
    await waitUntil(() => [...a.provider.awareness.getStates().values()].some((s) => s.user?.id === fx.users.editor.id), { label: 'a sees b' });
    await b.provider.destroy();
    await waitUntil(() => ![...a.provider.awareness.getStates().values()].some((s) => s.user?.id === fx.users.editor.id), { label: 'b removed' });
  });

  it('interoperates with the plain protocol client used by the backend tests', async () => {
    const board = await createBoard(rt.pool, fx);
    const { provider, doc } = await makeProvider(board, { user: fx.users.owner });
    const plain = await TestClient.join(rt.url, fx.users.editor.token, board);
    await synced(provider);
    const id = createObject(doc, { type: 'sticky', text: 'from the browser provider' }, { origin: localOrigin('create') });
    await waitUntil(() => getObjects(plain.doc).has(id));
    const id2 = createObject(plain.doc, { type: 'rect' });
    await waitUntil(() => getObjects(doc).has(id2));
    await plain.close();
  });
});
