/**
 * Pure geometry for the editor: resizing, hit testing and selection rectangles. Everything is in WORLD coordinates and works on
 * the canonical stored box { x, y, w, h }. No Konva scale is ever used as a substitute for the stored size.
 */
export const HANDLES = Object.freeze(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']);

/** Smallest size per type when resizing, so nothing collapses to nothing or flips negative. */
export const MIN_SIZE = Object.freeze({
  sticky: { w: 60, h: 60 },
  rect: { w: 24, h: 24 },
  ellipse: { w: 24, h: 24 },
  text: { w: 40, h: 24 },
  frame: { w: 60, h: 40 },
});
export const minSizeOf = (type) => MIN_SIZE[type] ?? { w: 20, h: 20 };

/** Box with positive size (connectors may carry negative w and h to encode direction). */
export const normBox = (o) => ({ x: Math.min(o.x, o.x + o.w), y: Math.min(o.y, o.y + o.h), w: Math.abs(o.w), h: Math.abs(o.h) });

export const boxesIntersect = (a, b) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

export function unionBox(boxes) {
  if (!boxes.length) return null;
  const x1 = Math.min(...boxes.map((b) => b.x));
  const y1 = Math.min(...boxes.map((b) => b.y));
  const x2 = Math.max(...boxes.map((b) => b.x + b.w));
  const y2 = Math.max(...boxes.map((b) => b.y + b.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function handlePoints(b) {
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const r = b.x + b.w;
  const bt = b.y + b.h;
  return { nw: { x: b.x, y: b.y }, n: { x: cx, y: b.y }, ne: { x: r, y: b.y }, e: { x: r, y: cy }, se: { x: r, y: bt }, s: { x: cx, y: bt }, sw: { x: b.x, y: bt }, w: { x: b.x, y: cy } };
}

/**
 * New box when `handle` is dragged to world point `p`. The opposite edge or corner stays put; the size is clamped to `min`
 * (it never flips or goes negative); with `keepAspect` the original ratio is kept (corner handles anchor the opposite corner,
 * edge handles scale about the centre of the other axis).
 */
export function resizeBox(start, handle, p, { min = { w: 20, h: 20 }, keepAspect = false } = {}) {
  let left = start.x;
  let top = start.y;
  let right = start.x + start.w;
  let bottom = start.y + start.h;
  if (handle.includes('w')) left = Math.min(p.x, right - min.w);
  if (handle.includes('e')) right = Math.max(p.x, left + min.w);
  if (handle.includes('n')) top = Math.min(p.y, bottom - min.h);
  if (handle.includes('s')) bottom = Math.max(p.y, top + min.h);

  if (keepAspect && start.w > 0 && start.h > 0) {
    const ratio = start.w / start.h;
    const corner = handle.length === 2;
    let w = right - left;
    let h = bottom - top;
    if (corner) {
      const scale = Math.max(w / start.w, h / start.h);
      w = start.w * scale;
      h = start.h * scale;
    } else if (handle === 'e' || handle === 'w') h = w / ratio;
    else w = h * ratio;
    if (w < min.w) {
      w = min.w;
      h = w / ratio;
    }
    if (h < min.h) {
      h = min.h;
      w = h * ratio;
    }
    if (corner) {
      left = handle.includes('w') ? start.x + start.w - w : start.x;
      top = handle.includes('n') ? start.y + start.h - h : start.y;
    } else if (handle === 'e') left = start.x;
    else if (handle === 'w') left = start.x + start.w - w;
    else if (handle === 'n') top = start.y + start.h - h;
    else if (handle === 's') top = start.y;
    if (handle === 'e' || handle === 'w') top = start.y + (start.h - h) / 2;
    if (handle === 'n' || handle === 's') left = start.x + (start.w - w) / 2;
    right = left + w;
    bottom = top + h;
  }
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/** Inside test that follows the real outline (an ellipse is not its bounding box). */
export function containsPoint(o, p) {
  const b = normBox(o);
  if (p.x < b.x || p.x > b.x + b.w || p.y < b.y || p.y > b.y + b.h) return false;
  if (o.type === 'ellipse') {
    const a = b.w / 2 || 1e-9;
    const c = b.h / 2 || 1e-9;
    return ((p.x - (b.x + a)) / a) ** 2 + ((p.y - (b.y + c)) / c) ** 2 <= 1;
  }
  return true;
}

/**
 * The top-most object under a world point that a connector may attach to (never connectors; frames only if `frames` is set).
 * `view` is a BoardView: ids are in drawing order, bottom first.
 */
export function pickObjectAt(view, p, { exclude = [], frames = false } = {}) {
  const ids = view.getIds();
  for (let i = ids.length - 1; i >= 0; i--) {
    const o = view.get(ids[i]);
    if (!o || exclude.includes(o.id) || o.type === 'connector' || (o.type === 'frame' && !frames)) continue;
    if (containsPoint(o, p)) return o;
  }
  return null;
}

/** Ids of the objects whose box touches a world rectangle (marquee selection). */
export function idsInBox(view, box) {
  const out = [];
  for (const id of view.getIds()) {
    const o = view.get(id);
    if (o && boxesIntersect(normBox(o), box)) out.push(id);
  }
  return out;
}

/** Drag from a to b as a box; with `circle`, force equal sides (the larger of the two) in the dragged direction. */
export function dragBox(a, b, { circle = false } = {}) {
  let dx = b.x - a.x;
  let dy = b.y - a.y;
  if (circle) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * side;
    dy = Math.sign(dy || 1) * side;
  }
  return { x: Math.min(a.x, a.x + dx), y: Math.min(a.y, a.y + dy), w: Math.abs(dx), h: Math.abs(dy) };
}
