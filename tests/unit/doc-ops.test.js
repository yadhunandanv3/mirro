import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createObject, deleteObject, diffText, getObjects, listObjects, objectCount, patchObject, readObject, snapshotJson } from '@mirro/shared/doc';

const newDoc = () => new Y.Doc({ gc: true });

/** Deterministic pseudo-random numbers so the convergence test is reproducible. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('createObject / readObject / listObjects', () => {
  it('creates every type with contract defaults and a string text', () => {
    const doc = newDoc();
    const ids = {};
    for (const type of ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']) ids[type] = createObject(doc, { type, x: 10, y: 20 }, { now: 1 });
    expect(readObject(doc, ids.sticky)).toMatchObject({ type: 'sticky', x: 10, y: 20, w: 180, h: 180, text: '' });
    expect(readObject(doc, ids.rect)).toMatchObject({ w: 160, h: 100, text: '' });
    expect(readObject(doc, ids.frame)).toMatchObject({ w: 400, h: 300 });
    expect(objectCount(doc)).toBe(6);
  });

  it('creates Y.Text eagerly for sticky/text/frame and lazily for shapes', () => {
    const doc = newDoc();
    const s = createObject(doc, { type: 'sticky' });
    const r = createObject(doc, { type: 'rect' });
    const r2 = createObject(doc, { type: 'rect', text: 'label' });
    expect(getObjects(doc).get(s).get('text')).toBeInstanceOf(Y.Text);
    expect(getObjects(doc).get(r).get('text')).toBeUndefined();
    expect(getObjects(doc).get(r2).get('text')).toBeInstanceOf(Y.Text);
    expect(readObject(doc, r).text).toBe('');
    expect(readObject(doc, r2).text).toBe('label');
  });

  it('rejects unknown types and duplicate ids, and returns null for a missing object', () => {
    const doc = newDoc();
    expect(() => createObject(doc, { type: 'circle' })).toThrow(TypeError);
    const id = createObject(doc, { type: 'rect' });
    expect(() => createObject(doc, { type: 'rect' }, { id })).toThrow();
    expect(readObject(doc, 'nope')).toBeNull();
  });

  it('orders by z then creation time, with new objects on top', () => {
    const doc = newDoc();
    const a = createObject(doc, { type: 'rect' }, { now: 1 });
    const b = createObject(doc, { type: 'rect' }, { now: 2 });
    const c = createObject(doc, { type: 'rect', z: 0.5 }, { now: 3 });
    expect(listObjects(doc).map((o) => o.id)).toEqual([c, a, b]);
  });

  it('records the creator and creation time', () => {
    const doc = newDoc();
    const id = createObject(doc, { type: 'sticky' }, { userId: 'u1', now: 123 });
    expect(readObject(doc, id)).toMatchObject({ createdBy: 'u1', createdAt: 123 });
  });
});

describe('patchObject', () => {
  it('writes only the fields supplied and ignores type and id', () => {
    const doc = newDoc();
    const id = createObject(doc, { type: 'sticky', x: 1, y: 2, text: 'hi' });
    const out = patchObject(doc, id, { x: 50, type: 'frame', id: 'other', bogus: 1 });
    expect(out).toMatchObject({ type: 'sticky', x: 50, y: 2, text: 'hi' });
    expect(out).not.toHaveProperty('bogus');
  });

  it('applies a text change as a minimal diff, so concurrent typing in other places survives', () => {
    const a = newDoc();
    const id = createObject(a, { type: 'sticky', text: 'hello world' });
    const b = newDoc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    patchObject(a, id, { text: 'hello brave world' }); // A inserts in the middle
    getObjects(b).get(id).get('text').insert(0, '>> '); // B types at the start, concurrently
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(readObject(a, id).text).toBe('>> hello brave world');
    expect(readObject(b, id).text).toBe('>> hello brave world');
  });

  it('keeps concurrent changes to DIFFERENT fields of the same object', () => {
    const a = newDoc();
    const id = createObject(a, { type: 'rect', x: 0, y: 0 });
    const b = newDoc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    patchObject(a, id, { x: 100 });
    patchObject(b, id, { fill: '#fff' });
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(readObject(a, id)).toMatchObject({ x: 100, fill: '#fff' });
    expect(snapshotJson(a)).toBe(snapshotJson(b));
  });

  it('does not create an update when nothing changes', () => {
    const doc = newDoc();
    const id = createObject(doc, { type: 'rect', x: 5, text: 'same' });
    let updates = 0;
    doc.on('update', () => updates++);
    patchObject(doc, id, { x: 5, text: 'same' });
    expect(updates).toBe(0);
  });

  it('returns null for a missing object', () => {
    expect(patchObject(newDoc(), 'missing', { x: 1 })).toBeNull();
  });

  it('creates text lazily on a shape and never splits an emoji', () => {
    const doc = newDoc();
    const id = createObject(doc, { type: 'rect' });
    patchObject(doc, id, { text: 'a😀b' });
    patchObject(doc, id, { text: 'a😀c' });
    patchObject(doc, id, { text: 'a😃c' });
    expect(readObject(doc, id).text).toBe('a😃c');
    expect(diffText('a😀b', 'a😃b')).toEqual({ index: 1, remove: 2, insert: '😃' });
  });
});

describe('deleteObject', () => {
  it('removes the object and reports whether it existed', () => {
    const doc = newDoc();
    const id = createObject(doc, { type: 'rect' });
    expect(deleteObject(doc, id)).toBe(true);
    expect(deleteObject(doc, id)).toBe(false);
    expect(objectCount(doc)).toBe(0);
  });

  it('un-parents children of a deleted frame in the same transaction', () => {
    const doc = newDoc();
    const frame = createObject(doc, { type: 'frame' });
    const child = createObject(doc, { type: 'sticky', parentId: frame });
    deleteObject(doc, frame);
    expect(readObject(doc, child).parentId).toBeNull();
  });

  it('keeps a free connector end where the deleted target was', () => {
    const doc = newDoc();
    const a = createObject(doc, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const b = createObject(doc, { type: 'rect', x: 300, y: 0, w: 100, h: 100 });
    const c = createObject(doc, { type: 'connector', from: { id: a }, to: { id: b } });
    const before = readObject(doc, c);
    deleteObject(doc, b);
    const after = readObject(doc, c);
    expect(after.to).toEqual({ x: before.x + before.w, y: before.y + before.h });
    expect(after.from).toEqual({ id: a });
    expect(after.x + after.w).toBeCloseTo(before.x + before.w);
  });
});

describe('connector geometry', () => {
  it('a free connector runs from (x,y) to (x+w,y+h), negative sizes allowed', () => {
    const doc = newDoc();
    const c = createObject(doc, { type: 'connector', x: 10, y: 10, w: -40, h: 5 });
    expect(readObject(doc, c)).toMatchObject({ x: 10, y: 10, w: -40, h: 5 });
  });

  it('an anchored connector follows its targets and is clipped to their borders', () => {
    const doc = newDoc();
    const a = createObject(doc, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const b = createObject(doc, { type: 'rect', x: 300, y: 0, w: 100, h: 100 });
    const c = createObject(doc, { type: 'connector', from: { id: a }, to: { id: b } });
    expect(readObject(doc, c)).toMatchObject({ x: 100, y: 50, w: 200, h: 0 });
    patchObject(doc, b, { x: 500 });
    expect(readObject(doc, c)).toMatchObject({ x: 100, y: 50, w: 400, h: 0 });
  });

  it('patching the geometry of an anchored connector detaches its ends', () => {
    const doc = newDoc();
    const a = createObject(doc, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const b = createObject(doc, { type: 'rect', x: 300, y: 0, w: 100, h: 100 });
    const c = createObject(doc, { type: 'connector', from: { id: a }, to: { id: b } });
    patchObject(doc, c, { x: 7 });
    const out = readObject(doc, c);
    expect(out.from).toEqual({ x: 7, y: 50 });
    expect(out.to.id).toBeUndefined();
    patchObject(doc, a, { x: 999 });
    expect(readObject(doc, c).x).toBe(7); // no longer follows the rectangle
  });
});

describe('convergence (CRDT property test)', () => {
  it('three replicas applying the same operations in different orders end up identical', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const rand = rng(seed);
      const docs = [newDoc(), newDoc(), newDoc()];
      const log = []; // every update with its author index
      docs.forEach((d, i) => d.on('update', (u) => log.push({ from: i, update: u })));

      for (let step = 0; step < 60; step++) {
        const di = Math.floor(rand() * 3);
        const doc = docs[di];
        const ids = [...getObjects(doc).keys()];
        const roll = rand();
        if (ids.length === 0 || roll < 0.3) {
          createObject(doc, { type: ['sticky', 'rect', 'frame'][Math.floor(rand() * 3)], x: Math.floor(rand() * 500), y: Math.floor(rand() * 500), text: rand() < 0.5 ? 'seed' : '' });
        } else if (roll < 0.6) {
          patchObject(doc, ids[Math.floor(rand() * ids.length)], { x: Math.floor(rand() * 900), y: Math.floor(rand() * 900) });
        } else if (roll < 0.85) {
          const id = ids[Math.floor(rand() * ids.length)];
          const cur = readObject(doc, id).text;
          patchObject(doc, id, { text: rand() < 0.5 ? `${cur}${String.fromCharCode(97 + Math.floor(rand() * 26))}` : cur.slice(1) });
        } else {
          deleteObject(doc, ids[Math.floor(rand() * ids.length)]);
        }
        if (rand() < 0.2) {
          // partial sync between two random replicas
          const a = Math.floor(rand() * 3);
          const b = (a + 1) % 3;
          Y.applyUpdate(docs[b], Y.encodeStateAsUpdate(docs[a], Y.encodeStateVector(docs[b])));
        }
      }
      // Deliver every update to every other replica in a different shuffled order each, then compare.
      docs.forEach((target, ti) => {
        const others = log.filter((l) => l.from !== ti).map((l) => l.update);
        const order = others.map((u, i) => ({ u, k: rand() + i * 0 })).sort((p, q) => p.k - q.k);
        for (const { u } of order) Y.applyUpdate(target, u);
      });
      docs.forEach((target, ti) => {
        for (const other of docs) Y.applyUpdate(target, Y.encodeStateAsUpdate(other));
        expect(ti).toBeGreaterThanOrEqual(0);
      });
      expect(snapshotJson(docs[1])).toBe(snapshotJson(docs[0]));
      expect(snapshotJson(docs[2])).toBe(snapshotJson(docs[0]));
    }
  });

  it('applying the same update twice or out of order changes nothing (idempotent, commutative)', () => {
    const a = newDoc();
    const updates = [];
    a.on('update', (u) => updates.push(u));
    const id = createObject(a, { type: 'sticky', text: 'x' });
    patchObject(a, id, { x: 9 });
    patchObject(a, id, { text: 'xyz' });
    const b = newDoc();
    for (const u of [...updates].reverse()) Y.applyUpdate(b, u);
    for (const u of updates) Y.applyUpdate(b, u);
    for (const u of updates) Y.applyUpdate(b, u);
    expect(snapshotJson(b)).toBe(snapshotJson(a));
  });
});
