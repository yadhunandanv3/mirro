import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObject, getObjects, listObjects, patchObject, readObject } from '@mirro/shared/doc';
import { MirroProvider } from '../../client/src/realtime/MirroProvider.js';
import { HistoryManager } from '../../client/src/realtime/history.js';
import { MemoryOutbox } from '../../client/src/realtime/outbox.js';
import { localOrigin } from '../../client/src/realtime/origins.js';
import { cleanupTestData, dbAvailable } from '../helpers/api.js';
import { createBoard, createFixture, internalCall, sleep, startRealtime, tokenFor, waitUntil } from '../helpers/realtime.js';

const available = await dbAvailable();
if (!available) console.warn('[undo-sync.test] skipped: MySQL is not configured or not reachable.');

/** Undo and redo through the REAL provider, outbox and server: they are ordinary acknowledged, persisted edits. */
describe.skipIf(!available)('undo and redo are synchronised, durable and isolated', () => {
  let rt;
  let fx;
  const closers = [];

  beforeAll(async () => {
    rt = await startRealtime();
    fx = await createFixture(rt.pool);
  });
  afterEach(async () => {
    for (const c of closers.splice(0)) await c().catch(() => {});
  });
  afterAll(async () => {
    await rt.stop();
    await cleanupTestData(rt.pool);
    await rt.end();
  });

  async function session(boardId, user) {
    const doc = new Y.Doc();
    const outbox = new MemoryOutbox();
    const provider = new MirroProvider({ boardId, url: rt.url, doc, outbox, getToken: async () => tokenFor(user, 900), backoff: { min: 20, max: 100 } });
    await provider.init();
    const history = new HistoryManager(doc);
    closers.push(async () => {
      history.destroy();
      await provider.destroy();
    });
    provider.connect();
    await waitUntil(() => provider.getStatus().synced, { timeout: 6000, label: 'synced' });
    return { doc, provider, history, outbox };
  }
  const saved = (p) => waitUntil(() => p.getStatus().synced && p.getStatus().pending === 0, { timeout: 8000, label: 'saved' });
  const replay = async (boardId) => {
    const [rows] = await rt.pool.query('SELECT update_data FROM board_updates WHERE board_id = ? ORDER BY seq', [boardId]);
    const d = new Y.Doc();
    for (const r of rows) Y.applyUpdate(d, new Uint8Array(r.update_data));
    return d;
  };
  const rest = (board, method, path, body) => internalCall(rt, method, `/internal/boards/${board}/objects${path}`, { actor: fx.users.owner.id, body });

  it('undo and redo enter the outbox, are acknowledged and are what MySQL replays', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await session(board, fx.users.editor);
    const id = createObject(a.doc, { type: 'rect', x: 0, y: 0 }, { origin: localOrigin('create') });
    patchObject(a.doc, id, { x: 300, y: 200 }, { origin: localOrigin('move') });
    await saved(a.provider);
    expect((await replay(board)).getMap('objects').get(id).get('x')).toBe(300);

    a.history.undo();
    expect(a.provider.getStatus().pending).toBe(1); // the undo is queued like any edit
    await saved(a.provider);
    expect(readObject(await replay(board), id)).toMatchObject({ x: 0, y: 0 }); // and persisted
    a.history.redo();
    await saved(a.provider);
    expect(readObject(await replay(board), id)).toMatchObject({ x: 300, y: 200 });
    a.history.undo();
    a.history.undo(); // undo the creation too
    await saved(a.provider);
    expect(listObjects(await replay(board))).toEqual([]);
  });

  it('two browsers: A undoes, B sees it, B\'s own objects and text are untouched, and the REST view agrees', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await session(board, fx.users.editor);
    const b = await session(board, fx.users.owner);
    const rect = createObject(a.doc, { type: 'rect', x: 0, y: 0, text: 'A' }, { origin: localOrigin('create') });
    await waitUntil(() => getObjects(b.doc).has(rect));
    const sticky = createObject(b.doc, { type: 'sticky', x: 300, y: 0, text: 'B note' }, { origin: localOrigin('create') });
    await waitUntil(() => getObjects(a.doc).has(sticky));
    patchObject(a.doc, rect, { x: 150, y: 90 }, { origin: localOrigin('move') });
    patchObject(b.doc, sticky, { fill: '#BFDBFE' }, { origin: localOrigin('format') });
    await waitUntil(() => readObject(b.doc, rect).x === 150 && readObject(a.doc, sticky).fill === '#BFDBFE');

    a.history.undo();
    await Promise.all([saved(a.provider), saved(b.provider)]);
    await waitUntil(() => readObject(b.doc, rect).x === 0, { label: 'B sees the undo' });
    for (const d of [a.doc, b.doc]) {
      expect(readObject(d, rect)).toMatchObject({ x: 0, y: 0 });
      expect(readObject(d, sticky)).toMatchObject({ text: 'B note', fill: '#BFDBFE', x: 300 });
    }
    const viaRest = (await rest(board, 'GET', '')).body.objects;
    expect(JSON.stringify(viaRest)).toBe(JSON.stringify(listObjects(a.doc)));
    expect(JSON.stringify(viaRest)).toBe(JSON.stringify(listObjects(b.doc)));
    expect(JSON.stringify(listObjects(await replay(board)))).toBe(JSON.stringify(viaRest));
    expect(b.history.getSnapshot().undoDepth).toBe(2); // B's history holds only B's own steps
    expect(a.history.getSnapshot().undoDepth).toBe(1); // A's create (the move was undone)
  });

  it('REST (evaluation) edits are never part of anybody\'s undo history and survive an undo', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await session(board, fx.users.editor);
    const id = createObject(a.doc, { type: 'sticky', x: 0, y: 0, text: 'mine' }, { origin: localOrigin('create') });
    await saved(a.provider);
    expect((await rest(board, 'PATCH', `/${id}`, { text: 'changed over REST', y: 77 })).status).toBe(200);
    const made = (await rest(board, 'POST', '', { type: 'ellipse', text: 'created over REST' })).body.id;
    await waitUntil(() => readObject(a.doc, id).text === 'changed over REST' && getObjects(a.doc).has(made));
    expect(a.history.getSnapshot().undoDepth).toBe(1); // only my creation
    a.history.undo(); // removes MY sticky...
    await saved(a.provider);
    expect(readObject(a.doc, made)).toMatchObject({ text: 'created over REST' }); // ...and nothing of the REST work
    const objects = (await rest(board, 'GET', '')).body.objects;
    expect(objects.map((o) => o.id)).toEqual([made]);
  });

  it('after a reconnect, undo and redo still work and are synchronised', async () => {
    const board = await createBoard(rt.pool, fx);
    const a = await session(board, fx.users.editor);
    const id = createObject(a.doc, { type: 'rect', x: 0, y: 0 }, { origin: localOrigin('create') });
    await saved(a.provider);
    a.provider.disconnect();
    patchObject(a.doc, id, { x: 40 }, { origin: localOrigin('move') }); // offline
    a.provider.connect();
    await saved(a.provider);
    expect(readObject(await replay(board), id).x).toBe(40);
    expect(a.history.getSnapshot().undoDepth).toBe(2); // the reconnect itself added nothing to the history
    a.history.undo();
    await saved(a.provider);
    expect(readObject(await replay(board), id).x).toBe(0);
    a.provider.disconnect();
    a.history.redo(); // redo while offline
    a.provider.connect();
    await saved(a.provider);
    expect(readObject(await replay(board), id).x).toBe(40);
    await sleep(50);
  });

  it('what arrives from the server (including the whole board at connect) never creates undo steps', async () => {
    const board = await createBoard(rt.pool, fx);
    const owner = await session(board, fx.users.owner);
    for (let i = 0; i < 5; i++) createObject(owner.doc, { type: 'rect', x: i }, { origin: localOrigin('create') });
    await saved(owner.provider);
    const late = await session(board, fx.users.editor);
    await waitUntil(() => getObjects(late.doc).size === 5);
    expect(late.history.getSnapshot().canUndo).toBe(false);
    expect(late.history.undo()).toBe(false);
    expect(getObjects(late.doc).size).toBe(5);
  });
});
