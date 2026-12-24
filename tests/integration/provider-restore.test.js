import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObject, getObjects, listObjects, patchObject } from '@mirro/shared/doc';
import { MirroProvider } from '../../client/src/realtime/MirroProvider.js';
import { MemoryOutbox } from '../../client/src/realtime/outbox.js';
import { localOrigin } from '../../client/src/realtime/origins.js';
import { cleanupTestData, dbAvailable, startApi } from '../helpers/api.js';
import { createBoard, createFixture, internalCall, startRealtime, tokenFor, waitUntil } from '../helpers/realtime.js';
import { addObject } from '../helpers/ai.js';

const available = await dbAvailable();
if (!available) console.warn('[provider-restore.test] skipped: MySQL is not configured or not reachable.');

/**
 * Phase 7C offline policy, with the REAL browser provider and the REAL server. IndexedDB is replaced by the in-memory outbox (the
 * browser storage itself is covered by Playwright). Scenario: user A restores a version while user B is offline with pending edits.
 */
describe.skipIf(!available)('offline clients across a restore (policy)', () => {
  let rt;
  let api;
  let fx;
  const toClose = [];
  const FAST = { backoff: { min: 20, max: 100 }, reauthMinMs: 30 };
  const owner = () => fx.users.owner.id;

  beforeAll(async () => {
    rt = await startRealtime();
    api = await startApi({ env: { REALTIME_INTERNAL_URL: rt.httpUrl } });
    fx = await createFixture(rt.pool);
  });
  afterEach(async () => {
    for (const x of toClose.splice(0)) await x().catch(() => {});
  });
  afterAll(async () => {
    await api.close();
    await rt.stop().catch(() => {});
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  async function makeProvider(boardId, { doc = new Y.Doc(), outbox = new MemoryOutbox(), user = fx.users.editor, start = true } = {}) {
    const provider = new MirroProvider({ boardId, url: rt.url, doc, outbox, role: null, getToken: async () => tokenFor(user, 900), ...FAST });
    await provider.init();
    toClose.push(() => provider.destroy());
    if (start) provider.connect();
    return { provider, doc, outbox };
  }
  const synced = (p) => waitUntil(() => p.getStatus().synced && p.getStatus().conn === 'connected', { timeout: 6000, label: 'synced' });
  const saved = (p) => waitUntil(() => p.getStatus().synced && p.getStatus().pending === 0, { timeout: 6000, label: 'acknowledged' });
  const restore = async (boardId, versionId) => (await internalCall(rt, 'POST', `/internal/boards/${boardId}/versions/${versionId}/restore`, { actor: owner() })).body;
  const saveVersion = async (boardId, name) => (await internalCall(rt, 'POST', `/internal/boards/${boardId}/versions`, { actor: owner(), body: { name } })).body.id;

  it('38. two users edit offline and both sets of edits merge after reconnecting', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await makeProvider(board, { user: fx.users.owner });
    const b = await makeProvider(board, { user: fx.users.editor });
    await Promise.all([synced(a.provider), synced(b.provider)]);
    a.provider.disconnect();
    b.provider.disconnect();
    const ia = createObject(a.doc, { type: 'sticky', text: 'from A, offline', x: 1 }, { origin: localOrigin('create') });
    const ib = createObject(b.doc, { type: 'rect', text: 'from B, offline', x: 2 }, { origin: localOrigin('create') });
    expect(a.provider.getStatus().pending).toBe(1);
    a.provider.connect();
    b.provider.connect();
    await Promise.all([saved(a.provider), saved(b.provider)]);
    await waitUntil(() => getObjects(a.doc).has(ib) && getObjects(b.doc).has(ia), { label: 'both edits merged' });
    expect(listObjects(a.doc).map((o) => o.text).sort()).toEqual(['from A, offline', 'from B, offline']);
  });

  it('39. an offline create merges with an online edit of another object', async () => {
    const board = await createBoard(rt.pool, fx);
    const seed = await addObject(rt, board, owner(), { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'seed' });
    const b = await makeProvider(board);
    await synced(b.provider);
    b.provider.disconnect();
    const made = createObject(b.doc, { type: 'sticky', text: 'offline create' }, { origin: localOrigin('create') });
    await internalCall(rt, 'PATCH', `/internal/boards/${board}/objects/${seed.id}`, { actor: owner(), body: { text: 'online edit' } });
    b.provider.connect();
    await saved(b.provider);
    await waitUntil(() => getObjects(b.doc).get(seed.id).get('text').toString() === 'online edit', { label: 'online edit arrived' });
    expect(getObjects(b.doc).has(made)).toBe(true);
    expect((await internalCall(rt, 'GET', `/internal/boards/${board}/objects`, { actor: owner() })).body.objects).toHaveLength(2);
  });

  it('40-41. pending offline edits across a restore: nothing is lost silently, the missed message is not needed, a recovery copy is kept', async () => {
    const board = await createBoard(rt.pool, fx);
    const keep = await addObject(rt, board, owner(), { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'kept' });
    const gone = await addObject(rt, board, owner(), { type: 'sticky', x: 200, y: 0, w: 100, h: 100, text: 'to be deleted' });
    const outbox = new MemoryOutbox();
    const b = await makeProvider(board, { outbox });
    await synced(b.provider);
    expect(b.provider.getStatus().recovery).toBe(null);
    expect(await outbox.getMeta('restoreGeneration')).toBe(0);
    b.provider.disconnect(); // B is offline from here and never receives the "restored" message
    // offline: B edits an existing object, edits an object that will be deleted, and creates a new one
    patchObject(b.doc, keep.id, { text: 'B edited this offline' }, { origin: localOrigin('edit') });
    patchObject(b.doc, gone.id, { x: 999 }, { origin: localOrigin('edit') });
    const fresh = createObject(b.doc, { type: 'sticky', text: 'B created this offline' }, { origin: localOrigin('create') });
    expect(b.provider.getStatus().pending).toBe(3);

    // meanwhile A deletes an object, saves a version, wrecks the board and restores the version
    await internalCall(rt, 'DELETE', `/internal/boards/${board}/objects/${gone.id}`, { actor: owner() });
    const v = await saveVersion(board, 'after the deletion');
    await internalCall(rt, 'PATCH', `/internal/boards/${board}/objects/${keep.id}`, { actor: owner(), body: { text: 'A changed it later' } });
    const res = await restore(board, v);
    expect(res.generation).toBe(1);

    b.provider.connect();
    await saved(b.provider);
    const status = b.provider.getStatus();
    expect(status.restoreGeneration).toBe(1);
    // B was told durably (through the handshake): a recovery copy of its three unsynced changes exists
    expect(status.recovery).toMatchObject({ count: 3, fromGeneration: 0, toGeneration: 1 });
    const recovery = await b.provider.getRecovery();
    expect(recovery.objects.map((o) => o.text).sort()).toEqual(['B created this offline', 'B edited this offline', 'to be deleted']);
    expect(recovery.objects.find((o) => o.id === gone.id).x).toBe(999); // B's version of the object the restore removed
    // the merge itself is safe: the deleted object does NOT come back, B's new object is kept
    const board2 = (await internalCall(rt, 'GET', `/internal/boards/${board}/objects`, { actor: owner() })).body.objects;
    expect(board2.find((o) => o.id === gone.id)).toBeUndefined();
    expect(board2.find((o) => o.id === fresh).text).toBe('B created this offline');
    expect(getObjects(b.doc).has(gone.id)).toBe(false);
    // dismissing the notice removes the recovery copy
    await b.provider.dismissRecovery();
    expect(b.provider.getStatus().recovery).toBe(null);
    expect(await b.provider.getRecovery()).toBe(null);
  });

  it('42. a browser reload after a restore: the stored generation survives the reload and a device without pending work just syncs', async () => {
    const board = await createBoard(rt.pool, fx);
    await addObject(rt, board, owner(), { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'one' });
    const v = await saveVersion(board, 'v');
    const outbox = new MemoryOutbox();
    const first = await makeProvider(board, { outbox });
    await synced(first.provider);
    await first.provider.destroy(); // the tab closes
    await addObject(rt, board, owner(), { type: 'sticky', x: 300, y: 0, w: 100, h: 100, text: 'two' });
    await restore(board, v);
    const reloaded = await makeProvider(board, { outbox, doc: new Y.Doc() }); // same storage, fresh document: a reload
    await synced(reloaded.provider);
    expect(reloaded.provider.getStatus()).toMatchObject({ restoreGeneration: 1, recovery: null });
    expect(await outbox.getMeta('restoreGeneration')).toBe(1);
    expect(listObjects(reloaded.doc).map((o) => o.text)).toEqual(['one']);
  });

  it('a client that is online during a restore gets the informational message AND the right state, and its own history is told to reset', async () => {
    const board = await createBoard(rt.pool, fx);
    await addObject(rt, board, owner(), { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'one' });
    const v = await saveVersion(board, 'v');
    const b = await makeProvider(board);
    await synced(b.provider);
    const events = [];
    b.provider.on('restored', (e) => events.push(e));
    await addObject(rt, board, owner(), { type: 'sticky', x: 300, y: 0, w: 100, h: 100, text: 'two' });
    await waitUntil(() => getObjects(b.doc).size === 2, { label: 'two objects' });
    await restore(board, v);
    await waitUntil(() => getObjects(b.doc).size === 1, { label: 'restored state arrived' });
    await waitUntil(() => events.length === 1, { label: 'restored event' });
    expect(events[0]).toMatchObject({ generation: 1, whileAway: false, recovered: false });
    expect(b.provider.getStatus().restoreGeneration).toBe(1);
  });
});
