import { normBox } from '../canvas/geometry.js';
import { useCanvasStore } from '../canvas/canvasStore.js';
import { fitToBounds, worldToScreen } from '../canvas/viewport.js';

/** Anchor of a thread's marker in WORLD coordinates, or null when the object is gone (a missing object has no marker). */
export function anchorOf(view, thread) {
  if (thread.objectId) {
    const o = view?.get(thread.objectId);
    if (!o || !Number.isFinite(o.x) || !Number.isFinite(o.w)) return null;
    const b = normBox(o);
    return { x: b.x + b.w, y: b.y };
  }
  return thread.point ? { x: thread.point.x, y: thread.point.y } : null;
}

/** Select the object and bring it on screen only when it is not already visible (never changes the board, only this user's view). */
export function revealThread(view, thread) {
  const st = useCanvasStore.getState();
  if (thread.objectId) {
    const o = view?.get(thread.objectId);
    if (!o) return false;
    st.select([o.id]);
    const b = normBox(o);
    const a = worldToScreen(st.viewport, { x: b.x, y: b.y });
    const z = worldToScreen(st.viewport, { x: b.x + b.w, y: b.y + b.h });
    const visible = a.x >= 0 && a.y >= 0 && z.x <= st.size.width && z.y <= st.size.height;
    if (!visible) st.setViewport(fitToBounds(b, st.size, 160));
    return true;
  }
  if (thread.point) {
    const a = worldToScreen(st.viewport, thread.point);
    if (a.x < 0 || a.y < 0 || a.x > st.size.width || a.y > st.size.height) st.setViewport(fitToBounds({ x: thread.point.x - 200, y: thread.point.y - 150, w: 400, h: 300 }, st.size, 40));
    return true;
  }
  return false;
}
