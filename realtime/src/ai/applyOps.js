import crypto from 'node:crypto';
import * as Y from 'yjs';
import { createFrame, createObject, deleteObject, getMeta, getObjects, layoutFrameChildren, readObject, textOf, validateObjectFields, validateObjectMap } from '@mirro/shared/doc';

/**
 * The pure document logic of AI operations. Everything here runs on a SCRATCH document (a fork of the board); the realtime
 * service commits the resulting Yjs delta to MySQL first and only then applies it to the live document.
 */
export const AI_ORIGIN = Symbol('ai');

export class ApplyError extends Error {
  constructor(message, status = 400, code = 'invalid_operation') {
    super(message);
    this.name = 'ApplyError';
    this.status = status;
    this.code = code;
  }
}

/** Plain stored content of an object (text as a string), or null when it does not exist. */
export function contentOf(doc, id) {
  const m = getObjects(doc).get(id);
  if (!m) return null;
  const out = {};
  m.forEach((value, key) => {
    out[key] = key === 'text' ? textOf(m) : value;
  });
  if (!('text' in out)) out.text = '';
  return out;
}

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  return value ?? null;
};
export const hashOf = (content) => crypto.createHash('sha256').update(JSON.stringify(canonical(content))).digest('hex');
const norm = (v) => (v === undefined ? null : v);
const same = (a, b) => JSON.stringify(canonical(norm(a))) === JSON.stringify(canonical(norm(b)));

const centreOf = (doc, id) => {
  const m = getObjects(doc).get(id);
  return { x: Number(m.get('x')) + Number(m.get('w')) / 2, y: Number(m.get('y')) + Number(m.get('h')) / 2 };
};

/**
 * Apply the worker's operations to `fork` in ONE transaction. Returns the record needed for undo and redo.
 * Created objects always get ids made HERE. Existing notes are only touched when they still look exactly as the job read them.
 */
