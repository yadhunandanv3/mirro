import { useEffect, useMemo, useRef, useState } from 'react';
import { Arrow, Ellipse, Layer, Rect, Stage } from 'react-konva';
import { OBJECT_DEFAULTS } from '@mirro/shared';
import { reportMounted } from '../e2e/helpers.js';
import { useCommentsStore } from '../comments/commentsStore.js';
import CursorOverlay from '../presence/CursorOverlay.jsx';
import RemoteSelections from '../presence/RemoteSelections.jsx';
import { usePresencePublisher } from '../presence/usePresencePublisher.js';
import { localOrigin } from '../realtime/origins.js';
import { CREATE_TOOLS, TOOLS, useCanvasStore } from './canvasStore.js';
import { copyObjects, duplicateObjects, hasClipboard, pasteObjects } from './clipboard.js';
import { cullBox, sameIds, visibleIds } from './culling.js';
import { dragBox, idsInBox, normBox, pickObjectAt } from './geometry.js';
import { cancelGesture, gestureActive } from './gestures.js';
import { useObjectIds } from './hooks.js';
import ObjectNode from './ObjectNode.jsx';
import SelectionOverlay from './SelectionOverlay.jsx';
import TextEditorOverlay from './TextEditorOverlay.jsx';
import { createConnector, createEllipse, createFrameShape, createRect, createSticky, createText, removeObjects } from './operations.js';
import { dotGrid, rectBetween, screenToWorld, wheelScale, zoomAt } from './viewport.js';

const CLICK_SLOP = 4; // pixels: below this a press-release is a click, not a drag
const isTyping = (target) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || Boolean(target.closest?.('[role=dialog]')));

/**
 * The infinite canvas: a Konva Stage sized to its container, transformed by the viewport (pan and zoom), with one ObjectNode per
 * object and a selection overlay on top. All pointer positions are converted to WORLD coordinates before they touch the
 * document. Gestures (pan, draw, marquee, connector) are kept in a ref; only their preview is React state.
 */
/** One re-render per animation frame after the board changed (a drag writes many times a second; culling re-checks bounds once per frame). */
function useFrameVersion(view) {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let raf = 0;
    const off = view.subscribeAny(() => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), setVersion((n) => n + 1)));
    });
    return () => {
      off();
      cancelAnimationFrame(raf);
    };
  }, [view]);
  return version;
}

