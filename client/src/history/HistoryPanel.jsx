import { AlertCircle, Bot, Clock, History, Loader2, RotateCcw, Save, Undo2, User, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { VERSION_NAME_MAX } from '@mirro/shared';
import Button from '../components/ui/Button.jsx';
import Modal from '../components/ui/Modal.jsx';
import { timeAgo } from '../lib/format.js';
import { toast } from '../stores/toastStore.js';
import { listVersions, restoreVersion, saveVersion, versionErrorMessage } from './versionsApi.js';

const KIND = {
  auto: { label: 'Automatic', cls: 'bg-slate-100 text-slate-700', icon: Clock },
  manual: { label: 'Saved', cls: 'bg-indigo-50 text-indigo-700', icon: User },
  pre_restore: { label: 'Before restore', cls: 'bg-amber-50 text-amber-800', icon: Undo2 },
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const stamp = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Version history. Everybody who can open the board sees the list; editors and owners may save and restore. A restore changes the
 * board for every collaborator, so it always goes through a confirmation, and every restore saves a "Before restore" copy first,
 * which is what "Undo restore" restores. No preview yet (the optional feature is deliberately not built).
 */
export default function HistoryPanel({ boardId, canEdit, provider, onClose }) {
  const [state, setState] = useState({ loading: true, error: null, versions: [], currentSeq: 0 });
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(null); // the version about to be restored
  const [restoring, setRestoring] = useState(false);
  const [lastRestore, setLastRestore] = useState(null); // { name, preRestoreVersionId }
  const [actionError, setActionError] = useState(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true; // React StrictMode mounts, unmounts and remounts in development: the flag must come back to true
    return () => void (alive.current = false);
  }, []);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const data = await listVersions(boardId);
        if (alive.current) setState({ loading: false, error: null, versions: data.versions, currentSeq: data.currentSeq });
      } catch (err) {
        if (alive.current) setState((s) => ({ ...s, loading: false, error: versionErrorMessage(err) }));
      }
    },
    [boardId],
  );
  useEffect(() => {
    void load();
  }, [load]);
  // somebody else restored (or the board was restored while we were away): the list changes under us
  useEffect(() => provider?.on('restored', () => void load(true)), [provider, load]);

  const save = async (event) => {
    event.preventDefault();
    const label = name.trim();
    if (!label || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      await saveVersion(boardId, label);
      setName('');
      toast.success(`Saved version "${label}"`);
      await load(true);
    } catch (err) {
      setActionError(versionErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  /** Open the confirmation. For "undo restore" the list is re-read first, so the warning about newer changes is current. */
  const ask = async (version) => {
    let v = version;
    if (v.kind === 'pre_restore') {
      try {
        const data = await listVersions(boardId);
        if (alive.current) setState({ loading: false, error: null, versions: data.versions, currentSeq: data.currentSeq });
        v = data.versions.find((x) => x.id === v.id) ?? v;
      } catch {
        /* keep the data we have: the warning may then be out of date, the restore itself is still safe */
      }
    }
    setConfirm(v);
  };

  const doRestore = async () => {
    const version = confirm;
    setRestoring(true);
    setActionError(null);
    try {
      const out = await restoreVersion(boardId, version.id);
      setConfirm(null);
      setLastRestore({ name: version.name, kind: version.kind, preRestoreVersionId: out.preRestoreVersionId });
      toast.success(version.kind === 'pre_restore' ? 'Restore undone' : `Restored "${version.name}"`);
      await load(true);
    } catch (err) {
      setConfirm(null);
      setActionError(versionErrorMessage(err));
      void load(true);
    } finally {
      setRestoring(false);
    }
  };

  const undoTarget = lastRestore && state.versions.find((v) => v.id === lastRestore.preRestoreVersionId);

  return (
    <aside data-testid="history-panel" aria-label="Version history" className="flex min-h-0 min-w-0 flex-1 flex-col border-b border-slate-200 bg-slate-50 last:border-b-0">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-4">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
          <History size={15} aria-hidden="true" />
        </span>
        <h2 className="flex-1 text-sm font-semibold text-slate-900">Version history</h2>
        <button type="button" onClick={onClose} aria-label="Close version history" data-testid="history-close" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600">
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {canEdit ? (
          <form onSubmit={save} className="rounded-xl border border-slate-200 bg-white p-3.5" data-testid="history-save-form">
            <h3 className="text-sm font-semibold text-slate-900">Save current version</h3>
            <p className="mt-1 text-xs text-slate-500">Keeps a copy of the board as it is now. You can restore it later.</p>
            <input
              value={name}
              onChange={(e) => setName(e.target.value.slice(0, VERSION_NAME_MAX))}
              placeholder="Name this version, e.g. Before the workshop"
              aria-label="Version name"
              data-testid="history-name"
              className="mt-2.5 h-9 w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-2 focus:outline-indigo-500/30"
            />
            <Button type="submit" size="sm" className="mt-2.5 w-full" disabled={!name.trim() || saving} loading={saving} data-testid="history-save">
              <Save size={14} aria-hidden="true" /> Save version
            </Button>
          </form>
        ) : (
          <p className="rounded-xl border border-slate-200 bg-white p-3 text-sm text-slate-600" data-testid="history-readonly">
            You can see the version history. Only editors can save or restore versions.
          </p>
        )}

        {actionError && (
          <p role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800" data-testid="history-action-error">
            <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> {actionError}
          </p>
        )}

        {lastRestore && canEdit && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900" data-testid="history-restored-note">
            <p>
              {lastRestore.kind === 'pre_restore' ? 'The restore was undone.' : <>Restored <strong>{lastRestore.name}</strong>. Everyone on the board now sees it.</>}
            </p>
            {lastRestore.kind !== 'pre_restore' && undoTarget && (
              <Button variant="secondary" size="sm" className="mt-2" onClick={() => ask(undoTarget)} data-testid="history-undo-restore">
                <Undo2 size={14} aria-hidden="true" /> Undo restore
              </Button>
            )}
          </div>
        )}

        <section aria-label="Versions">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Versions</h3>
          {state.loading ? (
            <p className="flex items-center gap-2 rounded-xl border border-dashed border-slate-300 p-4 text-sm text-slate-500" data-testid="history-loading">
              <Loader2 size={15} className="animate-spin" aria-hidden="true" /> Loading versions
            </p>
          ) : state.error ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800" data-testid="history-error">
              <p>{state.error}</p>
              <Button variant="secondary" size="sm" className="mt-2" onClick={() => load()} data-testid="history-retry">
                <RotateCcw size={14} aria-hidden="true" /> Try again
              </Button>
            </div>
          ) : state.versions.length === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-300 p-4 text-center text-xs text-slate-500" data-testid="history-empty">
              No versions yet. The board saves one automatically now and then; you can also save your own.
            </p>
          ) : (
            <ul className="space-y-2" data-testid="history-list">
              {state.versions.map((v) => {
                const kind = KIND[v.kind] ?? KIND.manual;
                return (
                  <li key={v.id} data-testid="history-version" data-version-id={v.id} data-kind={v.kind} className="rounded-xl border border-slate-200 bg-white p-3">
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-slate-800" title={v.name} data-testid="history-version-name">
                          {v.name}
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                          <span className={`rounded-full px-2 py-0.5 font-medium ${kind.cls}`} data-testid="history-badge">
                            {kind.label}
                          </span>
                          <span className="flex items-center gap-1">
                            {v.createdBy ? <User size={11} aria-hidden="true" /> : <Bot size={11} aria-hidden="true" />}
                            {v.createdBy?.name ?? 'Automatic'}
                          </span>
                        </p>
                        <p className="mt-0.5 text-xs text-slate-500" title={stamp(v.createdAt)}>
                          {stamp(v.createdAt)} · {timeAgo(v.createdAt)}
                          {v.objectCount != null && <> · <span data-testid="history-count">{plural(v.objectCount, 'object')}</span></>}
                        </p>
                      </div>
                      {canEdit && (
                        <Button variant="secondary" size="sm" onClick={() => ask(v)} disabled={restoring} data-testid="history-restore">
                          <RotateCcw size={14} aria-hidden="true" /> Restore
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      {confirm && (
        <Modal title={confirm.kind === 'pre_restore' ? 'Undo the restore?' : 'Restore this version?'} onClose={() => !restoring && setConfirm(null)}>
          <div data-testid="history-confirm" className="space-y-3 text-sm text-slate-700">
            <p>
              <strong>{confirm.name}</strong>
              <br />
              <span className="text-slate-500">
                {stamp(confirm.createdAt)}
                {confirm.objectCount != null && ` · ${plural(confirm.objectCount, 'object')}`}
              </span>
            </p>
            <p>
              <strong>Everyone on this board will see the restored board</strong> straight away, including people who are working on it right now.
              A copy of the board as it is now is saved first (as &ldquo;Before restoring&hellip;&rdquo;), so you can undo this.
            </p>
            {confirm.kind === 'pre_restore' && confirm.changesSince > 0 && (
              <p className="rounded-lg bg-amber-50 p-2.5 text-amber-900" data-testid="history-confirm-warning">
                <AlertCircle size={14} className="mr-1 inline align-text-bottom" aria-hidden="true" />
                The board was changed after that restore. Going back replaces those newer changes.
              </p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={() => setConfirm(null)} disabled={restoring} data-testid="history-confirm-cancel">
                Cancel
              </Button>
              <Button onClick={doRestore} loading={restoring} data-testid="history-confirm-restore" data-autofocus>
                {restoring ? 'Restoring' : confirm.kind === 'pre_restore' ? 'Undo restore' : 'Restore version'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </aside>
  );
}