export function applyOps(fork, ops, { jobId, userId }) {
  const objects = getObjects(fork);
  const keyToId = new Map();
  const created = []; // { id, key } in creation order
  const adopted = []; // { id, before }
  const skipped = [];
  const layouts = [];
  const clusterFrames = new Set();

  fork.transact(() => {
    for (const op of ops) {
      if (op.op === 'createFrame') {
        const id = createFrame(fork, { x: op.x, y: op.y, w: op.w, h: op.h, title: op.title, fill: op.fill, stroke: op.stroke }, { origin: AI_ORIGIN, userId, adopt: false });
        objects.get(id).set('aiJobId', jobId);
        keyToId.set(op.key, id);
        created.push({ id, key: op.key });
        if (op.layout) {
          layouts.push({ id, layout: op.layout });
          clusterFrames.add(id);
        }
      } else if (op.op === 'create') {
        let parentId;
        if (op.parentKey) {
          parentId = keyToId.get(op.parentKey);
          if (!parentId) throw new ApplyError(`Operation ${op.key} refers to an unknown parent ${op.parentKey}`);
        }
        const input = { type: op.type, x: op.x, y: op.y, w: op.w, h: op.h, text: op.text, aiJobId: jobId, ...(op.fill ? { fill: op.fill } : {}), ...(op.stroke ? { stroke: op.stroke } : {}), ...(op.fontSize ? { fontSize: op.fontSize } : {}), ...(op.align ? { align: op.align } : {}), ...(op.color ? { color: op.color } : {}), ...(parentId ? { parentId } : {}) };
        const checked = validateObjectFields(input);
        if (!checked.ok) throw new ApplyError(`Operation ${op.key} is invalid: ${checked.errors[0]}`);
        const id = createObject(fork, input, { origin: AI_ORIGIN, userId });
        keyToId.set(op.key, id);
        created.push({ id, key: op.key });
      } else if (op.op === 'connect') {
        const from = keyToId.get(op.fromKey);
        const to = keyToId.get(op.toKey);
        if (!from || !to) throw new ApplyError(`Connector ${op.key} refers to an unknown shape`);
        const a = centreOf(fork, from);
        const b = centreOf(fork, to);
        const id = createObject(fork, { type: 'connector', x: Math.round(a.x), y: Math.round(a.y), w: Math.round(b.x - a.x), h: Math.round(b.y - a.y), from: { id: from }, to: { id: to }, stroke: op.stroke ?? '#475569', strokeWidth: 2, text: op.text ?? '', aiJobId: jobId }, { origin: AI_ORIGIN, userId });
        keyToId.set(op.key, id);
        created.push({ id, key: op.key });
      } else if (op.op === 'adopt') {
        const frameId = keyToId.get(op.frameKey);
        if (!frameId) throw new ApplyError(`Adopt refers to an unknown frame ${op.frameKey}`);
        const m = objects.get(op.id);
        if (!m || m.get('type') !== 'sticky') {
          skipped.push({ op: 'adopt', id: op.id, reason: 'missing' });
          continue;
        }
        const before = { x: m.get('x'), y: m.get('y'), parentId: norm(m.get('parentId')) };
        if (before.x !== op.expected.x || before.y !== op.expected.y || before.parentId !== op.expected.parentId) {
          skipped.push({ op: 'adopt', id: op.id, reason: 'changed_since_read' });
          continue;
        }
        m.set('parentId', frameId);
        adopted.push({ id: op.id, before });
      }
    }
    // The shared layout operation arranges each cluster frame's children in a grid (and grows the frame if needed).
    for (const { id, layout } of layouts) layoutFrameChildren(fork, id, { ...layout, origin: AI_ORIGIN });
  }, AI_ORIGIN);

  // A cluster frame that ended up with no notes (all skipped) is not left behind empty.
  const emptyFrames = [...clusterFrames].filter((fid) => !adopted.some((a) => objects.get(a.id)?.get('parentId') === fid));
  for (const fid of emptyFrames) {
    deleteObject(fork, fid, { origin: AI_ORIGIN });
    const i = created.findIndex((c) => c.id === fid);
    if (i >= 0) created.splice(i, 1);
  }

  const modified = [];
  for (const { id, before } of adopted) {
    const m = objects.get(id);
    if (!m) continue;
    for (const field of ['x', 'y', 'parentId']) {
      const after = norm(m.get(field));
      if (!same(after, before[field])) modified.push({ id, field, before: before[field], after });
    }
  }

  const bad = [];
  for (const c of created) {
    const check = validateObjectMap(objects.get(c.id));
    if (!check.ok) bad.push(`${c.key}: ${check.errors[0]}`);
  }
  for (const id of new Set(modified.map((x) => x.id))) {
    const check = validateObjectMap(objects.get(id));
    if (!check.ok) bad.push(`${id}: ${check.errors[0]}`);
  }
  if (bad.length) throw new ApplyError(`The result would create invalid objects (${bad[0]})`);

  const createdRecords = created.map((c) => ({ id: c.id, key: c.key, content: contentOf(fork, c.id) }));
  const hashes = Object.fromEntries(createdRecords.map((c) => [c.id, hashOf(c.content)]));
  const state = Object.fromEntries(createdRecords.map((c) => [c.id, 'present']));
  const forward = { version: 1, created: createdRecords, modified };
  const inverse = {
    version: 1,
    ops: [...[...modified].reverse().map((m) => ({ op: 'restore', id: m.id, field: m.field, ifCurrent: m.after, value: m.before })), ...[...createdRecords].reverse().map((c) => ({ op: 'delete', id: c.id, ifHash: hashes[c.id] }))],
  };
  return { forward, inverse, hashes, state, skipped, createdIds: createdRecords.map((c) => c.id), movedIds: [...new Set(modified.map((m) => m.id))] };
}

/** Bounding box of the created objects (frames include the title drawn above them). */
export function boundsOfCreated(doc, ids) {
  const boxes = ids
    .map((id) => readObject(doc, id))
    .filter((o) => o && o.type !== 'connector')
    .map((o) => ({ x: o.x, y: o.y - (o.type === 'frame' ? 34 : 0), w: o.w, h: o.h + (o.type === 'frame' ? 34 : 0) }));
  if (!boxes.length) return null;
  const x1 = Math.min(...boxes.map((b) => b.x));
  const y1 = Math.min(...boxes.map((b) => b.y));
  return { x: x1, y: y1, w: Math.max(...boxes.map((b) => b.x + b.w)) - x1, h: Math.max(...boxes.map((b) => b.y + b.h)) - y1 };
}

/**
 * Reverse an applied operation on `fork`, protecting later human work. Field restores happen only when the field still holds
 * the value the AI wrote. Created objects are deleted only when they are byte-for-byte what the AI created; an object a person
 * changed is KEPT (and reported), an object a person deleted is remembered as deleted by a human so redo never brings it back.
 * Humans' children inside a deleted AI frame are un-parented (deleteObject does that), never deleted.
 */
