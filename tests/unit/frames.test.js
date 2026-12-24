import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import {
  assignParents, cloneObjects, containingFrameId, createFrame, createFrameAround, createObject, deleteObject, expandWithChildren, frameChildren, getObjects, layoutFrameChildren, listObjects, moveObjects, orderedIds, patchObject, readObject, reparentForFrame, validateObjectFields,
} from '@mirro/shared/doc';
import { HistoryManager } from '../../client/src/realtime/history.js';
import { localOrigin } from '../../client/src/realtime/origins.js';

const doc = () => new Y.Doc();
const rect = (d, x, y, w = 100, h = 60, extra = {}) => createObject(d, { type: 'rect', x, y, w, h, ...extra });

describe('frame membership (deterministic rules)', () => {
  it('an object belongs to the frame that contains its CENTRE, not its corner', () => {
    const d = doc();
    const f = createFrame(d, { x: 0, y: 0, w: 400, h: 300, title: 'Sprint' }, { adopt: false });
    const inside = rect(d, 50, 50); // centre (100, 80)
    const straddling = rect(d, 350, 50); // centre (400, 80): exactly on the border counts as inside
    const edgeOut = rect(d, 360, 50); // centre (410, 80): outside although most of the box is inside
    assignParents(d, [inside, straddling, edgeOut]);
    expect(readObject(d, inside).parentId).toBe(f);
    expect(readObject(d, straddling).parentId).toBe(f);
    expect(readObject(d, edgeOut).parentId ?? null).toBeNull();
    expect(frameChildren(d, f).sort()).toEqual([inside, straddling].sort());
  });

  it('overlapping frames: the smallest containing frame wins, ties go to the lower id', () => {
    const d = doc();
    const big = createFrame(d, { x: 0, y: 0, w: 800, h: 600 }, { adopt: false });
    const small = createFrame(d, { x: 100, y: 100, w: 300, h: 200 }, { adopt: false });
    const o = rect(d, 150, 150);
    expect(containingFrameId(d, readObject(d, o))).toBe(small);
    const p = rect(d, 600, 400);
    expect(containingFrameId(d, readObject(d, p))).toBe(big);
    const a = createFrame(d, { x: 2000, y: 0, w: 200, h: 200 }, { adopt: false });
    const b = createFrame(d, { x: 2000, y: 0, w: 200, h: 200 }, { adopt: false });
    const q = rect(d, 2050, 50);
    expect(containingFrameId(d, readObject(d, q))).toBe([a, b].sort()[0]);
  });

  it('connectors and frames are never children; frames cannot have a parent', () => {
    const d = doc();
    const f = createFrame(d, { x: 0, y: 0, w: 500, h: 400 }, { adopt: false });
    const c = createObject(d, { type: 'connector', x: 10, y: 10, w: 100, h: 100 });
    const inner = createFrame(d, { x: 50, y: 50, w: 100, h: 100 }, { adopt: false });
    assignParents(d, [c, inner]);
    expect(readObject(d, c).parentId ?? null).toBeNull();
    expect(readObject(d, inner).parentId ?? null).toBeNull();
    expect(validateObjectFields({ type: 'frame', parentId: f }).ok).toBe(false);
    expect(validateObjectFields({ type: 'rect', parentId: f }).ok).toBe(true);
    expect(frameChildren(d, f)).toEqual([]);
  });

  it('a dangling parent reference (the frame was deleted by someone else) means no parent', () => {
    const d = doc();
    const o = rect(d, 10, 10, 50, 50, { parentId: 'gone' });
    expect(containingFrameId(d, readObject(d, o))).toBeNull();
    expect(frameChildren(d, 'gone')).toEqual([]); // no such frame: nobody is its child
  });
});

describe('creating frames', () => {
  it('a frame created over existing objects adopts them and sits BEHIND them', () => {
    const d = doc();
    const a = rect(d, 60, 60);
    const b = rect(d, 200, 100);
    const outside = rect(d, 900, 900);
    const f = createFrame(d, { x: 0, y: 0, w: 500, h: 400, title: 'Backlog' });
    expect(readObject(d, a).parentId).toBe(f);
    expect(readObject(d, b).parentId).toBe(f);
    expect(readObject(d, outside).parentId ?? null).toBeNull();
    expect(readObject(d, f)).toMatchObject({ type: 'frame', text: 'Backlog', w: 500, h: 400 });
    expect(orderedIds(d)[0]).toBe(f); // below everything
  });

  it('createFrameAround wraps the objects with padding and links them, in one transaction', () => {
    const d = doc();
    const ids = [rect(d, 100, 100, 100, 50), rect(d, 400, 300, 100, 50)];
    let updates = 0;
    d.on('update', () => updates++);
    const f = createFrameAround(d, ids, { title: 'Cluster', padding: 40 });
    expect(updates).toBe(1);
    expect(readObject(d, f)).toMatchObject({ x: 60, y: 60, w: 480, h: 330, text: 'Cluster' });
    for (const id of ids) expect(readObject(d, id).parentId).toBe(f);
  });
});

