import { Redo2, Undo2 } from 'lucide-react';

const btn = 'flex h-7 w-7 items-center justify-center rounded-lg text-slate-600 transition-colors sm:h-8 sm:w-8 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-transparent';

/** Undo and redo of THIS user's own changes. Disabled for read-only roles and when there is nothing to undo or redo. */
export default function HistoryButtons({ history, canUndo, canRedo, canWrite }) {
  return (
    <div role="group" aria-label="History" className="flex shrink-0 items-center rounded-lg border border-slate-200 p-0.5">
      <button type="button" className={btn} data-testid="undo" aria-label="Undo" title="Undo (Ctrl+Z)" disabled={!canWrite || !canUndo} onClick={() => history?.undo()}>
        <Undo2 size={16} aria-hidden="true" />
      </button>
      <button type="button" className={btn} data-testid="redo" aria-label="Redo" title="Redo (Ctrl+Shift+Z or Ctrl+Y)" disabled={!canWrite || !canRedo} onClick={() => history?.redo()}>
        <Redo2 size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
