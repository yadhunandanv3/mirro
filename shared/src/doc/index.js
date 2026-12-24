import * as Y from 'yjs';
import { MAX_TEXT_LENGTH, OBJECT_DEFAULTS, OBJECT_TYPES } from '../constants.js';

/**
 * Yjs document layout and object operations (architecture section 7).
 *   Y.Doc
 *    ├─ meta     : Y.Map
 *    └─ objects  : Y.Map<id -> Y.Map>     (the id is the key; each value holds the fields of one canvas object)
 * Every service that touches canvas content (realtime, the browser, REST bridges, AI) must go through these functions
 * so that all paths write the same shape. This module is isomorphic (browser and Node).
 */
export const DOC_ROOT_KEYS = Object.freeze({
  OBJECTS: 'objects',
  META: 'meta',
});

export const DOC_SCHEMA_VERSION = 1;

/** Object types whose `text` Y.Text is created together with the object. */
export const EAGER_TEXT_TYPES = Object.freeze(['sticky', 'text', 'frame']);

/** Fields a client may write on an existing object (everything else is immutable or derived). */
export const MUTABLE_OBJECT_FIELDS = Object.freeze([
  'x',
  'y',
  'w',
  'h',
  'text',
  'fill',
  'stroke',
  'strokeWidth',
  'fontSize',
  'rotation',
  'z',
  'parentId',
  'color',
  'align',
  'from',
  'to',
]);

const OPTIONAL_CREATE_FIELDS = ['fill', 'stroke', 'strokeWidth', 'fontSize', 'rotation', 'parentId', 'aiJobId', 'color', 'align'];

/** Text alignment values a text-bearing object may carry. */
export const TEXT_ALIGNS = Object.freeze(['left', 'center', 'right']);

export const getObjects = (doc) => doc.getMap(DOC_ROOT_KEYS.OBJECTS);
export const getMeta = (doc) => doc.getMap(DOC_ROOT_KEYS.META);
export const objectCount = (doc) => getObjects(doc).size;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const newId = () => globalThis.crypto.randomUUID();
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Plain string value of an object's text (empty when it has none). */
export function textOf(map) {
  const t = map.get('text');
  if (t instanceof Y.Text) return t.toString();
  return typeof t === 'string' ? t : '';
}

/**
 * Smallest edit that turns `a` into `b`: { index, remove, insert }. Used so a text PATCH or an edit box changes only the
 * characters that differ, which lets concurrent typing by other people survive. Never splits a surrogate pair (emoji).
 */
export function diffText(a, b) {
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  if (start > 0 && start < a.length && isHighSurrogate(a.charCodeAt(start - 1))) start--;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  if (endA < a.length && isLowSurrogate(a.charCodeAt(endA))) {
    endA++;
    endB++;
  }
  return { index: start, remove: endA - start, insert: b.slice(start, endB) };
}
const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;

function setText(map, value) {
  let t = map.get('text');
  if (!(t instanceof Y.Text)) {
    if (value === '') return;
    t = new Y.Text();
    t.insert(0, value);
    map.set('text', t);
    return;
  }
  const current = t.toString();
  if (current === value) return;
  const d = diffText(current, value);
  if (d.remove) t.delete(d.index, d.remove);
  if (d.insert) t.insert(d.index, d.insert);
}

function nextZ(objects) {
  let max = 0;
  objects.forEach((m) => {
    const z = m.get('z');
    if (isNum(z) && z > max) max = z;
  });
  return max + 1;
}

const isRef = (r) => r && typeof r === 'object' && (typeof r.id === 'string' || (isNum(r.x) && isNum(r.y)));

/**
 * Create an object in ONE transaction. Throws on an unknown type or an existing id.
 * @returns {string} the object id
 */
export function createObject(doc, input, { id = newId(), origin = null, userId = null, now = Date.now() } = {}) {
  if (!OBJECT_TYPES.includes(input?.type)) throw new TypeError(`Unknown object type: ${String(input?.type)}`);
  const objects = getObjects(doc);
  if (objects.has(id)) throw new Error('Object id already exists');
  const defaults = OBJECT_DEFAULTS[input.type];
  doc.transact(() => {
    const m = new Y.Map();
    m.set('type', input.type);
    m.set('x', isNum(input.x) ? input.x : 0);
    m.set('y', isNum(input.y) ? input.y : 0);
    m.set('w', isNum(input.w) ? input.w : defaults.w);
    m.set('h', isNum(input.h) ? input.h : defaults.h);
    m.set('z', isNum(input.z) ? input.z : nextZ(objects));
    for (const key of OPTIONAL_CREATE_FIELDS) if (input[key] !== undefined) m.set(key, input[key]);
    if (input.type === 'connector') {
      if (isRef(input.from)) m.set('from', input.from);
      if (isRef(input.to)) m.set('to', input.to);
    }
    if (userId) m.set('createdBy', userId);
    m.set('createdAt', now);
    const text = typeof input.text === 'string' ? input.text : '';
    if (EAGER_TEXT_TYPES.includes(input.type) || text !== '') {
      const t = new Y.Text();
      if (text) t.insert(0, text);
      m.set('text', t);
    }
    objects.set(id, m);
  }, origin);
  return id;
}

