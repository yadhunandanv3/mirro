import { MessageSquare } from 'lucide-react';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useCanvasStore } from '../canvas/canvasStore.js';
import { worldToScreen } from '../canvas/viewport.js';
import { anchorOf } from './navigate.js';
import { useCommentsStore } from './commentsStore.js';

const never = () => () => {};

/** Which unresolved threads still have an anchor, and where (world coordinates). The result is stamped with the view version it was computed for. */
function collect(view, threads, version) {
  const out = [];
  const next = new Map();
  for (const [i, t] of threads.entries()) {
    if (t.resolved || t.deleted) continue;
    const w = anchorOf(view, t);
    if (!w) continue;
    next.set(t.id, w);
    out.push({ t, i });
  }
  return { out, next, version };
}
const MARGIN = 40;

/**
 * Comment markers: small DOM buttons over the canvas (not part of the Konva scene, so a poll never repaints the board).
 *
 * Which markers exist is decided by React, and only when the threads or the board's objects change. WHERE they are is not: pan and
 * zoom only move them, and they are moved here, outside React, with one transform write per marker in an animation frame (the same
 * technique as the remote cursors). With hundreds of markers this keeps a pan from re-rendering hundreds of elements per frame.
 * Each marker is computed from the object's CURRENT box in the BoardView, so it follows moves, resizes and frame moves; a thread whose
 * object is gone has no marker.
 */
export default function CommentMarkers({ view, threads, onOpen, activeId }) {
  const version = useSyncExternalStore(view ? view.subscribeAny : never, view ? view.getVersion : () => 0);
  const highlight = useCommentsStore((s) => s.highlightId);
  const draft = useCommentsStore((s) => s.draft);
  const nodes = useRef(new Map()); // thread id (or 'draft') -> element
  const anchors = useRef(new Map()); // thread id -> world point

  // `version` is the BoardView's change counter: the view is a mutable object, so the counter is what tells React that an object moved.
  // It is passed to collect() as the cache key, which is why the memo legitimately depends on it.
  const items = useMemo(() => {
    const { out, next } = collect(view, threads, version);
    anchors.current = next;
    return out;
  }, [threads, view, version]);

  const place = () => {
    const { viewport, size } = useCanvasStore.getState();
    for (const [id, w] of anchors.current) {
      const el = nodes.current.get(id);
      if (!el) continue;
      const p = worldToScreen(viewport, w);
      const on = p.x >= -MARGIN && p.y >= -MARGIN && p.x <= size.width + MARGIN && p.y <= size.height + MARGIN;
      el.style.display = on ? '' : 'none';
      if (on) el.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px) translate(-50%, -100%)`;
    }
    const d = nodes.current.get('draft');
    const dp = useCommentsStore.getState().draft?.point;
    if (d && dp) {
      const p = worldToScreen(viewport, dp);
      d.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px) translate(-50%, -100%)`;
    }
  };

  const frame = useRef(0);
  useEffect(() => {
    const schedule = () => {
      if (frame.current) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        place();
      });
    };
    schedule();
    const stop = useCanvasStore.subscribe((s, prev) => {
      if (s.viewport !== prev.viewport || s.size !== prev.size) schedule();
    });
    return () => {
      stop();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [items, draft]);

  const setNode = (id) => (el) => (el ? nodes.current.set(id, el) : nodes.current.delete(id));

  return (
    <div data-testid="comment-markers" className="pointer-events-none absolute inset-0 z-[5] overflow-hidden">
      {items.map(({ t, i }) => {
        const on = activeId === t.id || highlight === t.id;
        return (
          <button
            key={t.id}
            ref={setNode(t.id)}
            type="button"
            data-testid="comment-marker"
            data-thread-id={t.id}
            aria-label={`Comment thread ${i + 1} by ${t.author?.name ?? 'someone'}`}
            onClick={(e) => (e.stopPropagation(), onOpen(t))}
            style={{ display: 'none' }}
            className={`pointer-events-auto absolute left-0 top-0 flex h-7 min-w-7 items-center justify-center gap-0.5 rounded-full rounded-bl-none border-2 px-1.5 text-[11px] font-semibold will-change-transform [contain:layout_paint] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${on ? 'border-indigo-900 bg-indigo-600 text-white' : 'border-indigo-200 bg-indigo-500 text-white hover:bg-indigo-600'}`}
          >
            <MessageSquare size={12} aria-hidden="true" />
            {t.replies.length > 0 && <span>{t.replies.length + 1}</span>}
          </button>
        );
      })}
      {draft?.point && <span ref={setNode('draft')} data-testid="comment-draft-marker" className="pointer-events-none absolute left-0 top-0 h-7 w-7 rounded-full rounded-bl-none border-2 border-dashed border-indigo-600 bg-white/80" />}
    </div>
  );
}
