import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createObject, getObjects, patchObject } from '@mirro/shared/doc';
import { HistoryManager } from '../../client/src/realtime/history.js';
import { localOrigin } from '../../client/src/realtime/origins.js';

const make = (handler) => {
  const doc = new Y.Doc();
  getObjects(doc);
  const h = new HistoryManager(doc);
  const calls = [];
  const notices = [];
  h.aiHandler = async (direction, jobId) => {
    calls.push([direction, jobId]);
    return handler ? handler(direction, jobId, calls.length) : { ok: true };
  };
  h.onNotice = (m) => notices.push(m);
  return { doc, h, calls, notices };
};
const edit = (doc, fn, action = 'edit') => fn(localOrigin(action));
const x = (doc, id) => getObjects(doc).get(id).get('x');

/** Phase 7D: Ctrl+Z and Ctrl+Shift+Z over the user's own edits AND their own finished AI operations, in chronological order. */
describe('AI operations in the undo history', () => {
  it('44-46. undo walks back through edit, AI operation, edit in reverse order and redo walks forward again', async () => {
    const { doc, h, calls } = make();
    const sticky = createObject(doc, { type: 'sticky', x: 0 }, { origin: localOrigin('create') }); // 1. user creates a sticky
    h.recordAi('job-1'); // 2. user generates an AI diagram (a remote update on the board, an entry in the history)
    const rect = createObject(doc, { type: 'rect', x: 10 }, { origin: localOrigin('create') });
    edit(doc, (o) => patchObject(doc, rect, { x: 500 }, { origin: o }), 'drag'); // 3. user moves a rectangle

    expect(h.getSnapshot()).toMatchObject({ canUndo: true, undoDepth: 4 });
    expect(h.undo()).toBe(true); // first undo: the move
    expect(x(doc, rect)).toBe(10);
    expect(calls).toEqual([]);
    expect(h.undo()).toBe(true); // second: the rect creation (a local step)
    expect(getObjects(doc).has(rect)).toBe(false);
    const third = h.undo(); // third: the AI diagram: a promise (the server does it)
    expect(third).toBeInstanceOf(Promise);
    expect(await third).toBe(true);
    expect(calls).toEqual([['undo', 'job-1']]);
    expect(h.undo()).toBe(true); // fourth: the sticky creation
    expect(getObjects(doc).has(sticky)).toBe(false);
    expect(h.getSnapshot()).toMatchObject({ canUndo: false, canRedo: true });

    // redo in the reverse sequence
    expect(h.redo()).toBe(true);
    expect(getObjects(doc).has(sticky)).toBe(true);
    expect(await h.redo()).toBe(true); // the AI operation again
    expect(calls).toEqual([['undo', 'job-1'], ['redo', 'job-1']]);
    expect(h.redo()).toBe(true);
    expect(getObjects(doc).has(rect)).toBe(true);
    expect(h.redo()).toBe(true);
    expect(x(doc, rect)).toBe(500);
    expect(h.getSnapshot().canRedo).toBe(false);
  });

  it('a new edit after an AI undo ends the redo chain, including the AI step', async () => {
    const { doc, h } = make();
    h.recordAi('job-1');
    await h.undo();
    expect(h.getSnapshot().canRedo).toBe(true);
    createObject(doc, { type: 'sticky' }, { origin: localOrigin('create') });
    expect(h.getSnapshot().canRedo).toBe(false);
  });

  it('prevents double undo: while an AI step is in flight, keyboard repeat does nothing', async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { h, calls } = make(async () => {
      await gate;
      return { ok: true };
    });
    h.recordAi('job-1');
    h.recordAi('job-2');
    const first = h.undo();
    expect(h.getSnapshot()).toMatchObject({ pending: true, canUndo: false });
    expect(h.undo()).toBe(false); // repeated Ctrl+Z
    expect(h.undo()).toBe(false);
    expect(h.redo()).toBe(false);
    release();
    await first;
    expect(calls).toEqual([['undo', 'job-2']]); // exactly one request
    expect(h.getSnapshot()).toMatchObject({ pending: false, canUndo: true, undoDepth: 1 });
  });

  it('47. when another editor already undid the AI operation the step is consumed and the user is told', async () => {
    const { h, notices } = make(async () => ({ ok: true, idempotent: true }));
    h.recordAi('job-1');
    expect(await h.undo()).toBe(true);
    expect(notices).toEqual(['Already undone by someone else']);
    expect(h.getSnapshot()).toMatchObject({ canUndo: false, canRedo: true });
  });

  it('48. skipped changes (later human edits) are reported, never forced', async () => {
    const { h, notices } = make(async () => ({ ok: true, skipped: [{ id: 'a' }, { id: 'b' }] }));
    h.recordAi('job-1');
    await h.undo();
    expect(notices[0]).toMatch(/2 changes were skipped to protect later edits/);
  });

  it('a failed request keeps the step when the failure may be temporary, and drops it when it can never work', async () => {
    const results = [{ ok: false, error: 'network down' }, { ok: false, permanent: true, error: 'stale after restore' }, { ok: true }];
    const { doc, h, calls, notices } = make((_d, _j, n) => results[n - 1]);
    createObject(doc, { type: 'sticky' }, { origin: localOrigin('create') });
    h.recordAi('job-1');
    expect(await h.undo()).toBe(false); // temporary: still there
    expect(h.getSnapshot()).toMatchObject({ undoDepth: 2, pending: false });
    expect(await h.undo()).toBe(false); // permanent: removed, so the NEXT Ctrl+Z reaches the older step
    expect(h.getSnapshot()).toMatchObject({ undoDepth: 1 });
    expect(h.undo()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(notices).toEqual(['network down', 'stale after restore']);
  });

  it('syncAi follows the server: an explicit Undo AI button moves the step to redo, a restore removes it', async () => {
    const { h, calls } = make();
    h.recordAi('job-1');
    h.syncAi('job-1', { state: 'undone', stale: false }); // somebody pressed "Undo AI" in the panel
    expect(h.getSnapshot()).toMatchObject({ canUndo: false, canRedo: true });
    h.syncAi('job-1', { state: 'applied', stale: false }); // "Redo AI"
    expect(h.getSnapshot()).toMatchObject({ canUndo: true, canRedo: false });
    h.syncAi('job-1', { state: 'applied', stale: true }); // a version was restored afterwards
    expect(h.getSnapshot()).toMatchObject({ canUndo: false, canRedo: false });
    expect(calls).toEqual([]);
  });

  it('clear() forgets every step (permission loss, restore); recording the same job twice is ignored', () => {
    const { doc, h } = make();
    createObject(doc, { type: 'sticky' }, { origin: localOrigin('create') });
    h.recordAi('job-1');
    h.recordAi('job-1');
    expect(h.getSnapshot().undoDepth).toBe(2);
    h.clear();
    expect(h.getSnapshot()).toMatchObject({ canUndo: false, canRedo: false, undoDepth: 0 });
  });

  it('remote writes (another user, the AI itself) are never recorded as the user\'s steps', () => {
    const { doc, h } = make();
    const other = new Y.Doc();
    createObject(other, { type: 'rect' });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other), { type: 'remote' });
    expect(h.getSnapshot().canUndo).toBe(false);
  });
});
