/**
 * The one gesture that is in progress (a drag, a resize, a connector being drawn or moved). Anything that must stop it from
 * outside React (Escape, losing the right to write) calls cancelGesture().
 */
let active = null;

/** Register the running gesture: `cancel({restore})` must stop it; `restore` asks to put things back as they were. */
export function beginGesture(handle) {
  active = handle;
  return () => {
    if (active === handle) active = null;
  };
}

export const gestureActive = () => active !== null;

export function cancelGesture({ restore = true } = {}) {
  const g = active;
  if (!g) return false;
  active = null;
  g.cancel({ restore });
  return true;
}
