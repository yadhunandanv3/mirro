import { TOOLS, useCanvasStore } from './canvasStore.js';
import { boundsOf, fitToBounds, resetZoom, zoomStep } from './viewport.js';

/** Viewport actions shared by the zoom buttons and the keyboard. They only change local UI state, never the document. */
export const zoomIn = () => {
  const { viewport, size, setViewport } = useCanvasStore.getState();
  setViewport(zoomStep(viewport, size, 1));
};

export const zoomOut = () => {
  const { viewport, size, setViewport } = useCanvasStore.getState();
  setViewport(zoomStep(viewport, size, -1));
};

export const resetViewport = () => {
  const { viewport, size, setViewport } = useCanvasStore.getState();
  setViewport(resetZoom(viewport, size));
};

export function fitContent(view) {
  const { size, setViewport } = useCanvasStore.getState();
  const rects = view.getIds().map((id) => view.get(id)).filter(Boolean).map((o) => ({ x: o.x, y: o.y, w: o.w, h: o.h }));
  setViewport(fitToBounds(boundsOf(rects), size));
}

export { TOOLS };
