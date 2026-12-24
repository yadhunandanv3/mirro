import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { cloneObjects, connectorGeometry, createObject, deleteObject, getObjects, listObjects, orderedIds, patchObject, readObject, reorderObjects, setConnectorEnds, validateObjectFields } from '@mirro/shared/doc';
import { createObjectBodySchema, patchObjectBodySchema } from '@mirro/shared/schemas';

const doc = () => new Y.Doc();

describe('style fields', () => {
  it('color and align are stored, validated and serialized; unknown alignments are refused', () => {
    const d = doc();
    const id = createObject(d, { type: 'text', text: 'hi', color: '#E11D48', align: 'center', fontSize: 28 });
    expect(readObject(d, id)).toMatchObject({ color: '#E11D48', align: 'center', fontSize: 28, text: 'hi' });
    patchObject(d, id, { align: 'right', fill: 'transparent', strokeWidth: 4 });
    expect(readObject(d, id)).toMatchObject({ align: 'right', fill: 'transparent', strokeWidth: 4 });
    expect(validateObjectFields({ type: 'text', align: 'justify' }).ok).toBe(false);
    expect(validateObjectFields({ type: 'text', align: 'left', color: '#fff' }).ok).toBe(true);
    expect(createObjectBodySchema.parse({ type: 'text', color: '#111', align: 'center' })).toMatchObject({ color: '#111', align: 'center' });
    expect(patchObjectBodySchema.safeParse({ align: 'sideways' }).success).toBe(false);
  });
});