describe('moving frames and objects', () => {
  const setup = () => {
    const d = doc();
    const f = createFrame(d, { x: 100, y: 100, w: 400, h: 300, title: 'F' }, { adopt: false });
    const a = rect(d, 150, 150);
    const b = rect(d, 300, 250);
    const free = rect(d, 700, 100);
    assignParents(d, [a, b, free]);
    return { d, f, a, b, free };
  };

  it('moving a frame moves its children by the same delta, in one transaction, and leaves others alone', () => {
    const { d, f, a, b, free } = setup();
    const before = [a, b, free].map((id) => readObject(d, id));
    let updates = 0;
    d.on('update', () => updates++);
    const plan = expandWithChildren(d, [f]);
    expect(plan.sort()).toEqual([f, a, b].sort());
    moveObjects(d, plan.map((id) => ({ id, x: readObject(d, id).x + 60, y: readObject(d, id).y - 20 })), { reparent: true });
    expect(updates).toBe(1);
    expect(readObject(d, f)).toMatchObject({ x: 160, y: 80 });
    expect(readObject(d, a)).toMatchObject({ x: before[0].x + 60, y: before[0].y - 20, parentId: f });
    expect(readObject(d, b)).toMatchObject({ x: before[1].x + 60, y: before[1].y - 20, parentId: f });
    expect(readObject(d, free)).toMatchObject({ x: before[2].x, y: before[2].y });
  });

  it('a selected child is moved once, not twice, when its frame is moved too', () => {
    const { d, f, a } = setup();
    const ids = expandWithChildren(d, [f, a]);
    expect(ids.filter((x) => x === a)).toHaveLength(1);
  });

  it('dragging an object out of a frame clears its parent; dropping one in sets it; a child can be moved independently', () => {
    const { d, f, a, free } = setup();
    moveObjects(d, [{ id: a, x: 900, y: 500 }]);
    expect(readObject(d, a).parentId ?? null).toBeNull();
    expect(readObject(d, f)).toMatchObject({ x: 100, y: 100 }); // the frame did not move
    moveObjects(d, [{ id: free, x: 200, y: 200 }]);
    expect(readObject(d, free).parentId).toBe(f);
    moveObjects(d, [{ id: free, x: 210, y: 210 }]);
    expect(readObject(d, free).parentId).toBe(f); // still inside
  });

  it('resizing a frame re-evaluates membership: objects that leave are released, objects that enter are adopted', () => {
    const { d, f, a, b, free } = setup();
    patchObject(d, f, { w: 150, h: 120 }); // shrinks: a still inside (centre 200,180), b outside
    reparentForFrame(d, f);
    expect(readObject(d, a).parentId).toBe(f);
    expect(readObject(d, b).parentId ?? null).toBeNull();
    patchObject(d, f, { w: 800, h: 300 }); // grows to cover free (centre 750,130) and b again
    reparentForFrame(d, f);
    expect(readObject(d, free).parentId).toBe(f);
    expect(readObject(d, b).parentId).toBe(f);
  });

  it('attached connectors keep following their objects when the whole frame moves', () => {
    const { d, f, a, b } = setup();
    const c = createObject(d, { type: 'connector', from: { id: a }, to: { id: b }, x: 0, y: 0, w: 1, h: 1 });
    const g0 = readObject(d, c);
    moveObjects(d, expandWithChildren(d, [f]).map((id) => ({ id, x: readObject(d, id).x + 500, y: readObject(d, id).y })));
    const g1 = readObject(d, c);
    expect(g1.x - g0.x).toBeCloseTo(500, 6);
    expect(g1.w).toBeCloseTo(g0.w, 6);
    expect(g1.from).toEqual({ id: a });
    expect(g1.to).toEqual({ id: b });
  });
});

