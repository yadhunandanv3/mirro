import { AlertCircle, Check, Circle, Clock, Info, LayoutGrid, Loader2, Network, RotateCcw, Redo2, ScanSearch, Sparkles, StickyNote, Undo2, X, XCircle, FileText } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { AI_LIMITS } from '@mirro/shared/ai';
import { useCanvasStore } from '../canvas/canvasStore.js';
import { boundsOf, fitToBounds } from '../canvas/viewport.js';
import Button from '../components/ui/Button.jsx';
import { timeAgo } from '../lib/format.js';
import { aiErrorMessage, cancelAiJob, redoAiJob, startCluster, startDiagram, startSummary, undoAiJob } from './aiApi.js';
import { isActiveJob } from './useAiJobs.js';

const EXAMPLES = ['Draw a URL shortener architecture.', 'Design an e-commerce backend.', 'Draw a food delivery application architecture.'];
const STEPS = [
  ['queued', 'Queued'],
  ['reading', 'Reading board'],
  ['generating', 'Generating with Gemini'],
  ['validating', 'Validating response'],
  ['applying', 'Applying to board'],
];
const TYPE_META = { cluster: { icon: LayoutGrid, label: 'Cluster notes' }, diagram: { icon: Network, label: 'Diagram' }, summary: { icon: FileText, label: 'Board summary' } };

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function jobTitle(j) {
  if (j.type === 'cluster') return j.result?.meta?.themes ? `Grouped ${plural(j.request.notes, 'note')} into ${plural(j.result.meta.themes.length, 'theme')}` : `Cluster ${plural(j.request.notes, 'note')}`;
  if (j.type === 'diagram') return j.request.prompt;
  return 'Summarize board';
}

function jobDetail(j) {
  if (j.status !== 'succeeded' || !j.result) return null;
  if (j.result.empty) return j.result.message;
  const c = j.result.counts ?? {};
  if (j.type === 'diagram') return `${plural(j.result.meta?.nodes ?? 0, 'shape')} and ${plural(j.result.meta?.edges ?? 0, 'connector')}`;
  if (j.type === 'summary') return `${plural(j.result.summary?.actionItems?.length ?? 0, 'action item')} found${j.result.meta?.omitted ? `, ${j.result.meta.omitted} items left out (large board)` : ''}`;
  return c.moved != null ? `${plural(c.moved, 'note')} moved into ${plural(c.created, 'frame')}` : null;
}

const SKIP_TEXT = { edited_since: 'was edited since', changed_since: 'was changed since', deleted_by_human: 'was deleted by someone', changed_since_read: 'was moved or changed while the AI worked', missing: 'no longer exists', frame_missing: 'its frame no longer exists' };

