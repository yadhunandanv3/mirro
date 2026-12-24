import { useEffect, useRef, useState } from 'react';
import { Arrow, Circle, Group, Layer, Rect } from 'react-konva';
import { handlePoints, minSizeOf, normBox, pickObjectAt, resizeBox, unionBox } from './geometry.js';
import { beginGesture } from './gestures.js';
import { useCanvasStore } from './canvasStore.js';
import { createThrottledWriter, reparentAfterResize, setBox, updateConnectorEnds } from './operations.js';
import { localOrigin } from '../realtime/origins.js';
import { screenToWorld } from './viewport.js';

const RESIZABLE = new Set(['sticky', 'rect', 'ellipse', 'text', 'frame']);
const CURSORS = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' };

/**
 * What sits on top of the objects while something is selected: eight resize handles for one resizable object, a bounding box
 * for a multi-selection and two end handles for a connector. Handles keep a constant SCREEN size at every zoom level.
 * Dragging a handle writes the new canonical box (x, y, w, h) at most every 50 ms and always writes the last one; the whole
 * gesture is one undo step. Escape, or losing the right to write, cancels it and puts the old box back.
 */
export default function SelectionOverlay({ view, doc, canWrite, containerRef }) {
  const selectedIds = useCanvasStore((s) => s.selectedIds);
  const editingId = useCanvasStore((s) => s.editingId);
  const scale = useCanvasStore((s) => s.viewport.scale);
  const tool = useCanvasStore((s) => s.tool);
  const [, bump] = useState(0);
  const [live, setLive] = useState(null); // { box } or { connector: { id, a, b, target } } while a handle is dragged
  const cleanup = useRef(null);

  // re-render when one of the SELECTED objects changes (a remote move, a resize); changes elsewhere on the board do not matter here
  const selectionKey = selectedIds.join('|');
  useEffect(() => {
    const offs = selectedIds.map((id) => view.subscribeObject(id, () => bump((n) => n + 1)));
    return () => offs.forEach((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, selectionKey]);
  useEffect(() => () => cleanup.current?.(), []);

  if (tool !== 'select' || editingId) return null;
  const items = selectedIds.map((id) => view.get(id)).filter(Boolean);
  if (!items.length) return null;

  const unit = 1 / scale;
  const handleSize = 9 * unit;
  const toWorld = (ev) => {
    const rect = containerRef.current.getBoundingClientRect();
    return screenToWorld(useCanvasStore.getState().viewport, { x: ev.clientX - rect.left, y: ev.clientY - rect.top });
  };

  const run = (move, up, cancelGesture) => {
    const onMove = (ev) => move(ev);
    const onUp = (ev) => {
      stop();
      up(ev);
    };
    const stop = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      end();
      cleanup.current = null;
      useCanvasStore.getState().setBusy(false);
    };
    const end = beginGesture({
      cancel: ({ restore }) => {
        stop();
        cancelGesture(restore);
      },
    });
    cleanup.current = stop;
    useCanvasStore.getState().setBusy(true);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // ---- resizing ----------------------------------------------------------------------------------------------------
  const startResize = (o, handle) => (e) => {
    if (!canWrite || e.evt.button > 0) return;
    e.cancelBubble = true;
    const start = { x: o.x, y: o.y, w: o.w, h: o.h };
    const origin = localOrigin('resize');
    const writer = createThrottledWriter((box) => setBox(doc, o.id, box, origin));
    const min = minSizeOf(o.type);
    let last = start;
    run(
      (ev) => {
        last = resizeBox(start, handle, toWorld(ev), { min, keepAspect: ev.shiftKey && handle.length === 2 });
        setLive({ box: last });
        writer.push(last);
      },
      () => {
        writer.flush(last);
        reparentAfterResize(doc, o.id, o.type, origin); // objects that are now inside (or no longer inside) a frame follow the centre rule
        setLive(null);
      },
      (restore) => {
        writer.cancel();
        if (restore) setBox(doc, o.id, start, origin);
        setLive(null);
      },
    );
  };

  // ---- connector ends ----------------------------------------------------------------------------------------------
  const startEnd = (o, which) => (e) => {
    if (!canWrite || e.evt.button > 0) return;
    e.cancelBubble = true;
    const a = { x: o.x, y: o.y };
    const b = { x: o.x + o.w, y: o.y + o.h };
    const origin = localOrigin('connector-end');
    let target = null;
    let point = which === 'from' ? a : b;
    run(
      (ev) => {
        point = toWorld(ev);
        target = pickObjectAt(view, point, { exclude: [o.id] });
        setLive({ connector: { id: o.id, a: which === 'from' ? point : a, b: which === 'to' ? point : b, target: target?.id ?? null } });
      },
      () => {
        setLive(null);
        const ref = target ? { id: target.id } : { x: Math.round(point.x), y: Math.round(point.y) };
        updateConnectorEnds(doc, o.id, which === 'from' ? { from: ref } : { to: ref }, origin);
      },
      () => setLive(null),
    );
  };

  const single = items.length === 1 ? items[0] : null;
  let body = null;

  if (single && single.type === 'connector') {
    const c = live?.connector;
    const a = c?.a ?? { x: single.x, y: single.y };
    const b = c?.b ?? { x: single.x + single.w, y: single.y + single.h };
    const target = c?.target ? view.get(c.target) : null;
    body = (
      <>
        {c && <Arrow points={[a.x, a.y, b.x, b.y]} stroke="#4F46E5" fill="#4F46E5" strokeWidth={2 * unit} dash={[6 * unit, 4 * unit]} pointerLength={10 * unit} pointerWidth={9 * unit} listening={false} />}
        {target && <Rect x={normBox(target).x - 4 * unit} y={normBox(target).y - 4 * unit} width={normBox(target).w + 8 * unit} height={normBox(target).h + 8 * unit} stroke="#4F46E5" strokeWidth={2 * unit} cornerRadius={8 * unit} listening={false} />}
        {canWrite &&
          [['from', a], ['to', b]].map(([which, p]) => (
            <Circle key={which} name={`end-${which}`} x={p.x} y={p.y} radius={6 * unit} fill="#FFFFFF" stroke="#4F46E5" strokeWidth={2 * unit} hitStrokeWidth={14 * unit} onMouseDown={startEnd(single, which)} onMouseEnter={(ev) => (ev.target.getStage().container().style.cursor = 'move')} onMouseLeave={(ev) => (ev.target.getStage().container().style.cursor = '')} />
          ))}
      </>
    );
  } else if (single && RESIZABLE.has(single.type)) {
    const box = live?.box ?? { x: single.x, y: single.y, w: single.w, h: single.h };
    const pts = handlePoints(box);
    body = (
      <>
        <Rect x={box.x} y={box.y} width={box.w} height={box.h} stroke="#4F46E5" strokeWidth={1.5 * unit} listening={false} />
        {canWrite &&
          Object.entries(pts).map(([name, p]) => (
            <Rect
              key={name}
              name={`handle-${name}`}
              x={p.x - handleSize / 2}
              y={p.y - handleSize / 2}
              width={handleSize}
              height={handleSize}
              fill="#FFFFFF"
              stroke="#4F46E5"
              strokeWidth={1.5 * unit}
              cornerRadius={2 * unit}
              hitStrokeWidth={8 * unit}
              onMouseDown={startResize(single, name)}
              onMouseEnter={(ev) => (ev.target.getStage().container().style.cursor = CURSORS[name])}
              onMouseLeave={(ev) => (ev.target.getStage().container().style.cursor = '')}
            />
          ))}
      </>
    );
  } else if (items.length > 1) {
    const box = unionBox(items.map(normBox));
    body = <Rect x={box.x - 6 * unit} y={box.y - 6 * unit} width={box.w + 12 * unit} height={box.h + 12 * unit} stroke="#4F46E5" strokeWidth={1.5 * unit} dash={[6 * unit, 4 * unit]} listening={false} />;
  }

  return (
    <Layer>
      <Group>{body}</Group>
    </Layer>
  );
}
