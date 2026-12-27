import { ArrowUpRight, Circle, Frame, Hand, MessageSquarePlus, FileDown, LayoutTemplate, Mic, MousePointer2, Square, StickyNote, Type } from 'lucide-react';
import { CREATE_TOOLS, TOOLS, useCanvasStore } from '../../canvas/canvasStore.js';

const ITEMS = [
  { tool: TOOLS.SELECT, label: 'Select', key: 'V', icon: MousePointer2 },
  { tool: TOOLS.HAND, label: 'Hand (pan)', key: 'H', icon: Hand },
  { tool: TOOLS.STICKY, label: 'Sticky note', key: 'S', icon: StickyNote },
  { tool: TOOLS.RECT, label: 'Rectangle', key: 'R', icon: Square },
  { tool: TOOLS.ELLIPSE, label: 'Ellipse', key: 'O', icon: Circle },
  { tool: TOOLS.TEXT, label: 'Text', key: 'T', icon: Type },
  { tool: TOOLS.CONNECTOR, label: 'Connector', key: 'C', icon: ArrowUpRight },
  { tool: TOOLS.FRAME, label: 'Frame', key: 'F', icon: Frame },
  { tool: TOOLS.COMMENT, label: 'Comment', key: 'M', icon: MessageSquarePlus },
];

/** Floating tool palette. Tools that change the board are not offered to people who may only view it. */
export default function Toolbar({ canWrite, canComment = false, voiceOpen = false, onVoice = null, onExport = null, onTemplates = null }) {
  const tool = useCanvasStore((s) => s.tool);
  const setTool = useCanvasStore((s) => s.setTool);
  return (
    <div role="toolbar" aria-label="Canvas tools" aria-orientation="vertical" data-testid="toolbar" className="absolute left-4 top-1/2 z-10 flex max-h-[calc(100%-2rem)] -translate-y-1/2 flex-col gap-0.5 overflow-y-auto rounded-2xl border border-slate-200 bg-white/95 p-1.5 shadow-lg shadow-slate-900/5 backdrop-blur">
      {ITEMS.filter((i) => (i.tool === TOOLS.COMMENT ? canComment : canWrite || !CREATE_TOOLS.includes(i.tool))).map(({ tool: t, label, key, icon: Icon }, i) => (
        <div key={t} className="flex flex-col gap-0.5">
          {(i === 2 || t === TOOLS.COMMENT) && <span className="my-0.5 h-px bg-slate-200" aria-hidden="true" />}
          <button
            type="button"
            title={`${label} (${key})`}
            aria-label={label}
            aria-pressed={tool === t}
            aria-keyshortcuts={key}
            data-testid={`tool-${t}`}
            onClick={() => setTool(t)}
            className={`flex h-9 w-9 items-center justify-center rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600 ${tool === t ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}`}
          >
            <Icon size={18} aria-hidden="true" />
          </button>
        </div>
      ))}
      {((canWrite && (onVoice || onTemplates)) || onExport) && (
        <div className="flex flex-col gap-0.5">
          <span className="my-0.5 h-px bg-slate-200" aria-hidden="true" />
          {canWrite && onVoice && (
            <button
              type="button"
              title="Voice note"
              aria-label="Voice note"
              aria-pressed={voiceOpen}
              aria-haspopup="dialog"
              data-testid="voice-button"
              onClick={onVoice}
              className={`flex h-9 w-9 items-center justify-center rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600 ${voiceOpen ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
            >
              <Mic size={18} aria-hidden="true" />
            </button>
          )}
          {canWrite && onTemplates && (
            <button
              type="button"
              title="Templates"
              aria-label="Templates"
              aria-haspopup="dialog"
              data-testid="template-button"
              onClick={onTemplates}
              className="flex h-9 w-9 items-center justify-center rounded-xl text-slate-600 transition-colors hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600"
            >
              <LayoutTemplate size={18} aria-hidden="true" />
            </button>
          )}
          {onExport && (
            <button
              type="button"
              title="Export as PNG, SVG or PDF"
              aria-label="Export"
              aria-haspopup="dialog"
              data-testid="export-tool"
              onClick={onExport}
              className="flex h-9 w-9 items-center justify-center rounded-xl text-slate-600 transition-colors hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600"
            >
              <FileDown size={18} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
