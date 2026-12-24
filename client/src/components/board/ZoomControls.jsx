import { Maximize, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { fitContent, resetViewport, zoomIn, zoomOut } from '../../canvas/actions.js';
import { useCanvasStore } from '../../canvas/canvasStore.js';
import { formatZoom } from '../../canvas/viewport.js';

const btn = 'flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600';

export default function ZoomControls({ view }) {
  const scale = useCanvasStore((s) => s.viewport.scale);
  return (
    <div role="group" aria-label="Zoom" data-testid="zoom-controls" className="absolute bottom-4 right-4 z-10 flex items-center gap-0.5 rounded-xl border border-slate-200 bg-white/95 p-1 shadow-lg shadow-slate-900/5 backdrop-blur">
      <button type="button" className={btn} aria-label="Zoom out" title="Zoom out" data-testid="zoom-out" onClick={zoomOut}>
        <ZoomOut size={17} aria-hidden="true" />
      </button>
      <span data-testid="zoom-level" aria-live="polite" className="w-12 select-none text-center text-xs font-medium tabular-nums text-slate-700">
        {formatZoom(scale)}
      </span>
      <button type="button" className={btn} aria-label="Zoom in" title="Zoom in" data-testid="zoom-in" onClick={zoomIn}>
        <ZoomIn size={17} aria-hidden="true" />
      </button>
      <span className="mx-1 h-5 w-px bg-slate-200" aria-hidden="true" />
      <button type="button" className={btn} aria-label="Reset zoom to 100%" title="Reset zoom" data-testid="zoom-reset" onClick={resetViewport}>
        <RotateCcw size={16} aria-hidden="true" />
      </button>
      <button type="button" className={btn} aria-label="Fit to content" title="Fit to content" data-testid="zoom-fit" onClick={() => fitContent(view)}>
        <Maximize size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