const rectOf = (m) => ({ x: Number(m.get('x')) || 0, y: Number(m.get('y')) || 0, w: Number(m.get('w')) || 0, h: Number(m.get('h')) || 0, ellipse: m.get('type') === 'ellipse' });
const centerOf = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Where the line from the centre of `rect` towards `to` leaves the rectangle. */
function clipToRect(rect, to) {
  const c = centerOf(rect);
  const dx = to.x - c.x;
  const dy = to.y - c.y;
  if (dx === 0 && dy === 0) return c;
  if (rect.ellipse) {
    // an ellipse leaves through its curved border: t = 1 / sqrt((dx/a)^2 + (dy/b)^2)
    const a = rect.w / 2 || 1e-9;
    const b = rect.h / 2 || 1e-9;
    const t = Math.min(1, 1 / Math.sqrt((dx / a) ** 2 + (dy / b) ** 2));
    return { x: c.x + dx * t, y: c.y + dy * t };
  }
  const tx = dx === 0 ? Infinity : rect.w / 2 / Math.abs(dx);
  const ty = dy === 0 ? Infinity : rect.h / 2 / Math.abs(dy);
  const t = Math.min(tx, ty, 1);
  return { x: c.x + dx * t, y: c.y + dy * t };
}

/**
 * Geometry of a connector as the REST contract exposes it (x, y, w, h). Free ends are points; anchored ends follow the
 * object they are attached to (clipped to its border). A missing target falls back to the last known cached position.
 */
export function connectorGeometry(objects, m) {
  const cachedStart = { x: Number(m.get('x')) || 0, y: Number(m.get('y')) || 0 };
  const cachedEnd = { x: cachedStart.x + (Number(m.get('w')) || 0), y: cachedStart.y + (Number(m.get('h')) || 0) };
  const resolve = (ref, fallback) => {
    if (ref && typeof ref.id === 'string') {
      const target = objects.get(ref.id);
      if (target) return { rect: rectOf(target) };
    }
    if (ref && isNum(ref.x) && isNum(ref.y)) return { point: { x: ref.x, y: ref.y } };
    return { point: fallback };
  };
  const a = resolve(m.get('from'), cachedStart);
  const b = resolve(m.get('to'), cachedEnd);
  const aCenter = a.rect ? centerOf(a.rect) : a.point;
  const bCenter = b.rect ? centerOf(b.rect) : b.point;
  const start = a.rect ? clipToRect(a.rect, bCenter) : a.point;
  const end = b.rect ? clipToRect(b.rect, aCenter) : b.point;
  return { x: start.x, y: start.y, w: end.x - start.x, h: end.y - start.y };
}

const isAnchored = (m) => Boolean(m.get('from')?.id || m.get('to')?.id);

/** One object as plain JSON (the shape the evaluation API returns). `text` is always a string. */
export function readObject(doc, id) {
  const objects = getObjects(doc);
  const m = objects.get(id);
  if (!m) return null;
  const out = { id };
  m.forEach((value, key) => {
    if (key === 'text') return;
    out[key] = value;
  });
  out.text = textOf(m);
  if (out.type === 'connector') Object.assign(out, connectorGeometry(objects, m));
  return out;
}

/** Every object as JSON, ordered by z, then creation time, then id (deterministic). */
export function listObjects(doc) {
  const objects = getObjects(doc);
  const list = [];
  objects.forEach((_m, id) => list.push(readObject(doc, id)));
  return list.sort((a, b) => (a.z ?? 0) - (b.z ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : 1));
}

/**
 * Change fields of an object in ONE transaction, writing only the fields supplied (never a whole-object rewrite, so
 * concurrent changes to other fields are kept). `type` and `id` are ignored. `text` is applied as a character diff.
 * Moving or resizing an anchored connector detaches its ends first. Returns the updated object, or null if it is missing.
 */
