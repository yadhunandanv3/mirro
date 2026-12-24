import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createObject, getObjects, listObjects, patchObject, readObject, updateText, deleteObject } from '@mirro/shared/doc';
import { HistoryManager } from '../../client/src/realtime/history.js';
import { REMOTE_ORIGIN, localOrigin } from '../../client/src/realtime/origins.js';
import { BoardView } from '../../client/src/canvas/boardView.js';
import { containsPoint, dragBox, handlePoints, idsInBox, minSizeOf, normBox, pickObjectAt, resizeBox } from '../../client/src/canvas/geometry.js';
import { copyObjects, duplicateObjects, pasteObjects } from '../../client/src/canvas/clipboard.js';
import { arrange, createThrottledWriter, moveMany, removeObjects, setStyle } from '../../client/src/canvas/operations.js';

const sync = (a, b) => {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)), REMOTE_ORIGIN);
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)), REMOTE_ORIGIN);
};
const make = () => {
  const doc = new Y.Doc();
  getObjects(doc);
  return { doc, h: new HistoryManager(doc) };
};

describe('per-user undo and redo', () => {
  it('records only the user\'s own edits: remote, REST-like, hydration and unlabelled transactions are never undoable', () => {
    const { doc, h } = make();
    const remote = new Y.Doc();
    createObject(remote, { type: 'rect', x: 1 });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote), REMOTE_ORIGIN); // another user's work arriving
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(new Y.Doc()), { type: 'hydrate' });
    doc.transact(() => getObjects(doc).set('plain', new Y.Map()), 'some-other-origin');
    expect(h.getSnapshot().canUndo).toBe(false);
    expect(h.undo()).toBe(false);
    expect(getObjects(doc).size).toBe(2); // the remote object and the plain map: both still there
    createObject(doc, { type: 'sticky' }, { origin: localOrigin('create') });
    expect(h.getSnapshot().undoDepth).toBe(1);
  });

  it('one gesture is one undo step, however long it takes and however many transactions it has', async () => {
    const { doc, h } = make();
    const id = createObject(doc, { type: 'rect', x: 0, y: 0 }, { origin: localOrigin('create') });
    const drag = localOrigin('drag');
    for (let i = 1; i <= 25; i++) {
      patchObject(doc, id, { x: i * 10, y: i }, { origin: drag });
      if (i % 5 === 0) await new Promise((r) => setTimeout(r, 30)); // pauses inside a gesture do not split it
    }
    expect(h.getSnapshot().undoDepth).toBe(2); // create + drag
    h.undo();
    expect(readObject(doc, id)).toMatchObject({ x: 0, y: 0 });
    h.undo();
    expect(readObject(doc, id)).toBeNull();
    expect(h.getSnapshot().canUndo).toBe(false);
    h.redo();
    h.redo();
    expect(readObject(doc, id)).toMatchObject({ x: 250, y: 25 });
  });

  it('two separate actions never merge, even when they happen in the same millisecond', () => {
    const { doc, h } = make();
    const id = createObject(doc, { type: 'rect', x: 0 }, { origin: localOrigin('create') });
    patchObject(doc, id, { x: 1 }, { origin: localOrigin('move') });
    patchObject(doc, id, { x: 2 }, { origin: localOrigin('move') });
    patchObject(doc, id, { fill: '#BBF7D0' }, { origin: localOrigin('format') });
    expect(h.getSnapshot().undoDepth).toBe(4);
    expect(h.peekUndoLabel()).toBe('format');
    h.undo();
    expect(readObject(doc, id)).toMatchObject({ x: 2 });
    expect(readObject(doc, id).fill).toBeUndefined();
    h.undo();
    expect(readObject(doc, id).x).toBe(1);
  });

  it('undo and redo work for creation, deletion, formatting and text; deletion undo restores the object with its text', () => {
    const { doc, h } = make();
    const id = createObject(doc, { type: 'sticky', x: 5, y: 6, text: 'keep my words' }, { origin: localOrigin('create') });
    setStyle(doc, [id], { fill: '#DDD6FE' });
    removeObjects(doc, [id]);
    expect(readObject(doc, id)).toBeNull();
    h.undo(); // un-delete
    expect(readObject(doc, id)).toMatchObject({ x: 5, y: 6, text: 'keep my words', fill: '#DDD6FE' });
    h.undo(); // un-format
    expect(readObject(doc, id).fill).toBeUndefined();
    h.redo();
    expect(readObject(doc, id).fill).toBe('#DDD6FE');
    h.undo();
    h.undo(); // un-create
    expect(readObject(doc, id)).toBeNull();
    h.redo();
    expect(readObject(doc, id)).toMatchObject({ text: 'keep my words' });
  });

  it('a multi-object move, a multi-delete and a paste are each one step', () => {
    const { doc, h } = make();
    const ids = [1, 2, 3].map((i) => createObject(doc, { type: 'rect', x: i * 100, y: 0 }, { origin: localOrigin('create') }));
    h.clear();
    moveMany(doc, ids.map((id, i) => ({ id, x: i * 100 + 50, y: 50 })), localOrigin('drag'));
    expect(h.getSnapshot().undoDepth).toBe(1);
    h.undo();
    expect(ids.map((id) => readObject(doc, id).x)).toEqual([100, 200, 300]);
    removeObjects(doc, ids);
    expect(h.getSnapshot().undoDepth).toBe(1);
    h.undo();
    expect(listObjects(doc)).toHaveLength(3);
    copyObjects(doc, 'b', ids);
    const pasted = pasteObjects(doc);
    expect(pasted).toHaveLength(3);
    expect(h.peekUndoLabel()).toBe('paste');
    h.undo();
    expect(listObjects(doc)).toHaveLength(3);
    arrange(doc, [ids[0]], 'front');
    h.undo();
    expect(readObject(doc, ids[0]).z).toBeLessThan(readObject(doc, ids[2]).z);
  });

  it('a new edit after an undo clears the redo history', () => {
    const { doc, h } = make();
    const id = createObject(doc, { type: 'rect' }, { origin: localOrigin('create') });
    patchObject(doc, id, { x: 9 }, { origin: localOrigin('move') });
    h.undo();
    expect(h.getSnapshot().canRedo).toBe(true);
    patchObject(doc, id, { y: 4 }, { origin: localOrigin('move') });
    expect(h.getSnapshot().canRedo).toBe(false);
  });

  it('typing is grouped by the origin group, and undoing it removes only that user\'s text', () => {
    const { doc, h } = make();
    const id = createObject(doc, { type: 'sticky', text: '' }, { origin: localOrigin('create') });
    const burst1 = localOrigin('edit-text');
    updateText(doc, id, 'hel', { origin: burst1 });
    updateText(doc, id, 'hello', { origin: burst1 });
    updateText(doc, id, 'hello world', { origin: localOrigin('edit-text') });
    h.undo();
    expect(readObject(doc, id).text).toBe('hello');
    h.undo();
    expect(readObject(doc, id).text).toBe('');
  });

  it('undo does NOT disturb other people: the critical collaborative scenario', () => {
    const a = make();
    const bDoc = new Y.Doc();
    getObjects(bDoc);
    const rect = createObject(a.doc, { type: 'rect', x: 0, y: 0, text: 'A' }, { origin: localOrigin('create') });
    sync(a.doc, bDoc);
    const stickyB = createObject(bDoc, { type: 'sticky', x: 300, y: 0, text: 'B says hi' }, { origin: localOrigin('create') });
    sync(a.doc, bDoc);
    patchObject(a.doc, rect, { x: 120, y: 80 }, { origin: localOrigin('move') });
    updateText(bDoc, stickyB, 'B changed this', { origin: localOrigin('edit-text') });
    sync(a.doc, bDoc);

    a.h.undo(); // A undoes ITS last step: the move
    sync(a.doc, bDoc);
    expect(readObject(a.doc, rect)).toMatchObject({ x: 0, y: 0 }); // back where it was
    for (const d of [a.doc, bDoc]) {
      expect(readObject(d, stickyB)).toMatchObject({ text: 'B changed this', x: 300 }); // B's object and text untouched
      expect(readObject(d, rect)).toMatchObject({ x: 0, y: 0 });
      expect(listObjects(d).map((o) => o.id).sort()).toEqual([rect, stickyB].sort());
    }
    expect(JSON.stringify(listObjects(a.doc))).toBe(JSON.stringify(listObjects(bDoc))); // converged
  });

  it('A moves, B recolours, A undoes: B\'s colour stays (different properties of one object)', () => {
    const a = make();
    const bDoc = new Y.Doc();
    getObjects(bDoc);
    const id = createObject(a.doc, { type: 'rect', x: 0, y: 0 }, { origin: localOrigin('create') });
    sync(a.doc, bDoc);
    a.h.clear();
    patchObject(a.doc, id, { x: 200, y: 100 }, { origin: localOrigin('move') });
    patchObject(bDoc, id, { fill: '#FBCFE8' }, { origin: localOrigin('format') });
    sync(a.doc, bDoc);
    a.h.undo();
    sync(a.doc, bDoc);
    for (const d of [a.doc, bDoc]) expect(readObject(d, id)).toMatchObject({ x: 0, y: 0, fill: '#FBCFE8' });
  });

  it('redo after a concurrent remote edit keeps the remote edit', () => {
    const a = make();
    const bDoc = new Y.Doc();
    getObjects(bDoc);
    const id = createObject(a.doc, { type: 'sticky', x: 0, text: 'one' }, { origin: localOrigin('create') });
    sync(a.doc, bDoc);
    a.h.clear();
    patchObject(a.doc, id, { x: 50 }, { origin: localOrigin('move') });
    sync(a.doc, bDoc);
    a.h.undo();
    updateText(bDoc, id, 'one edited by B', { origin: localOrigin('edit-text') });
    sync(a.doc, bDoc);
    a.h.redo();
    sync(a.doc, bDoc);
    for (const d of [a.doc, bDoc]) expect(readObject(d, id)).toMatchObject({ x: 50, text: 'one edited by B' });
  });

  it('undoing a move of an object someone else deleted is a harmless no-op', () => {
    const a = make();
    const bDoc = new Y.Doc();
    getObjects(bDoc);
    const id = createObject(a.doc, { type: 'rect', x: 0 }, { origin: localOrigin('create') });
    sync(a.doc, bDoc);
    a.h.clear();
    patchObject(a.doc, id, { x: 70 }, { origin: localOrigin('move') });
    deleteObject(bDoc, id, { origin: localOrigin('delete') });
    sync(a.doc, bDoc);
    expect(() => a.h.undo()).not.toThrow();
    sync(a.doc, bDoc);
    expect(readObject(a.doc, id)).toBeNull();
    expect(readObject(bDoc, id)).toBeNull();
  });

  it('undo and redo produce ordinary updates with a non-remote origin (so the provider queues, sends and persists them)', () => {
    const { doc, h } = make();
    const id = createObject(doc, { type: 'rect', x: 0 }, { origin: localOrigin('create') });
    patchObject(doc, id, { x: 5 }, { origin: localOrigin('move') });
    const seen = [];
    doc.on('update', (u, origin) => seen.push({ bytes: u.length, remote: origin === REMOTE_ORIGIN, origin }));
    h.undo();
    h.redo();
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => s.bytes > 0 && !s.remote)).toBe(true);
    expect(seen[0].origin).toBe(h.manager); // the undo manager is the origin; MirroProvider treats it as a local change
  });

  it('clear() empties both stacks and destroy() detaches everything', () => {
    const { doc, h } = make();
    createObject(doc, { type: 'rect' }, { origin: localOrigin('create') });
    let notified = 0;
    h.subscribe(() => notified++);
    h.clear();
    expect(h.getSnapshot()).toMatchObject({ canUndo: false, canRedo: false });
    expect(notified).toBeGreaterThan(0);
    h.destroy();
    createObject(doc, { type: 'rect' }, { origin: localOrigin('create') }); // no error after destroy
  });
});

