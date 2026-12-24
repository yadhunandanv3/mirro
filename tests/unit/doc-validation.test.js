import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import {
  createObject,
  deleteObject,
  getObject,
  getObjects,
  initializeDoc,
  listObjects,
  patchObject,
  serializeObject,
  touchedObjectIds,
  updateText,
  validateDocStructure,
  validateObjectFields,
  validateObjectMap,
} from '@mirro/shared/doc';

describe('initializeDoc, getObject, serializeObject, updateText', () => {
  it('initialises a document once and is idempotent', () => {
    const doc = new Y.Doc();
    expect(initializeDoc(doc)).toBe(true);
    expect(initializeDoc(doc)).toBe(false);
    expect(doc.getMap('meta').get('schemaVersion')).toBe(1);
    expect(validateDocStructure(doc)).toMatchObject({ ok: true, objects: 0 });
  });

  it('serialises exactly the evaluation shape, with empty text as an empty string', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, { type: 'rect', x: 100, y: 100, w: 200, h: 200 });
    expect(serializeObject(doc, id)).toMatchObject({ id, type: 'rect', x: 100, y: 100, w: 200, h: 200, text: '' });
    expect(getObject(doc, id)).toEqual(serializeObject(doc, id));
    expect(getObject(doc, 'nope')).toBeNull();
    const sticky = createObject(doc, { type: 'sticky', x: 1, y: 2, w: 3, h: 4, text: 'Hello' });
    expect(Object.keys(serializeObject(doc, sticky)).slice(0, 6)).toEqual(['id', 'type', 'x', 'y', 'w', 'h']);
    expect(serializeObject(doc, sticky).text).toBe('Hello');
  });

  it('updateText applies a minimal diff, so a concurrent edit in another place survives', () => {
    const a = new Y.Doc();
    const id = createObject(a, { type: 'sticky', text: 'hello world' });
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    updateText(a, id, 'HELLO world');
    updateText(b, id, 'hello world!!');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(getObject(a, id).text).toBe('HELLO world!!');
    expect(getObject(b, id).text).toBe('HELLO world!!');
    expect(updateText(a, 'missing', 'x')).toBeNull();
    expect(updateText(a, id, 42)).toBeNull();
  });
});

describe('validateObjectFields', () => {
  const good = { type: 'sticky', x: 1, y: 2, w: 3, h: 4, text: 'ok', fill: '#fff' };

  it('accepts valid objects and partial patches', () => {
    expect(validateObjectFields(good).ok).toBe(true);
    expect(validateObjectFields({ x: 5 }, { partial: true }).ok).toBe(true);
    expect(validateObjectFields({}, { partial: true }).ok).toBe(true);
    expect(validateObjectFields({ type: 'connector', x: 0, y: 0, w: -50, h: -20, from: { id: 'a' }, to: { x: 1, y: 2 } }).ok).toBe(true);
  });

  it('rejects bad types, numbers, text, strings and references with readable messages', () => {
    const bad = (o, opts) => validateObjectFields(o, opts).errors.join(' | ');
    expect(bad({ ...good, type: 'circle' })).toMatch(/type/);
    expect(bad({ ...good, x: 'a' })).toMatch(/x:/);
    expect(bad({ ...good, y: Infinity })).toMatch(/y:/);
    expect(bad({ ...good, w: NaN })).toMatch(/w:/);
    expect(bad({ ...good, x: 1e9 })).toMatch(/x:/);
    expect(bad({ ...good, w: -5 })).toMatch(/w: must not be negative/);
    expect(bad({ ...good, text: 12 })).toMatch(/text/);
    expect(bad({ ...good, text: 'x'.repeat(10001) })).toMatch(/text/);
    expect(bad({ ...good, fill: 'x'.repeat(41) })).toMatch(/fill/);
    expect(bad({ ...good, parentId: 5 })).toMatch(/parentId/);
    expect(bad({ type: 'connector', x: 0, y: 0, w: 1, h: 1, from: 'x' })).toMatch(/from/);
    expect(bad({ type: 'connector', x: 0, y: 0, w: 1, h: 1, to: { x: 'a', y: 1 } })).toMatch(/to/);
    expect(bad(null)).toMatch(/object/);
    expect(bad([], { partial: true })).toMatch(/object/);
  });

  it('lets connectors have negative sizes but not shapes', () => {
    expect(validateObjectFields({ type: 'connector', w: -1, h: -1 }).ok).toBe(true);
    expect(validateObjectFields({ type: 'frame', w: -1, h: 10 }).ok).toBe(false);
  });
});