export default function CanvasStage({ view, doc, canWrite, canComment = false, userId, history, provider, presence }) {
  const containerRef = useRef(null);
  const stageRef = useRef(null);
  const modeRef = useRef(null); // { type: 'pan'|'sticky'|'text'|'rect'|'ellipse'|'connector'|'marquee', ... }
  const lastPointer = useRef({ x: 0, y: 0 });
  const lastShift = useRef(false);
  const [preview, setPreview] = useState(null);

  const ids = useObjectIds(view);
  const version = useFrameVersion(view);
  const selectedIds = useCanvasStore((s) => s.selectedIds);
  const viewport = useCanvasStore((s) => s.viewport);
  const size = useCanvasStore((s) => s.size);
  const tool = useCanvasStore((s) => s.tool);
  const spaceDown = useCanvasStore((s) => s.spaceDown);
  const panning = useCanvasStore((s) => s.panning);
  const editingId = useCanvasStore((s) => s.editingId);
  const editGroup = useCanvasStore((s) => s.editGroup);
  const lastEdit = useRef({ id: null, group: null });


  // ---- viewport culling: mount only what can be seen (plus a margin); the document keeps everything ------------------------
  const box = cullBox(viewport, size);
  const boxKey = `${box.x}|${box.y}|${box.w}|${box.h}`;
  const keepKey = `${selectedIds.join(',')}|${editingId ?? ''}`;
  const lastVisible = useRef([]);
  const visible = useMemo(() => {
    const next = size.width ? visibleIds(view, box, [...selectedIds, ...(editingId ? [editingId] : [])]) : [];
    if (sameIds(next, lastVisible.current)) return lastVisible.current;
    lastVisible.current = next;
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, boxKey, keepKey, ids, version, size.width]);
  useEffect(() => reportMounted(visible.length), [visible]); // test hook: how many objects are mounted

  usePresencePublisher(provider, containerRef, Boolean(provider));

  // ---- size ----------------------------------------------------------------------------------------------------
  useEffect(() => {
    const el = containerRef.current;
    const measure = () => useCanvasStore.getState().setSize({ width: Math.round(el.clientWidth), height: Math.round(el.clientHeight) });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---- losing the right to write ends whatever the user was doing ------------------------------------------------
  useEffect(() => {
    if (canWrite) return;
    cancelGesture({ restore: false });
    const mode = modeRef.current;
    if (mode && mode.type !== 'pan' && mode.type !== 'marquee') modeRef.current = null;
    setPreview(null);
    const s = useCanvasStore.getState();
    s.stopEditing();
    s.setBusy(false);
    if (CREATE_TOOLS.includes(s.tool)) s.setTool(TOOLS.SELECT);
  }, [canWrite]);

  // losing the right to comment leaves the comment tool (a viewer never has it)
  useEffect(() => {
    if (!canComment && useCanvasStore.getState().tool === TOOLS.COMMENT) useCanvasStore.getState().setTool(TOOLS.SELECT);
  }, [canComment]);

  // A standalone text object that was left empty is not kept: removed in the same undo group as its creation, so no empty step
  // remains. (Done here, not in the editor's unmount, because React StrictMode unmounts and remounts effects in development.)
  useEffect(() => {
    const prev = lastEdit.current;
    lastEdit.current = { id: editingId, group: editGroup ?? (editingId === prev.id ? prev.group : null) };
    if (prev.id && prev.id !== editingId && canWrite) {
      const o = view.get(prev.id);
      if (o?.type === 'text' && o.text === '') removeObjects(doc, [prev.id], prev.group ? localOrigin('create', prev.group) : undefined);
    }
  }, [editingId, editGroup, view, doc, canWrite]);

  // ---- gestures ------------------------------------------------------------------------------------------------
  const world = (p) => screenToWorld(useCanvasStore.getState().viewport, p);

  const afterCreate = (id, { edit = false, group = null } = {}) => {
    const st = useCanvasStore.getState();
    st.select([id]);
    st.setTool(TOOLS.SELECT);
    if (edit) st.startEditing(id, group);
  };

  const finishGesture = (ev) => {
    const mode = modeRef.current;
    modeRef.current = null;
    if (!mode) return;
    const st = useCanvasStore.getState();
    if (mode.type === 'pan') {
      st.setPanning(false);
      return;
    }
    setPreview(null);
    const p = lastPointer.current;
    const moved = Math.hypot(p.x - mode.start.x, p.y - mode.start.y);
    const shift = ev?.shiftKey ?? lastShift.current;

    if (mode.type === 'marquee') {
      if (moved < CLICK_SLOP) {
        if (!mode.shift) st.clearSelection();
        return;
      }
      const hit = idsInBox(view, rectBetween(world(mode.start), world(p)));
      st.select(mode.shift ? [...new Set([...st.selectedIds, ...hit])] : hit);
      return;
    }
    if (!canWrite) return;
    const a = world(mode.start);
    if (mode.type === 'sticky') {
      const origin = localOrigin('create-sticky');
      afterCreate(createSticky(doc, a, { userId, origin }), { edit: true, group: origin.group });
    } else if (mode.type === 'text') {
      const origin = localOrigin('create-text');
      afterCreate(createText(doc, a, { userId, origin }), { edit: true, group: origin.group });
    } else if (mode.type === 'frame') {
      const d = OBJECT_DEFAULTS.frame;
      const raw = moved < CLICK_SLOP ? { x: a.x - d.w / 2, y: a.y - d.h / 2, w: d.w, h: d.h } : dragBox(a, world(p));
      const origin = localOrigin('create-frame');
      afterCreate(createFrameShape(doc, { ...raw, w: Math.max(raw.w, 60), h: Math.max(raw.h, 40) }, { userId, origin }), { edit: true, group: origin.group });
    } else if (mode.type === 'rect' || mode.type === 'ellipse') {
      const d = OBJECT_DEFAULTS[mode.type];
      let box = moved < CLICK_SLOP ? { x: a.x - d.w / 2, y: a.y - d.h / 2, w: d.w, h: d.h } : dragBox(a, world(p), { circle: mode.type === 'ellipse' && shift });
      box = { ...box, w: Math.max(box.w, 8), h: Math.max(box.h, 8) };
      afterCreate((mode.type === 'rect' ? createRect : createEllipse)(doc, box, { userId }));
    } else if (mode.type === 'connector') {
      if (moved < 6) return;
      const b = world(p);
      const targetEnd = pickObjectAt(view, b);
      const from = mode.startObj ? { id: mode.startObj.id, x: a.x, y: a.y } : { x: a.x, y: a.y };
      const to = targetEnd && targetEnd.id !== mode.startObj?.id ? { id: targetEnd.id, x: b.x, y: b.y } : { x: b.x, y: b.y };
      afterCreate(createConnector(doc, from, to, { userId }));
    }
  };

  const onMouseDown = (e) => {
    const stage = stageRef.current;
    const p = stage.getPointerPosition();
    if (!p) return;
    lastPointer.current = p;
    lastShift.current = e.evt.shiftKey;
    const st = useCanvasStore.getState();
    const evt = e.evt;
    if (st.tool === TOOLS.HAND || st.spaceDown || evt.button === 1) {
      evt.preventDefault?.();
      modeRef.current = { type: 'pan', last: p, start: p };
      st.setPanning(true);
      return;
    }
    if (evt.button > 0) return;
    if (st.editingId) st.stopEditing();
    const tl = st.tool;
    if (tl === TOOLS.COMMENT) {
      // A comment is anchored to the object under the pointer (by its stable id) or, on empty canvas, to a point. Nothing is written to the board.
      if (!canComment) return;
      const w = world(p);
      const hit = pickObjectAt(view, w, { frames: true });
      useCommentsStore.getState().startDraft(hit ? { objectId: hit.id } : { point: { x: Math.round(w.x * 10) / 10, y: Math.round(w.y * 10) / 10 } });
      if (hit) st.select([hit.id]);
      return;
    }
    if (CREATE_TOOLS.includes(tl)) {
      if (!canWrite) return;
      if (tl === TOOLS.CONNECTOR) {
        const startObj = pickObjectAt(view, world(p));
        modeRef.current = { type: 'connector', start: p, startObj };
        setPreview({ kind: 'connector', a: world(p), b: world(p), startId: startObj?.id ?? null, targetId: null });
      } else {
        modeRef.current = { type: tl, start: p };
        if (tl === TOOLS.RECT || tl === TOOLS.ELLIPSE || tl === TOOLS.FRAME) setPreview({ kind: tl, box: dragBox(world(p), world(p)) });
      }
      return;
    }
    if (tl === TOOLS.SELECT && e.target === stage) {
      modeRef.current = { type: 'marquee', start: p, shift: evt.shiftKey };
      setPreview({ kind: 'marquee', box: dragBox(world(p), world(p)) });
    }
  };

  const onMouseMove = (e) => {
    const p = stageRef.current.getPointerPosition();
    if (!p) return;
    lastPointer.current = p;
    lastShift.current = e.evt?.shiftKey ?? false;
    const mode = modeRef.current;
    if (!mode) return;
    if (mode.type === 'pan') {
      const st = useCanvasStore.getState();
      st.setViewport({ ...st.viewport, x: st.viewport.x + p.x - mode.last.x, y: st.viewport.y + p.y - mode.last.y });
      mode.last = p;
    } else if (mode.type === 'rect' || mode.type === 'ellipse' || mode.type === 'frame') {
      setPreview({ kind: mode.type, box: dragBox(world(mode.start), world(p), { circle: mode.type === 'ellipse' && lastShift.current }) });
    } else if (mode.type === 'marquee') {
      setPreview({ kind: 'marquee', box: dragBox(world(mode.start), world(p)) });
    } else if (mode.type === 'connector') {
      const b = world(p);
      const target = pickObjectAt(view, b);
      setPreview({ kind: 'connector', a: world(mode.start), b, startId: mode.startObj?.id ?? null, targetId: target && target.id !== mode.startObj?.id ? target.id : null });
    }
  };

  // A gesture that ends with the pointer outside the canvas must still end.
  useEffect(() => {
    const up = (ev) => finishGesture(ev);
    window.addEventListener('mouseup', up);
    window.addEventListener('touchend', up);
    return () => {
      window.removeEventListener('mouseup', up);
      window.removeEventListener('touchend', up);
    };
  });

  const onWheel = (e) => {
    e.evt.preventDefault();
    const p = stageRef.current.getPointerPosition();
    if (!p) return;
    const st = useCanvasStore.getState();
    const dy = Math.max(-120, Math.min(120, e.evt.deltaMode === 1 ? e.evt.deltaY * 16 : e.evt.deltaY));
    st.setViewport(zoomAt(st.viewport, p, wheelScale(st.viewport.scale, dy)));
  };

  // ---- keyboard ------------------------------------------------------------------------------------------------
  useEffect(() => {
    const cancelInteraction = () => {
      if (cancelGesture({ restore: true })) return;
      if (modeRef.current) {
        const wasPan = modeRef.current.type === 'pan';
        modeRef.current = null;
        setPreview(null);
        if (wasPan) useCanvasStore.getState().setPanning(false);
        return;
      }
      const st = useCanvasStore.getState();
      if (st.editingId) st.stopEditing();
      else if (st.tool !== TOOLS.SELECT) st.setTool(TOOLS.SELECT);
      else st.clearSelection();
    };
    const TOOL_KEYS = { v: TOOLS.SELECT, h: TOOLS.HAND, s: TOOLS.STICKY, r: TOOLS.RECT, o: TOOLS.ELLIPSE, t: TOOLS.TEXT, c: TOOLS.CONNECTOR, f: TOOLS.FRAME, m: TOOLS.COMMENT };

    const keydown = (e) => {
      if (isTyping(e.target)) return;
      const st = useCanvasStore.getState();
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (e.code === 'Space' && !mod) {
        e.preventDefault();
        st.setSpace(true);
        return;
      }
      if (e.key === 'Escape') return cancelInteraction();
      if (mod) {
        if (key === 'a') {
          e.preventDefault();
          st.select(view.getIds());
        } else if (key === 'c') {
          if (st.selectedIds.length) {
            e.preventDefault();
            copyObjects(doc, null, st.selectedIds);
          }
        } else if (key === 'v') {
          if (canWrite && hasClipboard()) {
            e.preventDefault();
            st.select(pasteObjects(doc, { userId }));
          }
        } else if (key === 'd') {
          e.preventDefault();
          if (canWrite && st.selectedIds.length) st.select(duplicateObjects(doc, st.selectedIds, { userId }));
        } else if (key === 'z' && !e.shiftKey) {
          e.preventDefault();
          if (canWrite && !gestureActive()) history?.undo();
        } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
          e.preventDefault();
          if (canWrite && !gestureActive()) history?.redo();
        }
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && st.selectedIds.length) {
        e.preventDefault();
        if (canWrite && !gestureActive()) {
          removeObjects(doc, st.selectedIds);
          st.select([]);
        }
        return;
      }
      if (e.altKey) return;
      const next = TOOL_KEYS[key];
      if (next && (next === TOOLS.COMMENT ? canComment : canWrite || !CREATE_TOOLS.includes(next))) st.setTool(next);
    };
    const keyup = (e) => {
      if (e.code === 'Space') useCanvasStore.getState().setSpace(false);
    };
    const blur = () => useCanvasStore.getState().setSpace(false);
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
      window.removeEventListener('blur', blur);
    };
  }, [canWrite, canComment, doc, view, history, userId]);

  // objects removed by someone else (or by undo) must not stay selected
  useEffect(() => {
    const st = useCanvasStore.getState();
    const alive = st.selectedIds.filter((id) => view.get(id));
    if (alive.length !== st.selectedIds.length) st.select(alive);
  }, [ids, view]);

  const grid = dotGrid(viewport);
  const cursor = panning ? 'grabbing' : tool === TOOLS.HAND || spaceDown ? 'grab' : CREATE_TOOLS.includes(tool) && tool !== TOOLS.TEXT ? 'crosshair' : tool === TOOLS.TEXT ? 'text' : tool === TOOLS.COMMENT ? 'crosshair' : 'default';
  const unit = 1 / viewport.scale;

  const renderPreview = () => {
    if (!preview) return null;
    if (preview.kind === 'connector') {
      const target = preview.targetId ? view.get(preview.targetId) : null;
      const start = preview.startId ? view.get(preview.startId) : null;
      const hl = (o) => o && <Rect x={normBox(o).x - 4 * unit} y={normBox(o).y - 4 * unit} width={normBox(o).w + 8 * unit} height={normBox(o).h + 8 * unit} stroke="#4F46E5" strokeWidth={2 * unit} cornerRadius={8 * unit} listening={false} />;
      return (
        <>
          {hl(start)}
          {hl(target)}
          <Arrow points={[preview.a.x, preview.a.y, preview.b.x, preview.b.y]} stroke="#4F46E5" fill="#4F46E5" strokeWidth={2 * unit} dash={[6 * unit, 4 * unit]} pointerLength={10 * unit} pointerWidth={9 * unit} listening={false} />
        </>
      );
    }
    const b = preview.box;
    const common = { stroke: '#4F46E5', strokeWidth: 2, strokeScaleEnabled: false, dash: [6, 4], fill: 'rgba(99,102,241,0.08)', listening: false };
    if (preview.kind === 'ellipse') return <Ellipse x={b.x + b.w / 2} y={b.y + b.h / 2} radiusX={b.w / 2} radiusY={b.h / 2} {...common} />;
    return <Rect x={b.x} y={b.y} width={b.w} height={b.h} {...common} />;
  };

  return (
    <div
      ref={containerRef}
      data-testid="canvas-container"
      data-tool={tool}
      data-scale={viewport.scale.toFixed(3)}
      className="absolute inset-0 overflow-hidden bg-white"
      style={{
        cursor,
        backgroundImage: 'radial-gradient(circle, #cbd5e1 var(--dot), transparent calc(var(--dot) + 0.5px))',
        '--dot': `${grid.radius}px`,
        backgroundSize: `${grid.gap}px ${grid.gap}px`,
        backgroundPosition: `${grid.offsetX}px ${grid.offsetY}px`,
      }}
    >
      {size.width > 0 && (
        <Stage
          ref={stageRef}
          width={size.width}
          height={size.height}
          x={viewport.x}
          y={viewport.y}
          scaleX={viewport.scale}
          scaleY={viewport.scale}
          onMouseDown={onMouseDown}
          onTouchStart={onMouseDown}
          onMouseMove={onMouseMove}
          onTouchMove={onMouseMove}
          onWheel={onWheel}
        >
          <Layer listening={!panning}>
            {visible.map((id) => (
              <ObjectNode key={id} id={id} view={view} doc={doc} canWrite={canWrite} />
            ))}
            {renderPreview()}
          </Layer>
          {presence && <RemoteSelections store={presence} view={view} scale={viewport.scale} />}
          <SelectionOverlay view={view} doc={doc} canWrite={canWrite} containerRef={containerRef} />
        </Stage>
      )}
      {presence && <CursorOverlay store={presence} />}
      {editingId && <TextEditorOverlay key={editingId} id={editingId} view={view} doc={doc} viewport={viewport} />}
    </div>
  );
}
