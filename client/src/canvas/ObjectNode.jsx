import { memo } from 'react';
import { Arrow, Ellipse, Group, Line, Rect, Text } from 'react-konva';
import { localOrigin } from '../realtime/origins.js';
import { useObject } from './hooks.js';
import { LOD_SCALE, TOOLS, useCanvasStore } from './canvasStore.js';
import { beginGesture } from './gestures.js';
import { createThrottledWriter, moveSelection } from './operations.js';

export const FONT = 'Inter, "Segoe UI", system-ui, sans-serif';
export const LINE_HEIGHT = 1.25;
export const DEFAULT_FONT_SIZE = 16;
export const PADDING = 12;

/** Types whose text (a frame's title) can be edited in place, and types that can be dragged. */
export const EDITABLE = new Set(['sticky', 'rect', 'ellipse', 'text', 'frame']);
export const MOVABLE = new Set(['sticky', 'rect', 'ellipse', 'text', 'frame']);

export const defaultFontSize = (o) => o.fontSize ?? (o.type === 'text' ? 20 : DEFAULT_FONT_SIZE);

/**
 * One canvas object. It subscribes to ITS OWN data only (and to whether it is selected, being edited or draggable), so a remote
 * change or a drag of one object never re-renders the other objects.
 */
function ObjectNode({ id, view, doc, canWrite }) {
  const o = useObject(view, id);
  const selected = useCanvasStore((s) => s.selectedIds.includes(id));
  const editing = useCanvasStore((s) => s.editingId === id);
  const movable = MOVABLE.has(o?.type);
  const canDrag = useCanvasStore((s) => canWrite && movable && s.tool === TOOLS.SELECT && !s.spaceDown && s.editingId !== id);
  const interactive = useCanvasStore((s) => (s.tool === TOOLS.SELECT || s.tool === TOOLS.CONNECTOR) && !s.spaceDown);
  // level of detail: far zoomed out, shadows, text and decorations are dropped (the stored objects are not touched)
  const lod = useCanvasStore((s) => s.viewport.scale < LOD_SCALE);
  // a zoomed-out frame keeps a readable title: its size is chosen from the zoom (only frames subscribe to it, and only in LOD)
  const frameZoom = useCanvasStore((s) => (o?.type === 'frame' && s.viewport.scale < LOD_SCALE ? s.viewport.scale : 1));
  if (!o) return null;

  const w = Math.max(o.w ?? 0, 1);
  const h = Math.max(o.h ?? 0, 1);
  const isSticky = o.type === 'sticky';
  const fill = o.fill ?? (isSticky ? '#FEF08A' : '#FFFFFF');
  const stroke = o.stroke ?? '#6366F1';
  const strokeWidth = o.strokeWidth ?? 2;
  const fontSize = defaultFontSize(o);
  const textColor = o.color ?? '#1e293b';
  const align = o.align ?? (isSticky || o.type === 'text' ? 'left' : 'center');

  const label =
    !editing && !lod && o.text !== '' ? (
      <Text
        x={PADDING}
        y={PADDING}
        width={Math.max(w - PADDING * 2, 1)}
        height={Math.max(h - PADDING * 2, 1)}
        text={o.text}
        fontFamily={FONT}
        fontSize={fontSize}
        lineHeight={LINE_HEIGHT}
        fill={textColor}
        align={align}
        verticalAlign={isSticky ? 'top' : 'middle'}
        wrap="word"
        ellipsis
        listening={false}
        perfectDrawEnabled={false}
      />
    ) : null;

  const select = (e) => {
    if (!interactive || e.evt?.button > 0) return;
    const st = useCanvasStore.getState();
    if (st.tool === TOOLS.CONNECTOR) return; // the connector tool handles the press itself
    e.cancelBubble = true;
    if (e.evt?.shiftKey) st.select(st.selectedIds.includes(id) ? st.selectedIds.filter((x) => x !== id) : [...st.selectedIds, id]);
    else if (!st.selectedIds.includes(id)) st.select([id]); // pressing inside an existing multi-selection keeps it (to drag it)
  };

  const onDragStart = (e) => {
    const st = useCanvasStore.getState();
    if (!st.selectedIds.includes(id)) st.select([id]);
    const picked = useCanvasStore.getState().selectedIds.filter((x) => view.get(x) && MOVABLE.has(view.get(x).type));
    // a frame carries its children along; a child that is selected as well is still moved only once
    const ids = new Set(picked);
    for (const f of picked) if (view.get(f).type === 'frame') for (const c of view.childrenOf(f)) ids.add(c);
    const origin = localOrigin('drag');
    const starts = new Map([...ids].map((x) => [x, { x: view.get(x).x, y: view.get(x).y }]));
    const node = e.target;
    const stage = node.getStage();
    // while dragging only positions are written (throttled); frame membership is decided once, with the final position
    const writer = createThrottledWriter((items) => moveSelection(doc, items, origin));
    const items = (dx, dy) => [...starts].map(([x, s]) => ({ id: x, x: s.x + dx, y: s.y + dy }));
    const drag = { cancelled: false, restore: true };
    st.setBusy(true);
    const end = beginGesture({
      cancel: ({ restore }) => {
        drag.cancelled = true;
        drag.restore = restore;
        node.stopDrag(); // fires dragend, which finishes the gesture
      },
    });
    const finish = (ev) => {
      end();
      useCanvasStore.getState().setBusy(false);
      const s0 = starts.get(id);
      if (drag.cancelled) {
        writer.cancel();
        if (drag.restore) moveSelection(doc, items(0, 0), origin);
        for (const [x, s] of starts) {
          const n = stage.findOne(`#obj-${x}`);
          if (n) n.position(drag.restore ? s : n.position());
        }
        return;
      }
      writer.cancel();
      moveSelection(doc, items(ev.target.x() - s0.x, ev.target.y() - s0.y), origin, { reparent: true }); // the final position is always written
    };
    const move = (ev) => {
      const s0 = starts.get(id);
      const dx = ev.target.x() - s0.x;
      const dy = ev.target.y() - s0.y;
      for (const [x, s] of starts) if (x !== id) stage.findOne(`#obj-${x}`)?.position({ x: s.x + dx, y: s.y + dy }); // everything that travels follows at once
      writer.push(items(dx, dy));
    };
    node.on('dragmove.mirro', move);
    node.on('dragend.mirro', (ev) => {
      node.off('dragmove.mirro');
      node.off('dragend.mirro');
      finish(ev);
    });
  };

  const edit = () => {
    if (canWrite && EDITABLE.has(o.type)) useCanvasStore.getState().startEditing(id);
  };

  let shape;
  if (o.type === 'connector') {
    const color = selected ? '#4F46E5' : (o.stroke ?? '#475569');
    shape = lod ? (
      <Line points={[0, 0, o.w ?? 0, o.h ?? 0]} stroke={color} strokeWidth={1.5} strokeScaleEnabled={false} listening={false} perfectDrawEnabled={false} />
    ) : (
      <Arrow
        points={[0, 0, o.w ?? 0, o.h ?? 0]}
        stroke={color}
        fill={color}
        strokeWidth={o.strokeWidth ?? 2}
        pointerLength={10 + (o.strokeWidth ?? 2) * 1.5}
        pointerWidth={9 + (o.strokeWidth ?? 2) * 1.5}
        hitStrokeWidth={16}
        perfectDrawEnabled={false}
      />
    );
  } else if (o.type === 'ellipse') {
    shape = (
      <>
        <Ellipse x={w / 2} y={h / 2} radiusX={w / 2} radiusY={h / 2} fill={o.fill ?? '#FFFFFF'} stroke={stroke} strokeWidth={strokeWidth} perfectDrawEnabled={false} />
        {label}
      </>
    );
  } else if (o.type === 'frame') {
    // The body does not listen (clicks inside an empty frame fall through to a marquee, and its children are above it anyway);
    // the border and the title are the handles for selecting and moving the frame.
    shape = (
      <>
        <Rect width={w} height={h} fill={o.fill ?? 'rgba(99,102,241,0.05)'} cornerRadius={8} listening={false} perfectDrawEnabled={false} />
        <Rect width={w} height={h} stroke={o.stroke ?? '#94A3B8'} strokeWidth={o.strokeWidth ?? 1.5} dash={lod ? undefined : [8, 5]} cornerRadius={8} fillEnabled={false} hitStrokeWidth={14} perfectDrawEnabled={false} />
        {!editing && o.text !== '' && !lod && <Text x={2} y={-24} width={Math.max(w, 40)} height={22} text={o.text} fontFamily={FONT} fontSize={15} fontStyle="bold" fill="#475569" ellipsis wrap="none" perfectDrawEnabled={false} />}
        {!editing && lod && o.text !== '' && <Text x={2} y={-22 / frameZoom} text={o.text} fontFamily={FONT} fontSize={14 / frameZoom} fontStyle="bold" fill="#475569" wrap="none" listening={false} perfectDrawEnabled={false} />}
      </>
    );
  } else if (o.type === 'text') {
    shape = (
      <>
        <Rect width={w} height={h} fill="rgba(255,255,255,0.001)" perfectDrawEnabled={false} />
        {!editing && !lod && o.text !== '' && <Text width={w} text={o.text} fontFamily={FONT} fontSize={fontSize} lineHeight={LINE_HEIGHT} fill={textColor} align={align} wrap="word" listening={false} perfectDrawEnabled={false} />}
      </>
    );
  } else {
    shape = (
      <>
        <Rect
          width={w}
          height={h}
          fill={fill}
          cornerRadius={isSticky ? 6 : 4}
          stroke={isSticky ? undefined : stroke}
          strokeWidth={isSticky ? 0 : strokeWidth}
          shadowColor="#0f172a"
          shadowEnabled={isSticky && !lod}
          shadowOpacity={isSticky ? 0.16 : 0}
          shadowBlur={isSticky ? 8 : 0}
          shadowOffsetY={isSticky ? 3 : 0}
          shadowForStrokeEnabled={false}
          perfectDrawEnabled={false}
        />
        {label}
      </>
    );
  }

  const outline = selected && o.type !== 'connector';
  return (
    <Group
      id={`obj-${id}`}
      x={o.x}
      y={o.y}
      name={`object-${o.type}`}
      draggable={canDrag}
      onMouseDown={select}
      onTouchStart={select}
      onDblClick={edit}
      onDblTap={edit}
      onDragStart={onDragStart}
    >
      {shape}
      {outline && <Rect x={-4} y={-4} width={w + 8} height={h + 8} stroke="#4F46E5" strokeWidth={1.5} strokeScaleEnabled={false} cornerRadius={8} listening={false} />}
    </Group>
  );
}

export default memo(ObjectNode);