export function patchObject(doc, id, patch, { origin = null } = {}) {
  const objects = getObjects(doc);
  const m = objects.get(id);
  if (!m) return null;
  const fields = {};
  for (const key of MUTABLE_OBJECT_FIELDS) if (patch && patch[key] !== undefined) fields[key] = patch[key];
  doc.transact(() => {
    if (m.get('type') === 'connector' && isAnchored(m) && ['x', 'y', 'w', 'h'].some((k) => k in fields)) {
      const g = connectorGeometry(objects, m);
      const merged = {};
      for (const k of ['x', 'y', 'w', 'h']) merged[k] = isNum(fields[k]) ? fields[k] : g[k];
      // Free ends are stored as points, so they must carry the NEW geometry, not the old anchored one.
      m.set('from', { x: merged.x, y: merged.y });
      m.set('to', { x: merged.x + merged.w, y: merged.y + merged.h });
      for (const k of ['x', 'y', 'w', 'h']) {
        m.set(k, merged[k]);
        delete fields[k];
      }
    }
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'text') {
        if (typeof value === 'string') setText(m, value);
      } else if (key === 'from' || key === 'to') {
        if (isRef(value) && !sameJson(m.get(key), value)) m.set(key, value);
      } else if (m.get(key) !== value) {
        m.set(key, value);
      }
    }
  }, origin);
  return readObject(doc, id);
}

/**
 * Delete an object in ONE transaction. Children (parentId) are un-parented and connectors that pointed at it keep a free
 * end at its last position, so nothing is left dangling. Returns false if the object does not exist.
 */
export function deleteObject(doc, id, { origin = null } = {}) {
  const objects = getObjects(doc);
  if (!objects.has(id)) return false;
  doc.transact(() => {
    objects.forEach((other, otherId) => {
      if (otherId === id) return;
      if (other.get('parentId') === id) other.set('parentId', null);
      if (other.get('type') === 'connector' && (other.get('from')?.id === id || other.get('to')?.id === id)) {
        const g = connectorGeometry(objects, other);
        const start = { x: g.x, y: g.y };
        const end = { x: g.x + g.w, y: g.y + g.h };
        if (other.get('from')?.id === id) other.set('from', start);
        if (other.get('to')?.id === id) other.set('to', end);
        other.set('x', g.x);
        other.set('y', g.y);
        other.set('w', g.w);
        other.set('h', g.h);
      }
    });
    objects.delete(id);
  }, origin);
  return true;
}

/** Canonical comparison helper for tests and tools: the document's objects as one JSON string. */
export const snapshotJson = (doc) => JSON.stringify(listObjects(doc));

// ---- initialisation, lookup, text, serialisation ------------------------------------------------------------------

/**
 * Give a brand-new document its root structure (schema version). Idempotent: does nothing when the version is already
 * set. The two root maps exist implicitly in Yjs, so the realtime server never needs this; it is for tools and tests that
 * build a standalone board document. Do NOT call it on every client at connect time (concurrent writes of the same
 * value would only create noise).
 * @returns {boolean} true when it wrote something
 */
export function initializeDoc(doc, { origin = null } = {}) {
  const meta = getMeta(doc);
  if (meta.get('schemaVersion') === DOC_SCHEMA_VERSION) return false;
  doc.transact(() => {
    getObjects(doc);
    meta.set('schemaVersion', DOC_SCHEMA_VERSION);
  }, origin);
  return true;
}

/** One object as plain JSON (the evaluation API shape), or null when it does not exist. */
export const getObject = (doc, id) => readObject(doc, id);

/** Alias of readObject: "serialise" reads better where the result leaves the document (REST responses, tests). */
export const serializeObject = (doc, id) => readObject(doc, id);

/**
 * Replace the collaborative text of an object with `value`, as a minimal character diff (so concurrent typing elsewhere in
 * the text survives). Returns the new text, or null when the object does not exist.
 */
export function updateText(doc, id, value, { origin = null } = {}) {
  const m = getObjects(doc).get(id);
  if (!m || typeof value !== 'string') return null;
  doc.transact(() => setText(m, value), origin);
  return textOf(m);
}

// ---- validation ---------------------------------------------------------------------------------------------------

