import { createObject } from '@mirro/shared/doc';
import { localOrigin } from '../canvas/origins.js';
import { screenToWorld } from '../canvas/viewport.js';
import { templateBounds } from './templates.js';

const GAP = 80; // clear space kept between a template and what is already on the board

/** Rectangles of everything on the board (frames include the title they draw above themselves). */
export function occupiedRects(view) {
  const out = [];
  for (const id of view.getIds()) {
    const o = view.get(id);
    if (!o) continue;
    if (o.type === 'connector') out.push({ x: Math.min(o.x, o.x + o.w), y: Math.min(o.y, o.y + o.h), w: Math.abs(o.w), h: Math.abs(o.h) });
    else out.push({ x: o.x, y: o.y - (o.type === 'frame' ? 26 : 0), w: Math.max(o.w, 1), h: Math.max(o.h, 1) + (o.type === 'frame' ? 26 : 0) });
  }
  return out;
}
const hits = (a, b, pad) => a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;

/**
 * Where to put a template of `size` (width and height): the middle of the visible area when that is free, otherwise to the right of the existing
 * content, otherwise below it. The result never overlaps an existing object (with a margin).
 */
export function findFreeSpot(rects, size, viewport, canvasSize) {
  const centre = screenToWorld(viewport, { x: (canvasSize?.width || 0) / 2, y: (canvasSize?.height || 0) / 2 });
  const want = { x: Math.round(centre.x - size.w / 2), y: Math.round(centre.y - size.h / 2), w: size.w, h: size.h };
  if (!rects.length) return { x: want.x, y: want.y };
  const x0 = Math.min(...rects.map((r) => r.x)); const y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.w)); const y1 = Math.max(...rects.map((r) => r.y + r.h));
  const candidates = [want, { x: x1 + GAP, y: want.y, w: size.w, h: size.h }, { x: x1 + GAP, y: y0, w: size.w, h: size.h }, { x: x0, y: y1 + GAP, w: size.w, h: size.h }];
  for (const c of candidates) if (!rects.some((r) => hits(c, r, GAP / 2))) return { x: c.x, y: c.y };
  return { x: x0, y: y1 + GAP }; // always clear: below everything
}

/**
 * Inserts a template as ONE transaction with one local origin: one undo step, one update for everybody else. Every object gets a new id; parent and
 * connector references are rewired to those ids. Nothing existing is touched. Returns the new ids and where the template sits.
 */
export function insertTemplate(doc, view, template, { viewport, canvasSize, userId, items = template.build() }) {
  const size = templateBounds(items);
  const spot = findFreeSpot(occupiedRects(view), size, viewport, canvasSize);
  const dx = spot.x - size.x; const dy = spot.y - size.y;
  const origin = localOrigin('insert-template');
  const ids = new Map();
  doc.transact(() => {
    for (const it of items) {
      const { key, parent, from, to, ...fields } = it;
      const input = { ...fields, x: Math.round(fields.x + dx), y: Math.round(fields.y + dy) };
      if (parent) input.parentId = ids.get(parent);
      if (from) input.from = { id: ids.get(from) };
      if (to) input.to = { id: ids.get(to) };
      ids.set(key, createObject(doc, input, { origin, userId }));
    }
  }, origin);
  return { ids: [...ids.values()], bounds: { x: spot.x, y: spot.y, w: size.w, h: size.h } };
}