export function undoOperation(fork, { forward, hashes, state }) {
  const objects = getObjects(fork);
  const reverted = [];
  const skipped = [];
  const nextState = { ...state };
  fork.transact(() => {
    for (const m of [...forward.modified].reverse()) {
      const obj = objects.get(m.id);
      if (!obj) {
        skipped.push({ id: m.id, field: m.field, reason: 'deleted_by_human' });
        continue;
      }
      if (!same(obj.get(m.field), m.after)) {
        skipped.push({ id: m.id, field: m.field, reason: 'changed_since' });
        continue;
      }
      obj.set(m.field, m.before);
      reverted.push({ id: m.id, field: m.field });
    }
    for (const c of [...forward.created].reverse()) {
      const obj = objects.get(c.id);
      if (!obj) {
        if (nextState[c.id] === 'present' || nextState[c.id] === 'kept_edited') nextState[c.id] = 'deleted_by_human';
        if (state[c.id] !== 'removed_by_undo') skipped.push({ id: c.id, type: c.content.type, reason: 'deleted_by_human' });
        continue;
      }
      if (hashOf(contentOf(fork, c.id)) === hashes[c.id]) {
        deleteObject(fork, c.id, { origin: AI_ORIGIN });
        nextState[c.id] = 'removed_by_undo';
        reverted.push({ id: c.id, type: c.content.type });
      } else {
        nextState[c.id] = 'kept_edited';
        skipped.push({ id: c.id, type: c.content.type, reason: 'edited_since' });
      }
    }
  }, AI_ORIGIN);
  return { reverted, skipped, state: nextState };
}

/** Re-apply an undone operation: recreate what the undo removed (same ids), never what people deleted, then the field changes. */
export function redoOperation(fork, { forward, state }) {
  const objects = getObjects(fork);
  const applied = [];
  const skipped = [];
  const nextState = { ...state };
  fork.transact(() => {
    for (const c of forward.created) {
      const obj = objects.get(c.id);
      if (state[c.id] === 'deleted_by_human') {
        skipped.push({ id: c.id, type: c.content.type, reason: 'deleted_by_human' });
        continue;
      }
      if (obj || state[c.id] !== 'removed_by_undo') continue; // still there (kept) or never removed
      const content = { ...c.content };
      const { createdBy, createdAt, ...rest } = content;
      if (rest.parentId && !objects.has(rest.parentId)) delete rest.parentId;
      if (rest.type === 'connector') {
        for (const end of ['from', 'to']) {
          if (rest[end]?.id && !objects.has(rest[end].id)) rest[end] = end === 'from' ? { x: rest.x, y: rest.y } : { x: rest.x + rest.w, y: rest.y + rest.h };
        }
      }
      createObject(fork, rest, { id: c.id, origin: AI_ORIGIN, userId: createdBy ?? null, now: createdAt });
      nextState[c.id] = 'present';
      applied.push({ id: c.id, type: c.content.type });
    }
    for (const m of forward.modified) {
      const obj = objects.get(m.id);
      if (!obj) {
        skipped.push({ id: m.id, field: m.field, reason: 'deleted_by_human' });
        continue;
      }
      if (m.field === 'parentId' && m.after && !objects.has(m.after)) {
        skipped.push({ id: m.id, field: m.field, reason: 'frame_missing' });
        continue;
      }
      if (!same(obj.get(m.field), m.before)) {
        skipped.push({ id: m.id, field: m.field, reason: 'changed_since' });
        continue;
      }
      obj.set(m.field, m.after);
      applied.push({ id: m.id, field: m.field });
    }
  }, AI_ORIGIN);
  return { applied, skipped, state: nextState };
}

export function validateForkObjects(fork, ids) {
  const objects = getObjects(fork);
  for (const id of ids) {
    const m = objects.get(id);
    if (!m) continue;
    const check = validateObjectMap(m);
    if (!check.ok) throw new ApplyError(`The result would create invalid objects (${check.errors[0]})`);
  }
}

/** A scratch copy of the live document (full state). */
export function forkOf(live) {
  const fork = new Y.Doc();
  getObjects(fork);
  getMeta(fork);
  Y.applyUpdate(fork, Y.encodeStateAsUpdate(live), 'fork');
  return fork;
}