const NUMBER_FIELDS = ['x', 'y', 'w', 'h', 'z', 'rotation', 'strokeWidth', 'fontSize', 'createdAt'];
const STRING_FIELD_LIMITS = { fill: 40, stroke: 40, color: 40, parentId: 64, aiJobId: 64, createdBy: 64 };
const COORDINATE_LIMIT = 1e7;
/** Every key an object may have. Anything else in a stored object is treated as corruption. */
export const KNOWN_OBJECT_KEYS = Object.freeze(['type', 'text', 'align', ...NUMBER_FIELDS, ...Object.keys(STRING_FIELD_LIMITS), 'from', 'to']);

const refProblem = (key, ref) => {
  if (ref === undefined || ref === null) return null;
  if (typeof ref !== 'object' || Array.isArray(ref)) return `${key}: must be {id} or {x,y}`;
  if (typeof ref.id === 'string') return ref.id.length > 0 && ref.id.length <= 64 ? null : `${key}: bad id`;
  return isNum(ref.x) && isNum(ref.y) && Math.abs(ref.x) <= COORDINATE_LIMIT && Math.abs(ref.y) <= COORDINATE_LIMIT ? null : `${key}: must be {id} or {x,y}`;
};

/**
 * Check plain object fields (a create body, a patch body, or a serialised object). Pure: nothing is changed.
 * `partial: true` is for patches (every field optional). Sizes are only checked for shapes where a negative size is
 * meaningless; connectors may have negative w and h (direction).
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateObjectFields(input, { partial = false } = {}) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['object: must be an object'] };
  if (!partial || input.type !== undefined) {
    if (!OBJECT_TYPES.includes(input.type)) errors.push('type: unknown object type');
  }
  for (const key of NUMBER_FIELDS) {
    const v = input[key];
    if (v === undefined) continue;
    if (!isNum(v) || Math.abs(v) > (key === 'createdAt' ? 1e15 : COORDINATE_LIMIT)) errors.push(`${key}: must be a finite number`);
  }
  if (OBJECT_TYPES.includes(input.type) && input.type !== 'connector') {
    for (const key of ['w', 'h']) if (isNum(input[key]) && input[key] < 0) errors.push(`${key}: must not be negative`);
  }
  if (input.text !== undefined && (typeof input.text !== 'string' || input.text.length > MAX_TEXT_LENGTH)) errors.push(`text: must be a string of at most ${MAX_TEXT_LENGTH} characters`);
  for (const [key, max] of Object.entries(STRING_FIELD_LIMITS)) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || v.length > max) errors.push(`${key}: must be a string of at most ${max} characters`);
  }
  if (input.type === 'frame' && input.parentId) errors.push('parentId: a frame cannot have a parent');
  if (input.align !== undefined && !TEXT_ALIGNS.includes(input.align)) errors.push(`align: must be one of ${TEXT_ALIGNS.join(', ')}`);
  for (const key of ['from', 'to']) {
    const problem = refProblem(key, input[key]);
    if (problem) errors.push(problem);
  }
  return { ok: errors.length === 0, errors };
}

/** Plain-JSON view of a stored object map for validation (no connector geometry derivation). Returns null for a non-map. */
function plainOf(m) {
  if (!(m instanceof Y.Map)) return null;
  const out = {};
  const bad = [];
  m.forEach((value, key) => {
    if (key === 'text') {
      if (value instanceof Y.Text) out.text = value.toString();
      else if (typeof value === 'string') out.text = value;
      else bad.push('text: must be collaborative text');
      return;
    }
    if (value instanceof Y.AbstractType) bad.push(`${key}: nested collaborative types are not allowed`);
    else out[key] = value;
    if (!KNOWN_OBJECT_KEYS.includes(key)) bad.push(`${key}: unknown field`);
  });
  return { plain: out, bad };
}

/**
 * Validate ONE stored object (a Y.Map from the `objects` map). A stored object must have a valid type and numeric x, y, w, h.
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateObjectMap(m) {
  const view = plainOf(m);
  if (!view) return { ok: false, errors: ['entry is not an object'] };
  const { errors } = validateObjectFields(view.plain);
  const all = [...view.bad, ...errors];
  for (const key of ['x', 'y', 'w', 'h']) if (!isNum(view.plain[key])) all.push(`${key}: missing or not a number`);
  return { ok: all.length === 0, errors: all };
}

/**
 * Validate a whole document: only the two known root types exist and every object entry is a valid object.
 * @returns {{ok: boolean, objects: number, rootProblems: string[], invalid: {id: string, errors: string[]}[]}}
 */
