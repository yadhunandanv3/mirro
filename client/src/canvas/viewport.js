/**
 * Viewport math. The viewport is { x, y, scale }: the screen position of world origin (0,0) and the zoom factor, so
 *   screen = world * scale + (x, y)        world = (screen - (x, y)) / scale
 * Everything stored in Yjs is in WORLD coordinates. Pan and zoom are local UI state and never touch the document.
 */
export const MIN_SCALE = 0.1;
export const MAX_SCALE = 4;
export const DEFAULT_VIEWPORT = Object.freeze({ x: 0, y: 0, scale: 1 });

export const clampScale = (s) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

export const screenToWorld = (vp, p) => ({ x: (p.x - vp.x) / vp.scale, y: (p.y - vp.y) / vp.scale });
export const worldToScreen = (vp, p) => ({ x: p.x * vp.scale + vp.x, y: p.y * vp.scale + vp.y });

/** New viewport with scale `next`, keeping the world point under `screenPoint` exactly where it is on screen. */
export function zoomAt(vp, screenPoint, next) {
  const scale = clampScale(next);
  const world = screenToWorld(vp, screenPoint);
  return { x: screenPoint.x - world.x * scale, y: screenPoint.y - world.y * scale, scale };
}

/** Mouse-wheel zoom: smooth and symmetric (zooming in then out by the same delta returns to the same scale). */
export const wheelScale = (scale, deltaY) => clampScale(scale * Math.exp(-deltaY * 0.0015));

export const STEP = 1.25;
export const zoomStep = (vp, size, direction) => zoomAt(vp, { x: size.width / 2, y: size.height / 2 }, direction > 0 ? vp.scale * STEP : vp.scale / STEP);

/** 100 % zoom around the centre of the screen. */
export const resetZoom = (vp, size) => zoomAt(vp, { x: size.width / 2, y: size.height / 2 }, 1);

/** Bounding box of rectangles ({x,y,w,h}); null when there are none. Negative sizes (connector directions) are normalised. */
export function boundsOf(rects) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    const x2 = r.x + r.w;
    const y2 = r.y + r.h;
    minX = Math.min(minX, r.x, x2);
    minY = Math.min(minY, r.y, y2);
    maxX = Math.max(maxX, r.x, x2);
    maxY = Math.max(maxY, r.y, y2);
  }
  return Number.isFinite(minX) ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null;
}

/** Viewport that shows `bounds` entirely, centred, with padding (never zoomed in beyond 100 %). */
export function fitToBounds(bounds, size, padding = 80) {
  if (!bounds || size.width <= 0 || size.height <= 0) return { ...DEFAULT_VIEWPORT };
  const availW = Math.max(1, size.width - padding * 2);
  const availH = Math.max(1, size.height - padding * 2);
  const scale = clampScale(Math.min(availW / Math.max(bounds.w, 1), availH / Math.max(bounds.h, 1), 1));
  return { scale, x: (size.width - bounds.w * scale) / 2 - bounds.x * scale, y: (size.height - bounds.h * scale) / 2 - bounds.y * scale };
}

/** Dotted background that follows pan and zoom: the dot spacing doubles when zoomed far out so dots never get too dense. */
export function dotGrid(vp, base = 24) {
  let gap = base * vp.scale;
  while (gap < 14) gap *= 2;
  const mod = (v) => ((v % gap) + gap) % gap;
  return { gap, offsetX: mod(vp.x), offsetY: mod(vp.y), radius: Math.min(1.6, Math.max(0.8, vp.scale)) };
}

export const formatZoom = (scale) => `${Math.round(scale * 100)}%`;

/** Normalised rectangle between two world points. */
export const rectBetween = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) });
