import { AlertTriangle, Check, FileImage, FileText, Image as ImageIcon, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useCanvasStore } from '../canvas/canvasStore.js';
import Modal from '../components/ui/Modal.jsx';
import Button from '../components/ui/Button.jsx';
import { ExportError } from './svgBuilder.js';
import { FORMATS, downloadBlob, exportBoard } from './exportBoard.js';

const CHOICES = [
  { id: 'png', icon: ImageIcon, note: 'A picture, best for slides and chat.' },
  { id: 'svg', icon: FileImage, note: 'Scalable vector drawing with real text.' },
  { id: 'pdf', icon: FileText, note: 'A4 page, landscape or portrait to fit.' },
];

const bytes = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * Export dialog (Phase 11A): format, scope (entire board or the selected objects), resolution for PNG and PDF. The file is made in this browser
 * from the board as it is shown here; nothing is sent anywhere. The board, the undo history and the view are never changed.
 */
export default function ExportDialog({ view, boardTitle, onClose }) {
  const selectedIds = useCanvasStore((s) => s.selectedIds);
  const selectedCount = selectedIds.filter((id) => view.get(id)).length;
  const total = view.getIds().length;
  const [format, setFormat] = useState('png');
  const [scope, setScope] = useState('board');
  const [scale, setScale] = useState(2);
  const [state, setState] = useState({ phase: 'idle' }); // idle | working | done | error
  const abort = useRef(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; abort.current?.abort(); }; }, []);
  useEffect(() => { if (scope === 'selection' && selectedCount === 0) setScope('board'); }, [scope, selectedCount]);

  const close = () => { abort.current?.abort(); onClose(); };
  const run = async () => {
    if (state.phase === 'working') return;
    const controller = new AbortController();
    abort.current = controller;
    setState({ phase: 'working' });
    try {
      const out = await exportBoard({ view, format, selectedIds: scope === 'selection' ? selectedIds : null, scale, title: boardTitle, signal: controller.signal });
      if (controller.signal.aborted || !mounted.current) return;
      downloadBlob(out.blob, out.filename);
      setState({ phase: 'done', out });
    } catch (err) {
      if (!mounted.current || err?.code === 'cancelled') return;
      setState({ phase: 'error', message: err instanceof ExportError ? err.message : 'The export failed. Try a smaller selection or another format.' });
    }
  };
  const working = state.phase === 'working';
  const raster = format !== 'svg';

  return (
    <Modal title="Export board" description="Create a file from this board. It is made in your browser and nothing is uploaded." onClose={close}>
      <div data-testid="export-dialog" data-state={state.phase}>
        <fieldset disabled={working} className="space-y-2">
          <legend className="mb-1.5 text-xs font-medium text-slate-600">Format</legend>
          <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Format">
            {CHOICES.map(({ id, icon: Icon, note }) => (
              <label key={id} className={`flex cursor-pointer flex-col gap-1 rounded-xl border p-3 text-sm transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-indigo-600 ${format === id ? 'border-indigo-500 bg-indigo-50' : 'border-slate-200 hover:bg-slate-50'}`}>
                <input type="radio" name="export-format" value={id} checked={format === id} onChange={() => { setFormat(id); setState({ phase: 'idle' }); }} data-testid={`export-format-${id}`} className="sr-only" />
                <span className="flex items-center gap-2 font-medium text-slate-900"><Icon size={16} aria-hidden="true" /> {FORMATS[id].label.split(' ')[0]}</span>
                <span className="text-xs text-slate-500">{note}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset disabled={working} className="mt-4">
          <legend className="mb-1.5 text-xs font-medium text-slate-600">What to export</legend>
          <label className="flex items-center gap-2 py-1 text-sm text-slate-800">
            <input type="radio" name="export-scope" checked={scope === 'board'} onChange={() => setScope('board')} data-testid="export-scope-board" />
            Entire board <span className="text-slate-500">({total} {total === 1 ? 'object' : 'objects'})</span>
          </label>
          <label className={`flex items-center gap-2 py-1 text-sm ${selectedCount ? 'text-slate-800' : 'text-slate-400'}`}>
            <input type="radio" name="export-scope" checked={scope === 'selection'} disabled={!selectedCount} onChange={() => setScope('selection')} data-testid="export-scope-selection" />
            Selected objects <span className={selectedCount ? 'text-slate-500' : ''}>({selectedCount ? `${selectedCount} selected` : 'nothing selected'})</span>
          </label>
        </fieldset>

        {raster && (
          <fieldset disabled={working} className="mt-4">
            <legend className="mb-1.5 text-xs font-medium text-slate-600">Resolution</legend>
            <div className="flex gap-4 text-sm text-slate-800">
              <label className="flex items-center gap-2"><input type="radio" name="export-scale" checked={scale === 1} onChange={() => setScale(1)} data-testid="export-scale-1" /> Standard</label>
              <label className="flex items-center gap-2"><input type="radio" name="export-scale" checked={scale === 2} onChange={() => setScale(2)} data-testid="export-scale-2" /> High (2×)</label>
            </div>
            <p className="mt-1 text-xs text-slate-500">Very large boards are scaled down automatically to stay within what the browser can create.</p>
          </fieldset>
        )}

        <div aria-live="polite" className="mt-4 min-h-[1.5rem]">
          {working && <p data-testid="export-working" className="flex items-center gap-2 text-sm text-slate-700"><Loader2 size={15} className="animate-spin" aria-hidden="true" /> Creating the file…</p>}
          {state.phase === 'done' && (
            <p data-testid="export-success" role="status" className="flex items-start gap-2 text-sm text-emerald-700">
              <Check size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>Saved <strong className="font-medium">{state.out.filename}</strong> ({bytes(state.out.blob.size)}{format === 'svg' ? '' : `, ${state.out.width}×${state.out.height} px`}). Check your downloads.{state.out.reduced && ' The resolution was reduced to fit the browser limits.'}</span>
            </p>
          )}
          {state.phase === 'error' && (
            <p data-testid="export-error" role="alert" className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900"><AlertTriangle size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> {state.message}</p>
          )}
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" data-testid="export-cancel" onClick={close}>{state.phase === 'done' ? 'Close' : 'Cancel'}</Button>
          <Button data-testid="export-run" loading={working} disabled={scope === 'selection' && !selectedCount} onClick={run} data-autofocus>Export</Button>
        </div>
      </div>
    </Modal>
  );
}
