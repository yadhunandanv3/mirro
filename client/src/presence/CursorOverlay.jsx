import { useEffect, useRef } from 'react';
import { useCanvasStore } from '../canvas/canvasStore.js';
import { usePresenceSnapshot } from './usePresence.js';

/**
 * Remote cursors: plain DOM elements over the canvas, never part of the Konva scene, with `pointer-events: none` so they can
 * never block a click. React only renders WHO has a cursor (a name and a colour); the positions are updated here, outside
 * React, in an animation loop.
 *
 * Positions arrive in WORLD coordinates and are converted with THIS user's viewport on every frame, so they stay exactly on
 * the right spot of the board while the local user pans or zooms, and whatever viewport size or zoom the other person has.
 * Movement is smoothed in world space (each frame moves a fraction of the way to the newest position), so smoothing never makes
 * a cursor lag behind the board while it is panned.
 */
const SMOOTHING = 0.4;
const SETTLED = 0.05; // world units

export default function CursorOverlay({ store }) {
  const { cursorClients } = usePresenceSnapshot(store);
  const nodes = useRef(new Map()); // clientId -> element
  const shown = useRef(new Map()); // clientId -> { x, y } smoothed world position
  const frame = useRef(0);

  useEffect(() => {
    if (!store) return undefined;
    const tick = () => {
      frame.current = 0;
      const { viewport } = useCanvasStore.getState();
      let moving = false;
      for (const c of store.current()) {
        const el = nodes.current.get(c.clientId);
        if (!el) continue;
        const cur = shown.current.get(c.clientId) ?? { x: c.x, y: c.y };
        const dx = c.x - cur.x;
        const dy = c.y - cur.y;
        if (Math.abs(dx) > SETTLED || Math.abs(dy) > SETTLED) {
          cur.x += dx * SMOOTHING;
          cur.y += dy * SMOOTHING;
          moving = true;
        } else {
          cur.x = c.x;
          cur.y = c.y;
        }
        shown.current.set(c.clientId, cur);
        el.style.transform = `translate3d(${cur.x * viewport.scale + viewport.x}px, ${cur.y * viewport.scale + viewport.y}px, 0)`;
        el.style.visibility = 'visible';
      }
      if (moving) frame.current = requestAnimationFrame(tick);
    };
    const schedule = () => {
      if (!frame.current) frame.current = requestAnimationFrame(tick);
    };
    schedule();
    const offPositions = store.onPositions(schedule);
    const offViewport = useCanvasStore.subscribe((s, prev) => {
      if (s.viewport !== prev.viewport) schedule();
    });
    return () => {
      offPositions();
      offViewport();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [store, cursorClients]);

  // forget smoothed positions of people who are gone
  useEffect(() => {
    const alive = new Set(cursorClients.map((c) => c.clientId));
    for (const id of [...shown.current.keys()]) if (!alive.has(id)) shown.current.delete(id);
  }, [cursorClients]);

  return (
    <div aria-hidden="true" data-testid="remote-cursors" className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {cursorClients.map((c) => (
        <div
          key={c.clientId}
          ref={(el) => {
            if (el) nodes.current.set(c.clientId, el);
            else nodes.current.delete(c.clientId);
          }}
          data-testid="remote-cursor"
          data-user-id={c.userId}
          data-user-name={c.name}
          className="absolute left-0 top-0 will-change-transform"
          style={{ visibility: 'hidden' }}
        >
          <svg width="18" height="22" viewBox="0 0 18 22" className="drop-shadow" style={{ marginLeft: -2, marginTop: -2 }}>
            <path d="M2 1.5 L2 17 L6.2 13 L9.4 20 L12 18.8 L8.9 12 L14.5 12 Z" fill={c.color} stroke="#fff" strokeWidth="1.4" strokeLinejoin="round" />
          </svg>
          <span className="ml-3 -mt-1 inline-block max-w-[160px] truncate rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-none text-white shadow" style={{ backgroundColor: c.color }}>
            {c.name}
          </span>
        </div>
      ))}
    </div>
  );
}