export function validateDocStructure(doc) {
  const rootProblems = [];
  for (const name of doc.share.keys()) if (name !== DOC_ROOT_KEYS.OBJECTS && name !== DOC_ROOT_KEYS.META) rootProblems.push(`unexpected root type "${name}"`);
  const invalid = [];
  const objects = getObjects(doc);
  objects.forEach((m, id) => {
    const r = validateObjectMap(m);
    if (!r.ok) invalid.push({ id, errors: r.errors });
  });
  return { ok: rootProblems.length === 0 && invalid.length === 0, objects: objects.size, rootProblems, invalid };
}

/**
 * Ids of the objects a finished transaction touched (created, changed, or had text edited). Lets a server validate just
 * what an incoming update changed instead of scanning the whole board.
 * IMPORTANT: the document's root types must already exist as real maps (call getObjects(doc) and getMeta(doc) once, e.g. when
 * the document is loaded, BEFORE applying remote updates). Otherwise Yjs reports changes against an untyped placeholder root
 * and nothing is recognised.
 */
export function touchedObjectIds(transaction, doc) {
  const objects = getObjects(doc);
  const ids = new Set();
  for (const [type, keys] of transaction.changed) {
    if (type === objects) {
      for (const key of keys) if (key !== null) ids.add(key);
      continue;
    }
    let t = type;
    while (t && t._item) {
      if (t._item.parent === objects) {
        ids.add(t._item.parentSub);
        break;
      }
      t = t._item.parent;
    }
  }
  return ids;
}

// ---- Phase 4: connector ends, layer order, copies ---------------------------------------------------------------------

/**
 * Point a connector's ends somewhere new, in ONE transaction. Each end is `{id}` (attached to an object, so the end follows it
 * and is DERIVED when read) or `{x, y}` (free). The cached x, y, w, h (the public geometry) are refreshed from the resolved
 * ends, so a reader that does not follow references still sees a sensible line. Pass only the ends that change.
 * @returns {object|null} the serialized connector, or null if it does not exist or is not a connector
 */
export function setConnectorEnds(doc, id, { from, to }, { origin = null } = {}) {
  const objects = getObjects(doc);
  const m = objects.get(id);
  if (!m || m.get('type') !== 'connector') return null;
  doc.transact(() => {
    if (from !== undefined && isRef(from)) m.set('from', from);
    if (to !== undefined && isRef(to)) m.set('to', to);
    const g = connectorGeometry(objects, m);
    for (const [k, v] of Object.entries(g)) if (m.get(k) !== v) m.set(k, v);
  }, origin);
  return readObject(doc, id);
}

/** Objects in drawing order (bottom first): z, then creation time, then id (the same order everywhere). */
export function orderedIds(doc) {
  const objects = getObjects(doc);
  const rows = [];
  objects.forEach((m, id) => rows.push({ id, z: isNum(m.get('z')) ? m.get('z') : 0, createdAt: isNum(m.get('createdAt')) ? m.get('createdAt') : 0 }));
  return rows.sort((a, b) => a.z - b.z || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)).map((r) => r.id);
}

/**
 * Change the drawing order of `ids` in ONE transaction using the numeric z field.
 *   'front' / 'back'          above everything / below everything (the selected objects keep their relative order)
 *   'forward' / 'backward'    one step past the nearest object that is not selected
 * Only the moved objects are written. Ties are resolved by creation time and id, so concurrent equal values stay deterministic.
 * @returns {string[]} the ids that were rewritten
 */
