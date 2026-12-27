import { assignParents, createFrame, createObject, deleteObject, moveObjects, patchObject, reorderObjects, reparentForFrame, setConnectorEnds, updateText } from '@mirro/shared/doc';
import { OBJECT_DEFAULTS } from '@mirro/shared';
import { localOrigin } from '../realtime/origins.js';

/**
 * Every canvas mutation, built on the shared document operations (the same ones the server uses). Each gesture passes a
 * localOrigin(action, group): the provider recognises it as a local change to send, and a whole drag or typing session shares
 * one group so Phase 4's per-user undo can treat it as ONE logical action.
 */
export const STICKY_COLOR = '#FEF08A';

/** Create an object and put it into the frame it was dropped on (centre rule), in ONE transaction and one undo step. */
function createInFrame(doc, input, origin, userId) {
  let id;
  doc.transact(() => {
    id = createObject(doc, input, { origin, userId });
    assignParents(doc, [id], { origin });
  }, origin);
  return id;
}

/** A sticky note centred on `point`. `text` (used by voice notes) is part of the same transaction, so one note is one undo step. */
export function createSticky(doc, point, { userId, origin, text = '' } = {}) {
  const d = OBJECT_DEFAULTS.sticky;
  return createInFrame(doc, { type: 'sticky', x: Math.round(point.x - d.w / 2), y: Math.round(point.y - d.h / 2), fill: STICKY_COLOR, text }, origin ?? localOrigin('create-sticky'), userId);
}

export function createRect(doc, rect, { userId, origin } = {}) {
  return createInFrame(doc, { type: 'rect', x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h), text: '' }, origin ?? localOrigin('create-rect'), userId);
}

export function moveObject(doc, id, pos, origin) {
  return patchObject(doc, id, { x: Math.round(pos.x), y: Math.round(pos.y) }, { origin });
}

export const setObjectText = (doc, id, value, origin) => updateText(doc, id, value, { origin });

export const removeObject = (doc, id) => deleteObject(doc, id, { origin: localOrigin('delete') });

/** Limits how often a drag writes to the document; the final position is always written by flush(). */
export function createThrottledMover(doc, id, origin, intervalMs = 50, clock = () => performance.now()) {
  let last = -Infinity;
  let pending = null;
  let timer = null;
  const write = () => {
    clearTimeout(timer);
    timer = null;
    if (!pending) return;
    moveObject(doc, id, pending, origin);
    pending = null;
    last = clock();
  };
  return {
    move(pos) {
      pending = pos;
      const wait = intervalMs - (clock() - last);
      if (wait <= 0) write();
      else if (!timer) timer = setTimeout(write, wait);
    },
    /** Write the very last position now (drag end). */
    flush(pos) {
      if (pos) pending = pos;
      write();
    },
    cancel() {
      clearTimeout(timer);
      timer = null;
      pending = null;
    },
  };
}

// ---- Phase 4 -------------------------------------------------------------------------------------------------------

export const SHAPE_STROKE = '#6366F1';

export function createEllipse(doc, box, { userId, origin } = {}) {
  return createInFrame(doc, { type: 'ellipse', x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h), text: '' }, origin ?? localOrigin('create-ellipse'), userId);
}

/** A frame (title, behind its contents). Objects whose centre lies inside become its children, in the same undo step. */
export function createFrameShape(doc, box, { userId, origin } = {}) {
  return createFrame(doc, { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h), title: 'Frame' }, { origin: origin ?? localOrigin('create-frame'), userId });
}

/** Standalone text. Returns the id; the caller starts editing it with the same undo group. */
export function createText(doc, point, { userId, origin } = {}) {
  const d = OBJECT_DEFAULTS.text;
  return createInFrame(doc, { type: 'text', x: Math.round(point.x), y: Math.round(point.y - d.h / 2), w: d.w, h: d.h, fontSize: 20, text: '' }, origin ?? localOrigin('create-text'), userId);
}

/**
 * A connector from `a` to `b`. Each end is a world point or an object ({id}): attached ends follow the object (derived on read),
 * free ends stay where they are. The cached x, y, w, h hold the line between the two points (w and h may be negative).
 */
export function createConnector(doc, a, b, { userId } = {}) {
  const ref = (end) => (end.id ? { id: end.id } : { x: Math.round(end.x), y: Math.round(end.y) });
  const input = { type: 'connector', x: Math.round(a.x), y: Math.round(a.y), w: Math.round(b.x - a.x), h: Math.round(b.y - a.y), stroke: '#475569', strokeWidth: 2, text: '' };
  if (a.id) input.from = ref(a);
  if (b.id) input.to = ref(b);
  return createObject(doc, input, { origin: localOrigin('create-connector'), userId });
}

export const updateConnectorEnds = (doc, id, ends, origin) => setConnectorEnds(doc, id, ends, { origin });

/** Delete several objects as ONE undo step. */
export function removeObjects(doc, ids, origin = localOrigin('delete')) {
  doc.transact(() => {
    for (const id of ids) deleteObject(doc, id, { origin });
  }, origin);
}

/** Apply style fields to several objects as ONE undo step. */
export function setStyle(doc, ids, fields, action = 'format') {
  const origin = localOrigin(action);
  doc.transact(() => {
    for (const id of ids) patchObject(doc, id, fields, { origin });
  }, origin);
}

/** Move several objects together in ONE transaction. `items` are { id, x, y }. */
export function moveMany(doc, items, origin) {
  doc.transact(() => {
    for (const it of items) patchObject(doc, it.id, { x: Math.round(it.x), y: Math.round(it.y) }, { origin });
  }, origin);
}

/** Move objects in ONE transaction. `reparent: true` (the final write of a drag) also re-evaluates frame membership. */
export const moveSelection = (doc, items, origin, { reparent = false } = {}) => moveObjects(doc, items.map((it) => ({ id: it.id, x: Math.round(it.x), y: Math.round(it.y) })), { origin, reparent });

/** After a resize: a resized frame releases and adopts objects by their centres; a resized object may now be inside or outside a frame. */
export function reparentAfterResize(doc, id, type, origin) {
  if (type === 'frame') return reparentForFrame(doc, id, { origin });
  return assignParents(doc, [id], { origin });
}

/** Set the stored box of one object (the result of a resize). */
export function setBox(doc, id, box, origin) {
  return patchObject(doc, id, { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) }, { origin });
}

export const arrange = (doc, ids, mode) => reorderObjects(doc, ids, mode, { origin: localOrigin(`arrange-${mode}`) });

/** Generic throttle: `write(value)` runs at most once per interval, and flush() always writes the last value. */
export function createThrottledWriter(write, intervalMs = 50, clock = () => performance.now()) {
  let last = -Infinity;
  let pending;
  let has = false;
  let timer = null;
  const run = () => {
    clearTimeout(timer);
    timer = null;
    if (!has) return;
    const v = pending;
    has = false;
    write(v);
    last = clock();
  };
  return {
    push(v) {
      pending = v;
      has = true;
      const wait = intervalMs - (clock() - last);
      if (wait <= 0) run();
      else if (!timer) timer = setTimeout(run, wait);
    },
    flush(v) {
      if (v !== undefined) {
        pending = v;
        has = true;
      }
      run();
    },
    cancel() {
      clearTimeout(timer);
      timer = null;
      has = false;
    },
  };
}
