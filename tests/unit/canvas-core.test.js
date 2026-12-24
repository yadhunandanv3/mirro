import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createObject, patchObject, deleteObject, updateText } from '@mirro/shared/doc';
import { BoardView } from '../../client/src/canvas/boardView.js';
import { createThrottledMover, createRect, createSticky, moveObject } from '../../client/src/canvas/operations.js';
import { MAX_SCALE, MIN_SCALE, boundsOf, dotGrid, fitToBounds, formatZoom, rectBetween, resetZoom, screenToWorld, wheelScale, worldToScreen, zoomAt, zoomStep } from '../../client/src/canvas/viewport.js';
import { localOrigin } from '../../client/src/realtime/origins.js';

describe('viewport math (world <-> screen)', () => {
  const vp = { x: 120, y: -40, scale: 2 };

  it('converts both ways and round-trips', () => {
    const w = screenToWorld(vp, { x: 320, y: 60 });
    expect(w).toEqual({ x: 100, y: 50 });
    expect(worldToScreen(vp, w)).toEqual({ x: 320, y: 60 });
  });

  it('zooms around the pointer: the world point under the cursor does not move on screen', () => {
    const p = { x: 400, y: 300 };
    const before = screenToWorld(vp, p);
    for (const s of [0.5, 1, 3.3, MAX_SCALE]) {
      const next = zoomAt(vp, p, s);
      const after = screenToWorld(next, p);
      expect(after.x).toBeCloseTo(before.x, 9);
      expect(after.y).toBeCloseTo(before.y, 9);
    }
  });

  it('clamps the scale and wheel zoom is symmetric', () => {
    expect(zoomAt(vp, { x: 0, y: 0 }, 99).scale).toBe(MAX_SCALE);
    expect(zoomAt(vp, { x: 0, y: 0 }, 0.0001).scale).toBe(MIN_SCALE);
    expect(wheelScale(wheelScale(1, -120), 120)).toBeCloseTo(1, 9);
    expect(wheelScale(1, -120)).toBeGreaterThan(1);
    expect(wheelScale(1, 120)).toBeLessThan(1);
  });

  it('zoom buttons and reset keep the screen centre fixed', () => {
    const size = { width: 1000, height: 600 };
    const centre = { x: 500, y: 300 };
    const before = screenToWorld(vp, centre);
    for (const next of [zoomStep(vp, size, 1), zoomStep(vp, size, -1), resetZoom(vp, size)]) {
      const after = screenToWorld(next, centre);
      expect(after.x).toBeCloseTo(before.x, 9);
      expect(after.y).toBeCloseTo(before.y, 9);
    }
    expect(resetZoom(vp, size).scale).toBe(1);
  });

  it('fits content into the viewport with padding, centred and never zoomed in past 100 %', () => {
    const size = { width: 1000, height: 600 };
    const big = fitToBounds({ x: 0, y: 0, w: 4000, h: 2000 }, size);
    expect(big.scale).toBeLessThan(1);
    const tl = worldToScreen(big, { x: 0, y: 0 });
    const br = worldToScreen(big, { x: 4000, y: 2000 });
    expect(tl.x).toBeGreaterThanOrEqual(0);
    expect(br.x).toBeLessThanOrEqual(size.width);
    expect(br.y).toBeLessThanOrEqual(size.height);
    expect((tl.x + br.x) / 2).toBeCloseTo(500, 6);
    expect(fitToBounds({ x: 10, y: 10, w: 50, h: 50 }, size).scale).toBe(1);
    expect(fitToBounds(null, size)).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it('bounds, rectangles between points, zoom label and the dotted grid', () => {
    expect(boundsOf([{ x: 0, y: 0, w: 10, h: 10 }, { x: 50, y: 20, w: -30, h: 5 }])).toEqual({ x: 0, y: 0, w: 50, h: 25 });
    expect(boundsOf([])).toBeNull();
    expect(rectBetween({ x: 10, y: 10 }, { x: 4, y: 20 })).toEqual({ x: 4, y: 10, w: 6, h: 10 });
    expect(formatZoom(1.5)).toBe('150%');
    const g = dotGrid({ x: 55, y: -7, scale: 1 });
    expect(g.gap).toBe(24);
    expect(g.offsetX).toBe(7);
    expect(g.offsetY).toBe(17);
    expect(dotGrid({ x: 0, y: 0, scale: 0.1 }).gap).toBeGreaterThanOrEqual(14);
  });
});

describe('BoardView (rendering data derived from Yjs)', () => {
  it('mirrors adds, patches, text edits and deletes and notifies only the affected object', () => {
    const doc = new Y.Doc();
    const view = new BoardView(doc);
    let listChanges = 0;
    view.subscribeIds(() => listChanges++);
    const a = createObject(doc, { type: 'sticky', x: 1, y: 2, text: 'one' });
    const b = createObject(doc, { type: 'rect', x: 5, y: 6 });
    expect(view.getIds()).toEqual([a, b]); // ordered by z
    expect(view.get(a)).toMatchObject({ type: 'sticky', x: 1, y: 2, text: 'one' });
    const idsRef = view.getIds();
    const bBefore = view.get(b);
    let aNotified = 0;
    let bNotified = 0;
    view.subscribeObject(a, () => aNotified++);
    view.subscribeObject(b, () => bNotified++);

    patchObject(doc, a, { x: 99 });
    expect(view.get(a).x).toBe(99);
    expect(aNotified).toBe(1);
    expect(bNotified).toBe(0);
    expect(view.get(b)).toBe(bBefore); // unrelated objects keep their identity (React skips them)
    expect(view.getIds()).toBe(idsRef); // a move does not change the list

    updateText(doc, a, 'one two');
    expect(view.get(a).text).toBe('one two');
    expect(aNotified).toBe(2);
    expect(bNotified).toBe(0);

    patchObject(doc, a, { z: 50 });
    expect(view.getIds()).toEqual([b, a]); // z change re-sorts
    deleteObject(doc, b);
    expect(view.getIds()).toEqual([a]);
    expect(view.get(b)).toBeUndefined();
    expect(bNotified).toBeGreaterThanOrEqual(1);
    expect(listChanges).toBeGreaterThanOrEqual(4);
    view.destroy();
  });

  it('reflects remote updates exactly like local ones and starts from an existing document', () => {
    const remote = new Y.Doc();
    const id = createObject(remote, { type: 'rect', x: 3, y: 4 });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
    const view = new BoardView(doc);
    expect(view.getIds()).toEqual([id]);
    patchObject(remote, id, { x: 77 });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(doc)), 'remote');
    expect(view.get(id).x).toBe(77);
    view.destroy();
  });
});