export function reorderObjects(doc, ids, mode, { origin = null } = {}) {
  const objects = getObjects(doc);
  const order = orderedIds(doc);
  const chosen = new Set(ids.filter((id) => objects.has(id)));
  if (!chosen.size) return [];
  const z = (id) => (isNum(objects.get(id).get('z')) ? objects.get(id).get('z') : 0);
  const selectedInOrder = order.filter((id) => chosen.has(id));
  const writes = new Map();
  if (mode === 'front') {
    const top = Math.max(...order.map(z));
    selectedInOrder.forEach((id, i) => writes.set(id, top + 1 + i));
  } else if (mode === 'back') {
    const bottom = Math.min(...order.map(z));
    selectedInOrder.forEach((id, i) => writes.set(id, bottom - selectedInOrder.length + i));
  } else if (mode === 'forward' || mode === 'backward') {
    const forward = mode === 'forward';
    const zmap = new Map(order.map((id) => [id, z(id)]));
    const zv = (id) => zmap.get(id);
    // walk the selection from the leading edge so neighbours are not stepped over twice
    const walk = forward ? [...selectedInOrder].reverse() : selectedInOrder;
    const current = [...order];
    const renumber = () => {
      current.forEach((id, k) => {
        zmap.set(id, k + 1);
        writes.set(id, k + 1);
      });
    };
    for (const id of walk) {
      const i = current.indexOf(id);
      const j = forward ? i + 1 : i - 1;
      if (j < 0 || j >= current.length || chosen.has(current[j])) continue;
      const beyond = current[forward ? j + 1 : j - 1];
      const nz = zv(current[j]);
      // land halfway between the neighbour and the object beyond it, so the new value is strictly between two distinct values
      let target = beyond === undefined ? nz + (forward ? 1 : -1) : (nz + zv(beyond)) / 2;
      const lo = forward ? nz : beyond === undefined ? -Infinity : zv(beyond);
      const hi = forward ? (beyond === undefined ? Infinity : zv(beyond)) : nz;
      if (!(target > lo && target < hi)) {
        renumber(); // equal values leave no room in between: give every object a distinct integer once
        const nz2 = zv(current[j]);
        const beyond2 = current[forward ? j + 1 : j - 1];
        target = beyond2 === undefined ? nz2 + (forward ? 1 : -1) : (nz2 + zv(beyond2)) / 2;
      }
      zmap.set(id, target);
      writes.set(id, target);
      [current[i], current[j]] = [current[j], current[i]];
    }
  }
  if (!writes.size) return [];
  doc.transact(() => {
    for (const [id, value] of writes) objects.get(id).set('z', value);
  }, origin);
  return [...writes.keys()];
}

/**
 * Copy objects (plain snapshots from readObject) into the board with NEW ids, shifted by (dx, dy), in ONE transaction.
 * Connector ends that pointed at another copied object are re-pointed at its copy; ends that pointed at anything that was
 * not copied (or at a free point) become free points, so a copy can never reference an object it was not copied with, which
 * also makes pasting onto another board safe. New objects go on top, keeping their relative order.
 * @returns {Map<string,string>} old id -> new id
 */
export function cloneObjects(doc, snapshots, { dx = 0, dy = 0, origin = null, userId = null, now = Date.now() } = {}) {
  const sorted = [...snapshots].sort((a, b) => (a.z ?? 0) - (b.z ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : 1));
  const idMap = new Map(sorted.map((o) => [o.id, newId()]));
  doc.transact(() => {
    sorted.forEach((o, i) => {
      const input = { ...o, x: o.x + dx, y: o.y + dy };
      delete input.id;
      delete input.z;
      delete input.createdAt;
      delete input.createdBy;
      delete input.aiJobId;
      // a copy keeps its frame only when the frame was copied too (so it can never point at an object it was not copied with)
      if (o.parentId && idMap.has(o.parentId)) input.parentId = idMap.get(o.parentId);
      else delete input.parentId;
      if (o.type === 'connector') {
        const end = (ref, atStart) => {
          if (ref?.id && idMap.has(ref.id)) return { id: idMap.get(ref.id) };
          if (ref && isNum(ref.x) && isNum(ref.y)) return { x: ref.x + dx, y: ref.y + dy };
          if (ref?.id) return atStart ? { x: o.x + dx, y: o.y + dy } : { x: o.x + o.w + dx, y: o.y + o.h + dy };
          return undefined;
        };
        const from = end(o.from, true);
        const to = end(o.to, false);
        delete input.from;
        delete input.to;
        if (from) input.from = from;
        if (to) input.to = to;
      }
      createObject(doc, input, { id: idMap.get(o.id), origin, userId, now: now + i });
    });
  }, origin);
  return idMap;
}

// ---- Phase 5: frames ----------------------------------------------------------------------------------------------------
//
// A frame is an ordinary object (type 'frame', canonical x y w h, its title in `text`). Membership is the `parentId` of a child,
// and children keep ABSOLUTE world coordinates, so the public geometry never depends on the frame. The rules are deterministic:
//   * only ordinary objects (sticky, rect, ellipse, text) can be children; connectors and frames never are (no nesting)
//   * an object belongs to the frame that contains its CENTRE point (the border counts as inside); when several frames contain
//     it the SMALLEST one wins, equal areas are decided by the lower id
//   * a parentId that does not point at an existing frame (for example the frame was deleted by someone else at the same moment)
//     is simply treated as "no parent"; nothing ever follows it further, so cycles cannot exist