describe('deleting and duplicating frames', () => {
  it('deleting a frame keeps its children, clears their parent and keeps world coordinates', () => {
    const d = doc();
    const f = createFrame(d, { x: 0, y: 0, w: 400, h: 300 }, { adopt: false });
    const a = rect(d, 50, 50);
    assignParents(d, [a]);
    deleteObject(d, f);
    expect(readObject(d, f)).toBeNull();
    expect(readObject(d, a)).toMatchObject({ x: 50, y: 50 });
    expect(readObject(d, a).parentId ?? null).toBeNull();
  });

  it('undo of a frame deletion restores the frame AND its children\'s links', () => {
    const d = doc();
    const h = new HistoryManager(d);
    const f = createObject(d, { type: 'frame', x: 0, y: 0, w: 400, h: 300, text: 'Keep' }, { origin: localOrigin('create') });
    const a = createObject(d, { type: 'rect', x: 50, y: 50, parentId: f }, { origin: localOrigin('create') });
    h.clear();
    deleteObject(d, f, { origin: localOrigin('delete') });
    expect(readObject(d, a).parentId ?? null).toBeNull();
    h.undo();
    expect(readObject(d, f)).toMatchObject({ type: 'frame', text: 'Keep', w: 400 });
    expect(readObject(d, a).parentId).toBe(f);
    expect(frameChildren(d, f)).toEqual([a]);
    h.redo();
    expect(readObject(d, f)).toBeNull();
    expect(readObject(d, a).parentId ?? null).toBeNull();
  });

  it('duplicating a frame with its contents gives new ids, remaps parents and connectors, and keeps the originals', () => {
    const d = doc();
    const f = createFrame(d, { x: 0, y: 0, w: 500, h: 300, title: 'Team A' }, { adopt: false });
    const a = rect(d, 40, 40, 100, 60, { text: 'one' });
    const b = rect(d, 300, 150, 100, 60, { text: 'two' });
    assignParents(d, [a, b]);
    const link = createObject(d, { type: 'connector', from: { id: a }, to: { id: b }, x: 0, y: 0, w: 1, h: 1 });
    const outsider = rect(d, 900, 900);
    const snaps = expandWithChildren(d, [f]).concat(link).map((id) => readObject(d, id));
    const map = cloneObjects(d, snaps, { dx: 600, dy: 0 });
    const copy = (id) => readObject(d, map.get(id));
    expect(copy(f)).toMatchObject({ type: 'frame', text: 'Team A', x: 600 });
    expect(copy(a).parentId).toBe(map.get(f));
    expect(copy(b).parentId).toBe(map.get(f));
    expect(copy(link).from).toEqual({ id: map.get(a) });
    expect(copy(link).to).toEqual({ id: map.get(b) });
    expect(readObject(d, a).parentId).toBe(f); // originals untouched
    expect(frameChildren(d, f).sort()).toEqual([a, b].sort());
    expect(frameChildren(d, map.get(f)).sort()).toEqual([map.get(a), map.get(b)].sort());
    expect(listObjects(d)).toHaveLength(9);
    expect(readObject(d, outsider).parentId ?? null).toBeNull();
    // a child copied WITHOUT its frame does not point at the original frame
    const lone = cloneObjects(d, [readObject(d, a)], { dx: 5, dy: 5 });
    expect(readObject(d, lone.get(a)).parentId ?? null).toBeNull();
  });
});

describe('frame layout operation (for Phase 6 clustering)', () => {
  it('arranges the children in a grid inside the frame, growing the frame when needed, in one transaction', () => {
    const d = doc();
    const f = createFrame(d, { x: 0, y: 0, w: 300, h: 200, title: 'Cluster' }, { adopt: false });
    const kids = [0, 1, 2, 3, 4].map((i) => rect(d, 20 + i * 5, 20 + i * 5, 120, 80, { text: `k${i}` }));
    assignParents(d, kids);
    let updates = 0;
    d.on('update', () => updates++);
    const out = layoutFrameChildren(d, f, { columns: 2, gap: 20, padding: 24 });
    expect(updates).toBe(1);
    expect(out.moved).toHaveLength(5);
    const objs = kids.map((id) => readObject(d, id));
    const fr = readObject(d, f);
    for (const o of objs) {
      expect(o.x).toBeGreaterThanOrEqual(fr.x + 24);
      expect(o.y).toBeGreaterThanOrEqual(fr.y + 24);
      expect(o.x + o.w).toBeLessThanOrEqual(fr.x + fr.w);
      expect(o.y + o.h).toBeLessThanOrEqual(fr.y + fr.h);
      expect(o.parentId).toBe(f);
    }
    const boxes = objs.map((o) => [o.x, o.y, o.x + o.w, o.y + o.h]);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const [a, b] = [boxes[i], boxes[j]];
      expect(a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]).toBe(false); // nothing overlaps
    }
    expect(fr.h).toBeGreaterThan(200); // three rows did not fit in 200
    expect(getObjects(d).size).toBe(6);
  });
});
