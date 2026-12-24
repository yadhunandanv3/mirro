import * as Y from 'yjs';
import { connectorGeometry, getObjects, textOf } from '@mirro/shared/doc';

/**
 * Rendering data DERIVED from the Yjs document. It holds no truth of its own: Yjs stays the single source of truth and this
 * class only caches a plain view of each object so React can re-render just the objects that changed.
 *
 *   ids       sorted list of object ids (z, createdAt, id); a new array only when the SET or the ORDER changes
 *   data(id)  plain object { id, type, x, y, w, h, z, text, fill, ... }; a new object only when that object changed
 *
 * Both are exposed through subscribe functions with stable snapshots, ready for useSyncExternalStore.
 */
export function readRenderData(id, m, objects) {
  const out = { id };
  m.forEach((value, key) => {
    if (key === 'text') return;
    if (value instanceof Y.AbstractType) return;
    out[key] = value;
  });
  out.text = textOf(m);
  // A connector's visible geometry is DERIVED from the objects it is attached to; nothing is rewritten when they move.
  if (out.type === 'connector' && objects) Object.assign(out, connectorGeometry(objects, m));
  return out;
}

const endIds = (data) => [data.from?.id, data.to?.id].filter((v) => typeof v === 'string');

// Frames are always drawn BEHIND every other object (so a frame never hides its contents), whatever their z values are;
// within each group the order is z, then creation time, then id (the same order the server and REST use).
const byOrder = (view) => (a, b) => {
  const da = view.get(a);
  const db = view.get(b);
  return Number(db.type === 'frame') - Number(da.type === 'frame') || (da.z ?? 0) - (db.z ?? 0) || (da.createdAt ?? 0) - (db.createdAt ?? 0) || (a < b ? -1 : 1);
};

const sameArray = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export class BoardView {
  constructor(doc) {
    this.doc = doc;
    this.objects = getObjects(doc);
    this.view = new Map();
    this.ids = [];
    this.idListeners = new Set();
    this.objListeners = new Map();
    this.anyListeners = new Set();
    this.version = 0; // bumped on every document change; lets UI that shows style values re-render
    this.attached = new Map(); // object id -> connectors attached to it
    this.children = new Map(); // frame id -> ids of the objects whose parentId is that frame
    this.objects.forEach((m, id) => this.view.set(id, readRenderData(id, m, this.objects)));
    this.view.forEach((data) => this._index(data));
    this._resort();
    this._observer = (events) => this._onEvents(events);
    this.objects.observeDeep(this._observer);
  }

  destroy() {
    this.objects.unobserveDeep(this._observer);
    this.idListeners.clear();
    this.objListeners.clear();
    this.anyListeners.clear();
  }

  get(id) {
    return this.view.get(id);
  }

  /** Ids of the objects inside a frame (by parentId; a dangling parentId is not a child of anything). */
  childrenOf(frameId) {
    return [...(this.children.get(frameId) ?? [])].filter((id) => this.view.get(frameId)?.type === 'frame' && this.view.has(id));
  }

  _index(data) {
    if (data.parentId) {
      if (!this.children.has(data.parentId)) this.children.set(data.parentId, new Set());
      this.children.get(data.parentId).add(data.id);
    }
    if (data.type !== 'connector') return;
    for (const target of endIds(data)) {
      if (!this.attached.has(target)) this.attached.set(target, new Set());
      this.attached.get(target).add(data.id);
    }
  }

  _unindex(data) {
    if (data?.parentId) this.children.get(data.parentId)?.delete(data.id);
    if (!data || data.type !== 'connector') return;
    for (const target of endIds(data)) this.attached.get(target)?.delete(data.id);
  }

  get size() {
    return this.ids.length;
  }

  _resort() {
    const next = [...this.view.keys()].sort(byOrder(this.view));
    if (sameArray(next, this.ids)) return false;
    this.ids = next;
    return true;
  }

  _onEvents(events) {
    const touched = new Set();
    let orderMayChange = false;
    for (const ev of events) {
      if (ev.target === this.objects) {
        for (const key of ev.keysChanged) touched.add(key);
        orderMayChange = true;
        continue;
      }
      const id = ev.path[0];
      if (id === undefined) continue;
      touched.add(id);
      if (ev.keysChanged?.has('z') || ev.keysChanged?.has('createdAt') || ev.keysChanged?.has('type')) orderMayChange = true;
    }
    // connectors follow the objects they are attached to: when an object changes, its connectors are recomputed too
    for (const id of [...touched]) for (const c of this.attached.get(id) ?? []) touched.add(c);
    for (const id of touched) {
      const m = this.objects.get(id);
      this._unindex(this.view.get(id));
      if (m instanceof Y.Map) {
        const data = readRenderData(id, m, this.objects);
        this.view.set(id, data);
        this._index(data);
      } else this.view.delete(id);
    }
    const listChanged = orderMayChange && this._resort();
    for (const id of touched) for (const l of this.objListeners.get(id) ?? []) l();
    if (listChanged) for (const l of [...this.idListeners]) l();
    this.version++;
    for (const l of [...this.anyListeners]) l();
  }

  getVersion = () => this.version;

  subscribeIds = (fn) => {
    this.idListeners.add(fn);
    return () => this.idListeners.delete(fn);
  };

  getIds = () => this.ids;

  subscribeObject(id, fn) {
    if (!this.objListeners.has(id)) this.objListeners.set(id, new Set());
    this.objListeners.get(id).add(fn);
    return () => {
      const set = this.objListeners.get(id);
      set?.delete(fn);
      if (set && set.size === 0) this.objListeners.delete(id);
    };
  }

  /** Any change at all (used by the fit-to-content button and test helpers, not by rendering). */
  subscribeAny = (fn) => {
    this.anyListeners.add(fn);
    return () => this.anyListeners.delete(fn);
  };
}
