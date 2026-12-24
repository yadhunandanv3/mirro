import { boxesIntersect, normBox } from './geometry.js';

/**
 * Viewport culling. Only the objects that can be seen (plus a margin) are mounted as Konva nodes; the Yjs document keeps every
 * object, and an object that is off screen is not deleted, only not drawn.
 *
 *   viewBounds   the visible area in WORLD coordinates (from the camera position, the zoom and the canvas size)
 *   cullBox      that area plus a margin of half the larger side on every side, SNAPPED to a coarse grid: while panning the
 *                box (and so the set of mounted objects) only changes when the camera crosses a grid line, which keeps React
 *                from mounting and unmounting nodes on every mouse move
 *   visibleIds   the ids, in drawing order, whose box touches the cull box; selected and edited objects are always kept
 *
 * Bounds checks use the object's real box: a long diagonal connector is kept when its bounding box touches the area (so one
 * that crosses the screen with both ends far away is still drawn), a frame that surrounds the viewport is kept, a frame's title
 * above its top edge is included, and negative coordinates need no special case.
 */
export function viewBounds(viewport, size) {
  const s = viewport.scale || 1;
  return { x: -viewport.x / s + 0, y: -viewport.y / s + 0, w: size.width / s, h: size.height / s }; // + 0 turns -0 into 0
}

export function cullBox(viewport, size, overscan = 0.5) {
  const v = viewBounds(viewport, size);
  const margin = Math.max(v.w, v.h) * overscan;
  const cell = Math.max(margin, 1);
  const x1 = Math.floor((v.x - margin) / cell) * cell;
  const y1 = Math.floor((v.y - margin) / cell) * cell;
  const x2 = Math.ceil((v.x + v.w + margin) / cell) * cell;
  const y2 = Math.ceil((v.y + v.h + margin) / cell) * cell;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

const TITLE_ROOM = 34; // a frame's title is drawn above its top edge

export function objectBox(o) {
  const b = normBox(o);
  return o.type === 'frame' ? { x: b.x, y: b.y - TITLE_ROOM, w: b.w, h: b.h + TITLE_ROOM } : b;
}

export function visibleIds(view, box, keep = []) {
  const keepSet = new Set(keep);
  const out = [];
  for (const id of view.getIds()) {
    const o = view.get(id);
    if (o && (keepSet.has(id) || boxesIntersect(objectBox(o), box))) out.push(id);
  }
  return out;
}

export const sameIds = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