export const isFrameMap = (m) => m instanceof Y.Map && m.get('type') === 'frame';
const canHaveParent = (m) => m instanceof Y.Map && m.get('type') !== 'frame' && m.get('type') !== 'connector';
const boxOf = (m) => ({ x: Number(m.get('x')) || 0, y: Number(m.get('y')) || 0, w: Number(m.get('w')) || 0, h: Number(m.get('h')) || 0 });
const centreOfBox = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
const insideBox = (b, p) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;

/** The frame that exists under this id, or null. */
const frameMap = (objects, id) => {
  if (typeof id !== 'string') return null;
  const m = objects.get(id);
  return isFrameMap(m) ? m : null;
};

/** Ids of the objects whose (effective) parent is this frame. */
export function frameChildren(doc, frameId) {
  const objects = getObjects(doc);
  if (!frameMap(objects, frameId)) return [];
  const out = [];
  objects.forEach((m, id) => {
    if (canHaveParent(m) && m.get('parentId') === frameId) out.push(id);
  });
  return out;
}

/** `ids` plus the children of every frame among them, each id once (a child that is selected too is not moved twice). */
export function expandWithChildren(doc, ids) {
  const objects = getObjects(doc);
  const out = new Set(ids.filter((id) => objects.has(id)));
  for (const id of ids) if (frameMap(objects, id)) for (const c of frameChildren(doc, id)) out.add(c);
  return [...out];
}

/** Which frame contains the centre of this box ({x,y,w,h})? Smallest wins; ties go to the lower id. */
export function containingFrameId(doc, box, { exclude = [] } = {}) {
  const objects = getObjects(doc);
  const c = centreOfBox({ x: box.x, y: box.y, w: box.w ?? 0, h: box.h ?? 0 });
  let best = null;
  objects.forEach((m, id) => {
    if (!isFrameMap(m) || exclude.includes(id)) return;
    const b = boxOf(m);
    if (!insideBox(b, c)) return;
    const area = b.w * b.h;
    if (!best || area < best.area || (area === best.area && id < best.id)) best = { id, area };
  });
  return best?.id ?? null;
}

/**
 * Re-evaluate the membership of these objects from where they are NOW and write only what changed (one transaction).
 * Frames and connectors are ignored. Returns the ids whose parent changed.
 */
export function assignParents(doc, ids, { origin = null } = {}) {
  const objects = getObjects(doc);
  const changes = [];
  for (const id of ids) {
    const m = objects.get(id);
    if (!canHaveParent(m)) continue;
    const target = containingFrameId(doc, boxOf(m));
    const current = frameMap(objects, m.get('parentId')) ? m.get('parentId') : null;
    if (target !== current || (m.get('parentId') ?? null) !== target) changes.push([id, target]);
  }
  if (!changes.length) return [];
  doc.transact(() => {
    for (const [id, parent] of changes) objects.get(id).set('parentId', parent);
  }, origin);
  return changes.map(([id]) => id);
}

/** After a frame was resized or moved by hand: its children that left are released, objects that are now inside are adopted. */
export function reparentForFrame(doc, frameId, { origin = null } = {}) {
  const objects = getObjects(doc);
  const frame = frameMap(objects, frameId);
  if (!frame) return [];
  const fb = boxOf(frame);
  const candidates = [];
  objects.forEach((m, id) => {
    if (!canHaveParent(m)) return;
    if (m.get('parentId') === frameId || insideBox(fb, centreOfBox(boxOf(m)))) candidates.push(id);
  });
  return assignParents(doc, candidates, { origin });
}

/**
 * Move several objects to absolute positions in ONE transaction. With `reparent` (the default) the membership of every moved
 * ordinary object is re-evaluated afterwards, so dragging an object into or out of a frame updates its parent in the same step.
 * Items for a frame and its children (see expandWithChildren) keep the children where they are relative to the frame.
 */
export function moveObjects(doc, items, { origin = null, reparent = true } = {}) {
  const objects = getObjects(doc);
  doc.transact(() => {
    for (const it of items) {
      const m = objects.get(it.id);
      if (!m) continue;
      if (isNum(it.x) && m.get('x') !== it.x) m.set('x', it.x);
      if (isNum(it.y) && m.get('y') !== it.y) m.set('y', it.y);
    }
    if (reparent) {
      // a child that moves together with its frame stays in it; everything else is judged by where it ended up
      const frames = new Set(items.filter((it) => isFrameMap(objects.get(it.id))).map((it) => it.id));
      assignParents(
        doc,
        items.map((it) => it.id).filter((id) => !frames.size || !frames.has(objects.get(id)?.get('parentId'))),
        { origin },
      );
    }
  }, origin);
}