describe('validateObjectMap and validateDocStructure', () => {
  it('accepts everything createObject and patchObject produce, for every type', () => {
    const doc = new Y.Doc();
    for (const type of ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']) createObject(doc, { type, text: type === 'rect' ? 'label' : '' });
    const [first] = listObjects(doc);
    patchObject(doc, first.id, { x: 50, fill: '#abc', text: 'changed' });
    expect(validateDocStructure(doc)).toMatchObject({ ok: true, objects: 6, invalid: [], rootProblems: [] });
  });

  it('flags a corrupted object: wrong type, string coordinates, unknown fields, nested types, non-map entries', () => {
    const doc = new Y.Doc();
    const objects = getObjects(doc);
    const mk = (fields) => {
      const m = new Y.Map();
      for (const [k, v] of Object.entries(fields)) m.set(k, v);
      return m;
    };
    objects.set('ok', mk({ type: 'rect', x: 0, y: 0, w: 1, h: 1 }));
    objects.set('badtype', mk({ type: 'weird', x: 0, y: 0, w: 1, h: 1 }));
    objects.set('badnum', mk({ type: 'rect', x: '0', y: 0, w: 1, h: 1 }));
    objects.set('missing', mk({ type: 'rect', x: 0 }));
    objects.set('extra', mk({ type: 'rect', x: 0, y: 0, w: 1, h: 1, evil: 'yes' }));
    objects.set('nested', mk({ type: 'rect', x: 0, y: 0, w: 1, h: 1, fill: new Y.Map() }));
    objects.set('notamap', 'a string');
    const result = validateDocStructure(doc);
    expect(result.ok).toBe(false);
    expect(result.invalid.map((i) => i.id).sort()).toEqual(['badnum', 'badtype', 'extra', 'missing', 'nested', 'notamap']);
    expect(validateObjectMap(objects.get('ok')).ok).toBe(true);
  });

  it('flags unexpected root types', () => {
    const doc = new Y.Doc();
    doc.getMap('objects');
    doc.getMap('evil');
    expect(validateDocStructure(doc).rootProblems).toEqual(['unexpected root type "evil"']);
  });
});

describe('touchedObjectIds with updates arriving from another document', () => {
  const makeUpdate = (build) => {
    const doc = new Y.Doc();
    let update;
    doc.on('update', (u) => (update = u));
    build(doc);
    return update;
  };

  it('recognises created, patched and text-edited objects in a REMOTE update when the root types are materialised', () => {
    const origin = new Y.Doc();
    const id = createObject(origin, { type: 'sticky', text: 'x' });
    const server = new Y.Doc();
    getObjects(server); // what Room.init does
    const seen = [];
    server.on('afterTransaction', (tr) => seen.push([...touchedObjectIds(tr, server)]));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(origin));
    const before = Y.encodeStateVector(server);
    patchObject(origin, id, { x: 5 });
    Y.applyUpdate(server, Y.encodeStateAsUpdate(origin, before));
    const textBefore = Y.encodeStateVector(server);
    updateText(origin, id, 'xy');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(origin, textBefore));
    expect(seen).toEqual([[id], [id], [id]]);
  });

  it('is what lets a server catch a corrupt object in an incoming update', () => {
    const server = new Y.Doc();
    getObjects(server);
    const bad = makeUpdate((doc) => {
      const m = new Y.Map();
      m.set('type', 'weird');
      doc.getMap('objects').set('bad', m);
    });
    const invalid = [];
    server.on('afterTransaction', (tr) => {
      for (const id of touchedObjectIds(tr, server)) if (!validateObjectMap(getObjects(server).get(id)).ok) invalid.push(id);
    });
    Y.applyUpdate(server, bad);
    expect(invalid).toEqual(['bad']);
  });
});

describe('touchedObjectIds', () => {
  it('reports created, field-changed, text-edited and deleted objects, and nothing else', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, { type: 'sticky', text: 'one' });
    const b = createObject(doc, { type: 'rect' });
    const c = createObject(doc, { type: 'ellipse' });
    const seen = [];
    doc.on('afterTransaction', (tr) => seen.push(touchedObjectIds(tr, doc)));
    patchObject(doc, a, { x: 9 });
    updateText(doc, a, 'one two');
    deleteObject(doc, b);
    const d = createObject(doc, { type: 'frame' });
    expect([...seen[0]]).toEqual([a]);
    expect([...seen[1]]).toEqual([a]);
    expect([...seen[2]]).toEqual([b]);
    expect([...seen[3]]).toEqual([d]);
    expect(seen.flatMap((s) => [...s])).not.toContain(c);
  });
});