function StageList({ job }) {
  const current = job.stage === 'waiting_quota' ? 'generating' : job.stage;
  const index = STEPS.findIndex(([k]) => k === current);
  const [, setNow] = useState(0);
  useEffect(() => {
    if (!job.retryAt) return undefined;
    const t = setInterval(() => setNow((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [job.retryAt]);
  const wait = job.retryAt ? Math.max(0, Math.round((new Date(job.retryAt).getTime() - Date.now()) / 1000)) : 0;
  return (
    <ol className="space-y-1.5" data-testid="ai-stages" data-stage={job.stage}>
      {STEPS.map(([key, label], i) => {
        const state = i < index ? 'done' : i === index ? 'current' : 'todo';
        return (
          <li key={key} data-step={key} data-state={state} className={`flex items-center gap-2 text-sm ${state === 'todo' ? 'text-slate-400' : state === 'current' ? 'font-medium text-indigo-700' : 'text-slate-600'}`}>
            {state === 'done' ? <Check size={15} className="text-emerald-600" aria-hidden="true" /> : state === 'current' ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />}
            {label}
          </li>
        );
      })}
      {job.stage === 'waiting_quota' && (
        <li data-testid="ai-quota-wait" className="mt-2 flex items-start gap-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
          <Clock size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            Waiting for the AI quota{wait ? ` — trying again in ${wait}s` : ''}. {job.error?.message}
          </span>
        </li>
      )}
      {job.stage === 'queued' && job.error && job.attempts > 0 && (
        <li data-testid="ai-retry-note" className="mt-2 flex items-start gap-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
          <Clock size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{job.error.message}</span>
        </li>
      )}
    </ol>
  );
}

function Skipped({ list }) {
  if (!list?.length) return null;
  return (
    <details className="mt-1.5 text-xs text-amber-800" data-testid="ai-skipped">
      <summary className="cursor-pointer">
        {plural(list.length, 'change')} skipped to protect work done meanwhile
      </summary>
      <ul className="mt-1 list-disc space-y-0.5 pl-4">
        {list.slice(0, 8).map((s, i) => (
          <li key={`${s.id}-${s.field ?? ''}-${i}`}>
            {s.type ?? 'object'}
            {s.field ? ` (${s.field})` : ''} {SKIP_TEXT[s.reason] ?? s.reason}
          </li>
        ))}
      </ul>
    </details>
  );
}

function JobRow({ job, busy, canRun, onUndo, onRedo, onZoom, onRetry, onCancel }) {
  const meta = TYPE_META[job.type];
  const Icon = meta.icon;
  const op = job.operation;
  const undone = op?.state === 'undone';
  const badge = isActiveJob(job)
    ? ['Working', 'bg-indigo-50 text-indigo-700']
    : job.status === 'succeeded'
      ? undone
        ? ['Undone', 'bg-amber-50 text-amber-800']
        : ['Done', 'bg-emerald-50 text-emerald-700']
      : job.status === 'canceled'
        ? ['Canceled', 'bg-slate-100 text-slate-600']
        : ['Failed', 'bg-rose-50 text-rose-700'];
  const detail = jobDetail(job);
  const skipped = op ? [...(op.skipped?.apply ?? []), ...(undone ? op.skipped?.undo ?? [] : op.skipped?.redo ?? [])] : [];
  const retryable = job.status === 'failed' && !['invalid_output', 'not_enough_notes', 'ai_unavailable', 'apply_rejected', 'provider_auth', 'provider_client'].includes(job.error?.code);
  return (
    <li data-testid="ai-job" data-job-id={job.id} data-type={job.type} data-status={job.status} data-op-state={op?.state ?? ''} className="rounded-xl border border-slate-200 bg-white p-3">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
          <Icon size={15} aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-slate-800" title={jobTitle(job)}>
            {jobTitle(job)}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
            <span className={`rounded-full px-2 py-0.5 font-medium ${badge[1]}`} data-testid="ai-job-badge">
              {badge[0]}
            </span>
            <span>{meta.label}</span>
            <span>{job.requestedBy?.name}</span>
            <span>{timeAgo(job.createdAt)}</span>
          </p>
        </div>
      </div>
      {isActiveJob(job) && (
        <div className="mt-3">
          <StageList job={job} />
          {canRun && (
            <Button variant="ghost" size="sm" className="mt-2" onClick={() => onCancel(job)} disabled={job.cancelRequested || busy} data-testid="ai-cancel">
              <X size={14} aria-hidden="true" /> {job.cancelRequested ? 'Canceling' : 'Cancel'}
            </Button>
          )}
        </div>
      )}
      {detail && <p className="mt-2 text-xs text-slate-600">{detail}</p>}
      {job.status === 'succeeded' && job.type === 'summary' && job.result?.summary?.summary && (
        <p className="mt-2 rounded-lg bg-slate-50 p-2 text-xs leading-relaxed text-slate-700" data-testid="ai-summary-text">
          {job.result.summary.summary}
        </p>
      )}
      {job.error && !isActiveJob(job) && (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-rose-700" data-testid="ai-error" data-code={job.error.code}>
          <AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" /> {job.error.message}
        </p>
      )}
      <Skipped list={skipped} />
      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {job.status === 'succeeded' && job.result?.bounds && !undone && (
          <Button variant="secondary" size="sm" onClick={() => onZoom(job)} data-testid="ai-zoom">
            <ScanSearch size={14} aria-hidden="true" /> Zoom to result
          </Button>
        )}
        {canRun && op?.canUndo && (
          <Button variant="secondary" size="sm" onClick={() => onUndo(job)} disabled={busy} data-testid="ai-undo">
            <Undo2 size={14} aria-hidden="true" /> Undo AI
          </Button>
        )}
        {canRun && op?.canRedo && (
          <Button variant="secondary" size="sm" onClick={() => onRedo(job)} disabled={busy} data-testid="ai-redo">
            <Redo2 size={14} aria-hidden="true" /> Redo AI
          </Button>
        )}
        {canRun && retryable && (
          <Button variant="secondary" size="sm" onClick={() => onRetry(job)} disabled={busy} data-testid="ai-retry">
            <RotateCcw size={14} aria-hidden="true" /> Try again
          </Button>
        )}
      </div>
    </li>
  );
}

/**
 * The Mirro AI side panel. It only starts jobs and shows them; everything else (the AI call, validation, applying the result,
 * undo and redo) happens on the server. Closing the panel never stops a job, and the board stays fully editable meanwhile.
 */
export default function AiPanel({ boardId, view, canRun, jobs, onClose, onToast }) {
  const selectedIds = useCanvasStore((s) => s.selectedIds);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const eligible = useMemo(() => selectedIds.filter((id) => view?.get(id)?.type === 'sticky'), [selectedIds, view]);
  const active = jobs.active;
  const blocked = Boolean(active) || busy || !canRun || !jobs.available;

  const run = async (fn) => {
    setBusy(true);
    setError(null);
    try {
      const out = await fn();
      if (out?.job) jobs.track(out.job);
      return out;
    } catch (err) {
      setError(aiErrorMessage(err));
      void jobs.refresh();
      return null;
    } finally {
      setBusy(false);
    }
  };

  const zoom = (job) => {
    const { size, setViewport } = useCanvasStore.getState();
    const b = job.result?.bounds;
    if (b) setViewport(fitToBounds(boundsOf([b]), size, 90)); // only the requesting browser's own view changes
  };
  const reverse = (fn, label) => async (job) => {
    const out = await run(async () => ({ job: null, ...(await fn(job.id)) }));
    await jobs.refresh();
    if (out?.result) onToast?.(label(out.result));
  };
  const retry = (job) => {
    if (job.type === 'cluster') return run(() => startCluster(boardId, job.request.selectedIds));
    if (job.type === 'diagram') return run(() => startDiagram(boardId, job.request.prompt, job.request.viewport ?? undefined));
    return run(() => startSummary(boardId));
  };
  /** The top-left corner of what this user currently sees, in board coordinates: new diagrams are placed near it. */
  const topLeft = () => {
    const { viewport } = useCanvasStore.getState();
    return { x: Math.round(-viewport.x / viewport.scale), y: Math.round(-viewport.y / viewport.scale) };
  };

  return (
    <aside data-testid="ai-panel" aria-label="Mirro AI" className="flex min-h-0 min-w-0 flex-1 flex-col border-b border-slate-200 bg-slate-50 last:border-b-0">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-4">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600 text-white">
          <Sparkles size={15} aria-hidden="true" />
        </span>
        <h2 className="flex-1 text-sm font-semibold text-slate-900">Mirro AI</h2>
        <button type="button" onClick={onClose} aria-label="Close Mirro AI" data-testid="ai-close" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600">
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {!canRun && (
          <p className="rounded-xl border border-slate-200 bg-white p-3 text-sm text-slate-600" data-testid="ai-readonly">
            You can see what Mirro AI adds to this board, but only editors can ask it to work.
          </p>
        )}
        {!jobs.available && (
          <p className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" data-testid="ai-unavailable">
            <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> AI is not set up on this server yet, so these actions are turned off.
          </p>
        )}
        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800" data-testid="ai-action-error">
            <XCircle size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> {error}
          </p>
        )}

        {canRun && (
          <>
            <section className="rounded-xl border border-slate-200 bg-white p-3.5" data-testid="ai-cluster-card">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <LayoutGrid size={16} className="text-indigo-600" aria-hidden="true" /> Cluster Notes
              </h3>
              <p className="mt-1 text-xs text-slate-500">Organize selected sticky notes into themes.</p>
              <p className="mt-2 flex items-center gap-1.5 text-xs font-medium text-slate-700" data-testid="ai-cluster-count" data-count={eligible.length}>
                <StickyNote size={14} aria-hidden="true" /> {plural(eligible.length, 'sticky note')} selected
              </p>
              {eligible.length < AI_LIMITS.clusterMinNotes && <p className="mt-1 text-xs text-slate-500">Select at least {AI_LIMITS.clusterMinNotes} sticky notes on the board.</p>}
              {eligible.length > AI_LIMITS.clusterMaxNotes && <p className="mt-1 text-xs text-rose-600">At most {AI_LIMITS.clusterMaxNotes} notes at a time.</p>}
              <Button size="sm" className="mt-3 w-full" disabled={blocked || eligible.length < AI_LIMITS.clusterMinNotes || eligible.length > AI_LIMITS.clusterMaxNotes} loading={busy} onClick={() => run(() => startCluster(boardId, eligible))} data-testid="ai-cluster-button">
                Cluster {eligible.length >= 2 ? plural(eligible.length, 'note') : 'notes'}
              </Button>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-3.5" data-testid="ai-diagram-card">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <Network size={16} className="text-indigo-600" aria-hidden="true" /> Generate Diagram
              </h3>
              <p className="mt-1 text-xs text-slate-500">Turn a description into editable shapes and connectors.</p>
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value.slice(0, AI_LIMITS.diagramPromptMax))}
                rows={3}
                placeholder="Describe the diagram you want"
                aria-label="Diagram description"
                data-testid="ai-diagram-prompt"
                className="mt-2.5 w-full resize-none rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-2 focus:outline-indigo-500/30"
              />
              <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
                <span data-testid="ai-diagram-chars">{prompt.length}/{AI_LIMITS.diagramPromptMax}</span>
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {EXAMPLES.map((ex) => (
                  <button key={ex} type="button" onClick={() => setPrompt(ex)} data-testid="ai-example" className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-left text-[11px] text-slate-600 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700">
                    {ex}
                  </button>
                ))}
              </div>
              <Button size="sm" className="mt-3 w-full" disabled={blocked || prompt.trim().length < 3} loading={busy} onClick={() => run(() => startDiagram(boardId, prompt.trim(), topLeft())).then((o) => o && setPrompt(''))} data-testid="ai-diagram-button">
                Generate diagram
              </Button>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-3.5" data-testid="ai-summary-card">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <FileText size={16} className="text-indigo-600" aria-hidden="true" /> Summarize Board
              </h3>
              <p className="mt-1 text-xs text-slate-500">Key points, decisions and action items, written as an editable frame. Uses the text of notes, shapes, text and frame titles.</p>
              <Button size="sm" className="mt-3 w-full" disabled={blocked} loading={busy} onClick={() => run(() => startSummary(boardId))} data-testid="ai-summary-button">
                Summarize board
              </Button>
            </section>
          </>
        )}

        <section aria-label="Recent AI activity">
          <h3 className="mb-2 flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-slate-500">
            Recent activity
            {jobs.quota && (
              <span className="font-normal normal-case tracking-normal text-slate-400" data-testid="ai-quota" title="Mirro uses the free Gemini tier. These counters are the application's own limits.">
                {jobs.quota.usedToday}/{jobs.quota.dailyLimit} today · {jobs.quota.usedLastMinute}/{jobs.quota.perMinuteLimit} this minute
              </span>
            )}
          </h3>
          {jobs.jobs.length === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-300 p-4 text-center text-xs text-slate-500" data-testid="ai-empty">
              {jobs.loaded ? 'Nothing yet. Results appear on the board and are listed here.' : 'Loading…'}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="ai-activity">
              {jobs.jobs.map((j) => (
                <JobRow
                  key={j.id}
                  job={j}
                  busy={busy}
                  canRun={canRun}
                  onZoom={zoom}
                  onRetry={retry}
                  onCancel={(job) => run(async () => ({ job: (await cancelAiJob(job.id)).job }))}
                  onUndo={reverse(undoAiJob, (r) => (r.idempotent ? 'Already undone' : r.skipped?.length ? `Undone, ${plural(r.skipped.length, 'change')} skipped` : 'AI change undone'))}
                  onRedo={reverse(redoAiJob, (r) => (r.idempotent ? 'Already restored' : r.skipped?.length ? `Restored, ${plural(r.skipped.length, 'change')} skipped` : 'AI change restored'))}
                />
              ))}
            </ul>
          )}
        </section>
      </div>

      <p className="flex shrink-0 items-start gap-2 border-t border-slate-200 bg-white px-4 py-2.5 text-[11px] leading-snug text-slate-500" data-testid="ai-privacy-note">
        <Info size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
        Relevant board content (the text of the notes, shapes or description you choose) is sent to Google Gemini to produce the result. No passwords, accounts or other boards are included.
      </p>
    </aside>
  );
}
