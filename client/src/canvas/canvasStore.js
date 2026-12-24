import { create } from 'zustand';
import { DEFAULT_VIEWPORT } from './viewport.js';

/**
 * EPHEMERAL interface state only. Canvas content lives in Yjs; nothing here is shared with other users or saved.
 */
export const TOOLS = Object.freeze({ SELECT: 'select', HAND: 'hand', STICKY: 'sticky', RECT: 'rect', ELLIPSE: 'ellipse', TEXT: 'text', CONNECTOR: 'connector', FRAME: 'frame', COMMENT: 'comment' });

/** Tools that create something when used (not available to read-only roles). */
export const CREATE_TOOLS = Object.freeze([TOOLS.STICKY, TOOLS.RECT, TOOLS.ELLIPSE, TOOLS.TEXT, TOOLS.CONNECTOR, TOOLS.FRAME]);

/** Below this zoom the canvas switches to simplified drawing (see ObjectNode and docs/PERFORMANCE.md). */
export const LOD_SCALE = 0.35;

const initial = () => ({
  tool: TOOLS.SELECT,
  selectedIds: [],
  viewport: { ...DEFAULT_VIEWPORT },
  size: { width: 0, height: 0 },
  editingId: null,
  editGroup: null, // undo group of the object being created and edited, so creating and typing is one undo step
  busy: false, // a drag, resize or connector gesture is running (hides the contextual toolbar)
  spaceDown: false,
  panning: false,
});

export const useCanvasStore = create((set) => ({
  ...initial(),
  reset: () => set(initial()),
  setTool: (tool) => set({ tool, editingId: null, editGroup: null }),
  select: (ids) => set({ selectedIds: ids }),
  clearSelection: () => set((s) => (s.selectedIds.length ? { selectedIds: [] } : s)),
  setViewport: (viewport) => set({ viewport }),
  setSize: (size) => set((s) => (s.size.width === size.width && s.size.height === size.height ? s : { size })),
  startEditing: (id, group = null) => set({ editingId: id, editGroup: group, selectedIds: [id], tool: TOOLS.SELECT }),
  stopEditing: () => set({ editingId: null, editGroup: null }),
  setBusy: (busy) => set((s) => (s.busy === busy ? s : { busy })),
  setSpace: (spaceDown) => set((s) => (s.spaceDown === spaceDown ? s : { spaceDown })),
  setPanning: (panning) => set((s) => (s.panning === panning ? s : { panning })),
}));
