import { useEffect } from 'react';
import { useCanvasStore } from '../canvas/canvasStore.js';
import { screenToWorld } from '../canvas/viewport.js';
import { createCursorPublisher } from './presenceModel.js';

/**
 * Publishes THIS user's cursor (in world coordinates) and selection through the provider's awareness. Presence is never
 * written to the document, the undo history, the outbox or MySQL: it only travels as awareness frames and disappears with the
 * connection. The server stamps the identity; here we only say where we are and what we selected.
 *  - cursor: pointer moves over the canvas, throttled to about 16 a second and never repeated while still
 *  - cursor is cleared when the pointer leaves the canvas or the tab is hidden
 *  - after a reconnect (the server forgot us) the current state is announced again
 */
export function usePresencePublisher(provider, containerRef, enabled = true) {
  useEffect(() => {
    const el = containerRef.current;
    if (!provider || !el || !enabled) return undefined;
    const awareness = provider.awareness;
    const setField = (field, value) => {
      if (awareness.getLocalState() !== null) awareness.setLocalStateField(field, value);
    };
    const cursor = createCursorPublisher((p) => setField('cursor', p));
    let lastPoint = null;
    let inside = false;

    const move = (ev) => {
      const rect = el.getBoundingClientRect();
      lastPoint = screenToWorld(useCanvasStore.getState().viewport, { x: ev.clientX - rect.left, y: ev.clientY - rect.top });
      inside = true;
      cursor.push(lastPoint);
    };
    const leave = () => {
      inside = false;
      lastPoint = null;
      cursor.push(null);
    };
    const visibility = () => {
      if (document.hidden) leave();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerleave', leave);
    document.addEventListener('visibilitychange', visibility);

    const publishSelection = (ids) => setField('selection', ids.length ? ids.slice(0, 200) : null);
    const offSelection = useCanvasStore.subscribe((s, prev) => {
      if (s.selectedIds !== prev.selectedIds) publishSelection(s.selectedIds);
    });
    const announce = () => {
      cursor.reset();
      publishSelection(useCanvasStore.getState().selectedIds);
      if (inside && lastPoint) cursor.push(lastPoint);
    };
    const offReady = provider.on('ready', announce);
    announce();
    return () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerleave', leave);
      document.removeEventListener('visibilitychange', visibility);
      offSelection();
      offReady();
      cursor.cancel();
      setField('cursor', null);
      setField('selection', null);
    };
  }, [provider, containerRef, enabled]);
}