describe('connectors', () => {
  it('derive their ends from the objects they are attached to, so nothing is rewritten when those move or resize', () => {
    const d = doc();
    const a = createObject(d, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const b = createObject(d, { type: 'rect', x: 400, y: 0, w: 100, h: 100 });
    const c = createObject(d, { type: 'connector', from: { id: a }, to: { id: b }, x: 100, y: 50, w: 300, h: 0 });
    const cached = Y.encodeStateVector(d);
    expect(readObject(d, c)).toMatchObject({ x: 100, y: 50, w: 300, h: 0 }); // leaves a on its right border, enters b on its left
    patchObject(d, b, { x: 400, y: 300 });
    const moved = readObject(d, c);
    expect(moved.y).toBeGreaterThan(50); // the start slid along a's border towards b
    expect(moved.x).toBeGreaterThan(90);
    expect(moved.h).toBeGreaterThan(100); // the end followed b downwards
    patchObject(d, a, { w: 200 });
    expect(readObject(d, c).x).toBeGreaterThan(150); // and the start followed a's wider border
    expect(cached).toBeTruthy();
    // the connector itself was never written to
    const changed = [];
    getObjects(d).get(c).observe((e) => changed.push(...e.keysChanged));
    patchObject(d, a, { x: 10 });
    expect(changed).toEqual([]);
  });

  it('leave an ellipse through its curved border', () => {
    const d = doc();
    const e = createObject(d, { type: 'ellipse', x: 0, y: 0, w: 200, h: 100 });
    const c = createObject(d, { type: 'connector', from: { id: e }, to: { x: 500, y: 50 }, x: 0, y: 0, w: 500, h: 50 });
    const g = readObject(d, c);
    expect(g.x).toBeCloseTo(200, 3); // the right-most point of the ellipse on the line to (500, 50)
    expect(g.y).toBeCloseTo(50, 3);
    const diag = createObject(d, { type: 'connector', from: { id: e }, to: { x: 300, y: 250 }, x: 0, y: 0, w: 1, h: 1 });
    const gd = readObject(d, diag);
    const px = gd.x - 100;
    const py = gd.y - 50;
    expect((px / 100) ** 2 + (py / 50) ** 2).toBeCloseTo(1, 5); // exactly on the ellipse, not on the box
  });

  it('setConnectorEnds attaches, frees and mixes ends in one transaction and refreshes the cached geometry', () => {
    const d = doc();
    const a = createObject(d, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const c = createObject(d, { type: 'connector', x: 10, y: 10, w: 50, h: 50 });
    let updates = 0;
    d.on('update', () => updates++);
    const out = setConnectorEnds(d, c, { to: { id: a } });
    expect(updates).toBe(1);
    expect(out.to).toEqual({ id: a });
    const free = setConnectorEnds(d, c, { to: { x: 300, y: -40 } });
    expect(free).toMatchObject({ to: { x: 300, y: -40 }, w: 290, h: -50 }); // negative deltas keep their direction
    expect(setConnectorEnds(d, a, { to: { x: 1, y: 1 } })).toBeNull(); // not a connector
    expect(setConnectorEnds(d, 'missing', { to: { x: 1, y: 1 } })).toBeNull();
  });

  it('keep a free end at the last position when the object they were attached to is deleted (approved behaviour)', () => {
    const d = doc();
    const a = createObject(d, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const b = createObject(d, { type: 'rect', x: 400, y: 0, w: 100, h: 100 });
    const c = createObject(d, { type: 'connector', from: { id: a }, to: { id: b }, x: 100, y: 50, w: 300, h: 0 });
    const before = readObject(d, c);
    deleteObject(d, b);
    const after = readObject(d, c);
    expect(after.from).toEqual({ id: a });
    expect(after.to).toEqual({ x: before.x + before.w, y: before.y + before.h });
    expect(connectorGeometry(getObjects(d), getObjects(d).get(c)).w).toBeCloseTo(300, 3);
  });
});

describe('layer order', () => {
  const board = () => {
    const d = doc();
    for (const t of ['a', 'b', 'c', 'd']) createObject(d, { type: 'rect', text: t });
    return d;
  };
  const idOf = (d, t) => listObjects(d).find((o) => o.text === t).id;
  const order = (d) => orderedIds(d).map((id) => readObject(d, id).text).join('');

  it('front, back, forward and backward move only the chosen objects', () => {
    const d = board();
    reorderObjects(d, [idOf(d, 'a')], 'front');
    expect(order(d)).toBe('bcda');
    reorderObjects(d, [idOf(d, 'd')], 'back');
    expect(order(d)).toBe('dbca');
    reorderObjects(d, [idOf(d, 'b')], 'forward');
    expect(order(d)).toBe('dcba');
    reorderObjects(d, [idOf(d, 'a')], 'backward');
    expect(order(d)).toBe('dcab');
    expect(reorderObjects(d, [idOf(d, 'b')], 'forward')).toEqual([]); // already on top
    expect(reorderObjects(d, [idOf(d, 'd')], 'backward')).toEqual([]); // already at the bottom
  });

  it('a multi-selection keeps its relative order, and is one transaction', () => {
    const d = board();
    let updates = 0;
    d.on('update', () => updates++);
    reorderObjects(d, [idOf(d, 'a'), idOf(d, 'c')], 'front');
    expect(order(d)).toBe('bdac');
    expect(updates).toBe(1);
    reorderObjects(d, [idOf(d, 'a'), idOf(d, 'c')], 'back');
    expect(order(d)).toBe('acbd');
    reorderObjects(d, [idOf(d, 'a'), idOf(d, 'c')], 'forward');
    expect(order(d)).toBe('bacd');
  });

  it('equal z values from concurrent edits are ordered the same everywhere (creation time, then id)', () => {
    const a = doc();
    const id1 = createObject(a, { type: 'rect', text: 'x', z: 5 }, { id: 'zzz', now: 1000 });
    const id2 = createObject(a, { type: 'rect', text: 'y', z: 5 }, { id: 'aaa', now: 1000 });
    const b = doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(orderedIds(a)).toEqual(orderedIds(b));
    expect(orderedIds(a)).toEqual([id2, id1]);
  });

  it('a reorder syncs and does not touch other fields', () => {
    const d = board();
    const target = idOf(d, 'a');
    const before = readObject(d, target);
    reorderObjects(d, [target], 'front');
    const after = readObject(d, target);
    expect({ ...after, z: 0 }).toEqual({ ...before, z: 0 });
    expect(after.z).toBeGreaterThan(before.z);
  });
});

describe('cloneObjects (copy, paste and duplicate)', () => {
  it('gives copies new ids, offsets them, keeps relative positions and puts them on top in the original order', () => {
    const d = doc();
    const a = createObject(d, { type: 'sticky', x: 10, y: 20, text: 'one' });
    const b = createObject(d, { type: 'rect', x: 110, y: 20, w: 50, h: 40, text: 'two', fill: '#BBF7D0', stroke: '#E11D48', strokeWidth: 4, color: '#111', align: 'left' });
    const snaps = [a, b].map((id) => readObject(d, id));
    const map = cloneObjects(d, snaps, { dx: 24, dy: 24 });
    expect(map.size).toBe(2);
    const [na, nb] = [map.get(a), map.get(b)];
    expect(new Set([a, b, na, nb]).size).toBe(4);
    expect(readObject(d, na)).toMatchObject({ x: 34, y: 44, text: 'one', type: 'sticky' });
    expect(readObject(d, nb)).toMatchObject({ x: 134, y: 44, w: 50, h: 40, fill: '#BBF7D0', stroke: '#E11D48', strokeWidth: 4, color: '#111', align: 'left', text: 'two' });
    expect(readObject(d, nb).x - readObject(d, na).x).toBe(100); // relative positions kept
    expect(orderedIds(d).slice(-2)).toEqual([na, nb]);
    expect(readObject(d, na).createdBy).toBeUndefined();
  });

  it('is one transaction', () => {
    const d = doc();
    const ids = [1, 2, 3].map((i) => createObject(d, { type: 'rect', x: i }));
    let updates = 0;
    d.on('update', () => updates++);
    cloneObjects(d, ids.map((id) => readObject(d, id)));
    expect(updates).toBe(1);
  });

  it('re-points connectors between copied objects at the copies and frees every other end', () => {
    const d = doc();
    const a = createObject(d, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const b = createObject(d, { type: 'rect', x: 400, y: 0, w: 100, h: 100 });
    const outside = createObject(d, { type: 'rect', x: 0, y: 400, w: 100, h: 100 });
    const both = createObject(d, { type: 'connector', from: { id: a }, to: { id: b }, x: 100, y: 50, w: 300, h: 0 });
    const half = createObject(d, { type: 'connector', from: { id: a }, to: { id: outside }, x: 50, y: 100, w: 0, h: 300 });
    const free = createObject(d, { type: 'connector', x: 5, y: 5, w: 20, h: -10 });
    const snaps = [a, b, both, half, free].map((id) => readObject(d, id));
    const map = cloneObjects(d, snaps, { dx: 30, dy: 30 });
    const copy = (id) => readObject(d, map.get(id));
    expect(copy(both).from).toEqual({ id: map.get(a) });
    expect(copy(both).to).toEqual({ id: map.get(b) });
    expect(copy(half).from).toEqual({ id: map.get(a) });
    expect(copy(half).to).toMatchObject({ x: expect.any(Number), y: expect.any(Number) }); // outside object: now a free point
    expect(copy(half).to.id).toBeUndefined();
    expect(copy(free)).toMatchObject({ x: 35, y: 35, w: 20, h: -10 });
    // no copy refers to an id that is not in the document
    const live = new Set(getObjects(d).keys());
    for (const o of listObjects(d)) for (const ref of [o.from, o.to]) if (ref?.id) expect(live.has(ref.id)).toBe(true);
  });

  it('pasting into ANOTHER board never references objects that board does not have', () => {
    const src = doc();
    const a = createObject(src, { type: 'rect', x: 0, y: 0, w: 10, h: 10 });
    const c = createObject(src, { type: 'connector', from: { id: a }, to: { id: 'someone-elses' }, x: 0, y: 0, w: 5, h: 5 });
    const dst = doc();
    const map = cloneObjects(dst, [readObject(src, c)]);
    const pasted = readObject(dst, map.get(c));
    expect(pasted.from?.id).toBeUndefined();
    expect(pasted.to?.id).toBeUndefined();
  });
});