describe('connectors follow in the render view', () => {
  it('re-derive when the attached object moves, without any write to the connector', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const b = createObject(doc, { type: 'rect', x: 400, y: 0, w: 100, h: 100 });
    const c = createObject(doc, { type: 'connector', from: { id: a }, to: { id: b }, x: 100, y: 50, w: 300, h: 0 });
    const view = new BoardView(doc);
    const before = view.get(c);
    let notified = 0;
    view.subscribeObject(c, () => notified++);
    patchObject(doc, b, { y: 300 });
    expect(notified).toBeGreaterThan(0);
    expect(view.get(c)).not.toBe(before);
    expect(view.get(c).h).toBeGreaterThan(100);
    deleteObject(doc, b);
    expect(view.get(c).to).toMatchObject({ x: expect.any(Number) });
    view.destroy();
  });
});

describe('resize, hit testing and selection geometry', () => {
  const box = { x: 100, y: 100, w: 200, h: 100 };
  const min = { w: 40, h: 30 };

  it('each handle moves its own edges and leaves the opposite ones fixed', () => {
    expect(resizeBox(box, 'e', { x: 400, y: 999 }, { min })).toEqual({ x: 100, y: 100, w: 300, h: 100 });
    expect(resizeBox(box, 'w', { x: 50, y: 0 }, { min })).toEqual({ x: 50, y: 100, w: 250, h: 100 });
    expect(resizeBox(box, 's', { x: 0, y: 260 }, { min })).toEqual({ x: 100, y: 100, w: 200, h: 160 });
    expect(resizeBox(box, 'n', { x: 0, y: 60 }, { min })).toEqual({ x: 100, y: 60, w: 200, h: 140 });
    expect(resizeBox(box, 'se', { x: 350, y: 260 }, { min })).toEqual({ x: 100, y: 100, w: 250, h: 160 });
    expect(resizeBox(box, 'nw', { x: 60, y: 40 }, { min })).toEqual({ x: 60, y: 40, w: 240, h: 160 });
    expect(resizeBox(box, 'ne', { x: 360, y: 70 }, { min })).toEqual({ x: 100, y: 70, w: 260, h: 130 });
    expect(resizeBox(box, 'sw', { x: 80, y: 230 }, { min })).toEqual({ x: 80, y: 100, w: 220, h: 130 });
  });

  it('never goes below the minimum and never flips to a negative size, however far the handle is dragged', () => {
    for (const handle of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
      for (const p of [{ x: -500, y: -500 }, { x: 5000, y: 5000 }, { x: 200, y: 150 }, { x: 100, y: 100 }, { x: 300, y: 200 }]) {
        const r = resizeBox(box, handle, p, { min });
        expect(r.w).toBeGreaterThanOrEqual(min.w);
        expect(r.h).toBeGreaterThanOrEqual(min.h);
      }
    }
    expect(resizeBox(box, 'e', { x: 0, y: 0 }, { min })).toMatchObject({ x: 100, w: 40 });
    expect(resizeBox(box, 'w', { x: 900, y: 0 }, { min })).toMatchObject({ x: 260, w: 40 }); // the right edge (300) stays
  });

  it('Shift keeps the aspect ratio', () => {
    const r = resizeBox(box, 'se', { x: 500, y: 150 }, { min, keepAspect: true });
    expect(r.w / r.h).toBeCloseTo(2, 6);
    expect(r).toMatchObject({ x: 100, y: 100 });
    const nw = resizeBox(box, 'nw', { x: 0, y: 90 }, { min, keepAspect: true });
    expect(nw.w / nw.h).toBeCloseTo(2, 6);
    expect(nw.x + nw.w).toBeCloseTo(300, 6); // the south-east corner stays
    expect(nw.y + nw.h).toBeCloseTo(200, 6);
    const e = resizeBox(box, 'e', { x: 500, y: 0 }, { min, keepAspect: true });
    expect(e.w / e.h).toBeCloseTo(2, 6);
    expect(e.y + e.h / 2).toBeCloseTo(150, 6); // centred on the other axis
  });

  it('resizing works at any zoom: world points in, canonical box out (no scale factors are stored)', () => {
    const scale = 2.5;
    const screen = { x: 140 * scale, y: 90 * scale };
    const world = { x: screen.x / scale, y: screen.y / scale };
    const r = resizeBox(box, 'se', world, { min });
    expect(Object.keys(r).sort()).toEqual(['h', 'w', 'x', 'y']);
    expect(r).toEqual({ x: 100, y: 100, w: 40, h: 30 });
  });

  it('knows type minimums, handle positions and normalised boxes (connectors may have negative sizes)', () => {
    expect(minSizeOf('sticky').w).toBeGreaterThan(minSizeOf('rect').w);
    expect(handlePoints(box).se).toEqual({ x: 300, y: 200 });
    expect(handlePoints(box).n).toEqual({ x: 200, y: 100 });
    expect(normBox({ x: 10, y: 10, w: -5, h: -20 })).toEqual({ x: 5, y: -10, w: 5, h: 20 });
  });

  it('hit testing follows the real outline and attaches to the top-most object', () => {
    const doc = new Y.Doc();
    const rect = createObject(doc, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const ell = createObject(doc, { type: 'ellipse', x: 200, y: 0, w: 100, h: 100 });
    const top = createObject(doc, { type: 'sticky', x: 50, y: 50, w: 100, h: 100 });
    createObject(doc, { type: 'connector', x: 0, y: 0, w: 500, h: 500 });
    createObject(doc, { type: 'frame', x: -50, y: -50, w: 900, h: 900 });
    const view = new BoardView(doc);
    expect(pickObjectAt(view, { x: 75, y: 75 }).id).toBe(top); // overlapping: the one drawn last wins
    expect(pickObjectAt(view, { x: 10, y: 10 }).id).toBe(rect);
    expect(pickObjectAt(view, { x: 201, y: 1 })).toBeNull(); // the corner of the ellipse's BOX is outside the ellipse (and frames/connectors are skipped)
    expect(pickObjectAt(view, { x: 250, y: 50 }).id).toBe(ell);
    expect(pickObjectAt(view, { x: 400, y: 400 })).toBeNull();
    expect(containsPoint({ type: 'ellipse', x: 0, y: 0, w: 100, h: 100 }, { x: 50, y: 50 })).toBe(true);
    expect(pickObjectAt(view, { x: 75, y: 75 }, { exclude: [top] }).id).toBe(rect);
    view.destroy();
  });

  it('marquee selection picks every object the rectangle touches, in world coordinates', () => {
    const doc = new Y.Doc();
    const inside = createObject(doc, { type: 'rect', x: 10, y: 10, w: 20, h: 20 });
    const touching = createObject(doc, { type: 'sticky', x: 90, y: 90, w: 50, h: 50 });
    createObject(doc, { type: 'rect', x: 500, y: 500, w: 20, h: 20 });
    const line = createObject(doc, { type: 'connector', x: 100, y: 0, w: -80, h: 40 });
    const view = new BoardView(doc);
    expect(idsInBox(view, { x: 0, y: 0, w: 100, h: 100 }).sort()).toEqual([inside, touching, line].sort());
    expect(idsInBox(view, { x: 1000, y: 1000, w: 10, h: 10 })).toEqual([]);
    view.destroy();
  });

  it('dragging out an ellipse with Shift gives a circle in the dragged direction', () => {
    expect(dragBox({ x: 100, y: 100 }, { x: 160, y: 130 }, { circle: true })).toEqual({ x: 100, y: 100, w: 60, h: 60 });
    expect(dragBox({ x: 100, y: 100 }, { x: 40, y: 30 }, { circle: true })).toEqual({ x: 30, y: 30, w: 70, h: 70 });
    expect(dragBox({ x: 10, y: 10 }, { x: 0, y: 40 })).toEqual({ x: 0, y: 10, w: 10, h: 30 });
  });
});

describe('clipboard and throttled writer', () => {
  it('copy then paste twice offsets each paste further; duplicate leaves the clipboard alone', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, { type: 'sticky', x: 0, y: 0, text: 'copy me' });
    copyObjects(doc, 'board', [id]);
    const p1 = pasteObjects(doc)[0];
    const p2 = pasteObjects(doc)[0];
    expect([readObject(doc, p1).x, readObject(doc, p2).x]).toEqual([24, 48]);
    const dup = duplicateObjects(doc, [id])[0];
    expect(readObject(doc, dup)).toMatchObject({ x: 24, y: 24, text: 'copy me' });
    const p3 = pasteObjects(doc)[0];
    expect(readObject(doc, p3).x).toBe(72);
    expect(new Set([id, p1, p2, dup, p3]).size).toBe(5);
  });

  it('the generic writer limits writes and always writes the last value', () => {
    let t = 0;
    const written = [];
    const w = createThrottledWriter((v) => written.push(v), 50, () => t);
    for (let i = 1; i <= 100; i++) {
      t += 5;
      w.push(i);
    }
    w.flush();
    expect(written.at(-1)).toBe(100);
    expect(written.length).toBeLessThan(15);
    w.cancel();
  });
});