/** Z for a new frame: below every other object, so a frame is always drawn behind its contents. */
const frameZ = (objects) => {
  let min = 0;
  objects.forEach((m) => {
    const z = m.get('z');
    if (isNum(z) && z < min) min = z;
  });
  return min - 1;
};

/**
 * Create a frame in ONE transaction. With `adopt` (default) every ordinary object whose centre lies inside becomes its child.
 * @returns {string} the frame id
 */
export function createFrame(doc, { x = 0, y = 0, w = 400, h = 300, title = 'Frame', fill, stroke } = {}, { origin = null, userId = null, adopt = true, id } = {}) {
  const objects = getObjects(doc);
  let frameId;
  doc.transact(() => {
    frameId = createObject(doc, { type: 'frame', x, y, w, h, text: title, z: frameZ(objects), ...(fill ? { fill } : {}), ...(stroke ? { stroke } : {}) }, { origin, userId, ...(id ? { id } : {}) });
    if (adopt) {
      const candidates = [];
      objects.forEach((m, oid) => {
        if (canHaveParent(m) && insideBox({ x, y, w, h }, centreOfBox(boxOf(m)))) candidates.push(oid);
      });
      assignParents(doc, candidates, { origin });
    }
  }, origin);
  return frameId;
}

/** Wrap existing objects in a new frame (their bounding box plus padding) and link them, in ONE transaction. */
export function createFrameAround(doc, ids, { title = 'Frame', padding = 40, origin = null, userId = null } = {}) {
  const objects = getObjects(doc);
  const boxes = ids.map((id) => objects.get(id)).filter(canHaveParent).map(boxOf);
  if (!boxes.length) return null;
  const x1 = Math.min(...boxes.map((b) => b.x)) - padding;
  const y1 = Math.min(...boxes.map((b) => b.y)) - padding;
  const x2 = Math.max(...boxes.map((b) => b.x + b.w)) + padding;
  const y2 = Math.max(...boxes.map((b) => b.y + b.h)) + padding;
  let frameId;
  doc.transact(() => {
    frameId = createFrame(doc, { x: x1, y: y1, w: x2 - x1, h: y2 - y1, title }, { origin, userId, adopt: false });
    for (const id of ids) if (canHaveParent(objects.get(id))) objects.get(id).set('parentId', frameId);
  }, origin);
  return frameId;
}

/**
 * Lay out the children of a frame in a grid inside it (reading order: top to bottom, left to right), growing the frame when
 * the grid does not fit. ONE transaction; world coordinates; membership is kept. This is the operation Phase 6's AI clustering
 * calls after it has decided which notes belong together.
 * @returns {{moved: string[], frame: {x:number,y:number,w:number,h:number}}|null}
 */
export function layoutFrameChildren(doc, frameId, { columns, gap = 24, padding = 24, titleSpace = 0, origin = null } = {}) {
  const objects = getObjects(doc);
  const frame = frameMap(objects, frameId);
  if (!frame) return null;
  const fb = boxOf(frame);
  const kids = frameChildren(doc, frameId)
    .map((id) => ({ id, ...boxOf(objects.get(id)) }))
    .sort((a, b) => a.y - b.y || a.x - b.x || (a.id < b.id ? -1 : 1));
  if (!kids.length) return { moved: [], frame: fb };
  const cols = Math.max(1, columns ?? Math.round(Math.sqrt(kids.length)));
  const cellW = Math.max(...kids.map((k) => k.w));
  const cellH = Math.max(...kids.map((k) => k.h));
  const rows = Math.ceil(kids.length / cols);
  const needW = padding * 2 + cols * cellW + (cols - 1) * gap;
  const needH = padding * 2 + titleSpace + rows * cellH + (rows - 1) * gap;
  const next = { x: fb.x, y: fb.y, w: Math.max(fb.w, needW), h: Math.max(fb.h, needH) };
  doc.transact(() => {
    if (next.w !== fb.w) frame.set('w', next.w);
    if (next.h !== fb.h) frame.set('h', next.h);
    kids.forEach((k, i) => {
      const m = objects.get(k.id);
      const nx = next.x + padding + (i % cols) * (cellW + gap);
      const ny = next.y + padding + titleSpace + Math.floor(i / cols) * (cellH + gap);
      if (m.get('x') !== nx) m.set('x', nx);
      if (m.get('y') !== ny) m.set('y', ny);
    });
  }, origin);
  return { moved: kids.map((k) => k.id), frame: next };
}