describe('canvas operations', () => {
  it('create a sticky centred on the click, a rectangle with canonical x y w h text, and move with a shared origin', () => {
    const doc = new Y.Doc();
    const origins = [];
    doc.on('update', (_u, origin) => origins.push(origin));
    const s = createSticky(doc, { x: 500, y: 300 });
    const r = createRect(doc, { x: 10.4, y: 20.6, w: 200, h: 120 });
    const view = new BoardView(doc);
    expect(view.get(s)).toMatchObject({ type: 'sticky', x: 410, y: 210, w: 180, h: 180, fill: '#FEF08A' });
    expect(view.get(r)).toMatchObject({ type: 'rect', x: 10, y: 21, w: 200, h: 120, text: '' });
    expect(view.get(r)).not.toHaveProperty('width');
    const drag = localOrigin('drag');
    moveObject(doc, s, { x: 1, y: 2 }, drag);
    moveObject(doc, s, { x: 3, y: 4 }, drag);
    expect(origins.slice(-2)).toEqual([drag, drag]); // one group for the whole gesture
    expect(origins.every((o) => o?.type === 'local')).toBe(true);
    view.destroy();
  });

  it('the throttled mover limits writes during a drag but always writes the final position', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, { type: 'rect', x: 0, y: 0 });
    let writes = 0;
    doc.on('update', () => writes++);
    let t = 0;
    const mover = createThrottledMover(doc, id, localOrigin('drag'), 50, () => t);
    for (let i = 1; i <= 100; i++) {
      t += 5; // 100 pointer moves in 500 ms
      mover.move({ x: i, y: i });
    }
    mover.flush({ x: 100, y: 100 });
    expect(writes).toBeLessThan(20);
    expect(writes).toBeGreaterThan(2);
    expect(doc.getMap('objects').get(id).get('x')).toBe(100);
    expect(doc.getMap('objects').get(id).get('y')).toBe(100);
  });
});
