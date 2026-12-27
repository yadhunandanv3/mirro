import { ArrowLeft, Download, FileDown, History, LayoutTemplate, MessageSquare, MoreHorizontal, Share2, ShieldAlert, Sparkles, TriangleAlert, X } from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { can } from '@mirro/shared/roles';
import { redoAiJob, undoAiJob } from '../../ai/aiApi.js';
import AiPanel from '../../ai/AiPanel.jsx';
import { useAiJobs } from '../../ai/useAiJobs.js';
import CanvasStage from '../../canvas/CanvasStage.jsx';
import { useCanvasStore } from '../../canvas/canvasStore.js';
import CommentMarkers from '../../comments/CommentMarkers.jsx';
import CommentsPanel from '../../comments/CommentsPanel.jsx';
import { useCommentsStore } from '../../comments/commentsStore.js';
import { revealThread } from '../../comments/navigate.js';
import { useComments } from '../../comments/useComments.js';
import { api } from '../../lib/api.js';
import NotificationBell from '../../notifications/NotificationBell.jsx';
import HistoryPanel from '../../history/HistoryPanel.jsx';
import { useBoardView, useObjectIds, useProviderStatus } from '../../canvas/hooks.js';
import { useHistory } from '../../canvas/useHistory.js';
import { installE2EBoard } from '../../e2e/helpers.js';
import { useBoardSession } from '../../realtime/useBoardSession.js';
import { useAuthStore } from '../../stores/authStore.js';
import VoicePanel from '../../voice/VoicePanel.jsx';
import ShareDialog from '../dialogs/ShareDialog.jsx';
import Button from '../ui/Button.jsx';
import Menu from '../ui/Menu.jsx';
import PresenceBar from '../../presence/PresenceBar.jsx';
import { usePresenceSnapshot, usePresenceStore } from '../../presence/usePresence.js';
import { EmptyState, Logo, RoleBadge, Spinner } from '../ui/misc.jsx';
import { ROLE_LABELS } from '../../lib/format.js';
import { toast } from '../../stores/toastStore.js';
import ContextToolbar from './ContextToolbar.jsx';
import EditableTitle from './EditableTitle.jsx';
import HistoryButtons from './HistoryButtons.jsx';
import StatusPills from './StatusPills.jsx';
import Toolbar from './Toolbar.jsx';
import ZoomControls from './ZoomControls.jsx';

// the export code (SVG, PNG and PDF writers) is loaded only when somebody opens the Export dialog, so it never adds to the board's start-up
const ExportDialog = lazy(() => import('../../export/ExportDialog.jsx'));
const TemplatePicker = lazy(() => import('../../templates/TemplatePicker.jsx'));

/** Save the recovery copy (the board as this device had it before a restore was merged, including unsynced work) as a JSON file. */
async function downloadRecovery(provider) {
  const recovery = await provider?.getRecovery();
  if (!recovery) return;
  const blob = new Blob([JSON.stringify({ note: 'Mirro recovery copy: the objects this device had before a restored version was merged in.', savedAt: new Date(recovery.savedAt).toISOString(), unsyncedChanges: recovery.count, objects: recovery.objects }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: 'mirro-recovery-copy.json' });
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function Blocking({ fatal }) {
  const copy = {
    forbidden: ['You no longer have access to this board', 'An owner removed you or lowered your access. Anything you could not save stays on this device.'],
    not_found: ['This board is no longer available', 'It was deleted, or the link is wrong.'],
    session_expired: ['Your session expired', 'Sign in again to keep working. Changes that were not saved stay on this device.'],
    too_large: ['Your offline changes are too large to send', 'Reload the page to continue with the saved version of the board.'],
    unreachable: ['Cannot connect to this board', 'The server keeps refusing the connection. Try again later.'],
  }[fatal] ?? ['Disconnected', ''];
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-white/85 p-4 backdrop-blur-sm" data-testid="board-blocked" data-reason={fatal}>
      <div className="w-full max-w-md">
        <EmptyState
          icon={ShieldAlert}
          title={copy[0]}
          action={
            <Link to="/" className="inline-flex h-10 items-center rounded-lg bg-indigo-600 px-4 text-sm font-medium text-white hover:bg-indigo-700">
              Back to dashboard
            </Link>
          }
        >
          {copy[1]}
        </EmptyState>
      </div>
    </div>
  );
}

/**
 * The collaborative whiteboard for one board: top bar, canvas, tools. The role shown (and used to enable editing) is the one
 * the realtime server reports, so a change made by an owner takes effect here immediately.
 */
export default function BoardWorkspace({ board, onTitleChange }) {
  const userId = useAuthStore((s) => s.user?.id);
  const { session, doc, provider, localReady, resetting, generation } = useBoardSession({ boardId: board.id, role: board.role });
  const status = useProviderStatus(provider);
  const view = useBoardView(doc);
  const presence = usePresenceStore(provider, userId);
  const presenceNow = usePresenceSnapshot(presence);
  const objectCount = useObjectIds(view).length;
  const [sharing, setSharing] = useState(false);
  const [dismissed, setDismissed] = useState(0);
  const [aiOpen, setAiOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const closeVoice = useCallback(() => setVoiceOpen(false), []);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [params, setParams] = useSearchParams();

  // Startup order (Phase 9N.1): the board itself (realtime sync) comes first. Comments, AI jobs, notifications and the "visited" mark are secondary: they
  // start once the board is synchronised (or after 5 s at the latest), so they do not compete with the sync for the server and its database connections.
  const [secondary, setSecondary] = useState(false);
  useEffect(() => {
    if (secondary) return undefined;
    if (status?.synced || status?.fatal) {
      setSecondary(true);
      return undefined;
    }
    const t = setTimeout(() => setSecondary(true), 5000);
    return () => clearTimeout(t);
  }, [secondary, status?.synced, status?.fatal]);
  useEffect(() => {
    if (secondary) api(`/api/boards/${board.id}/visit`, { method: 'POST' }).catch(() => {});
  }, [secondary, board.id]);

  const role = status?.role ?? board.role;
  const authUser = useAuthStore((s) => s.user);
  const me = authUser ? { id: authUser.id, name: authUser.name, color: authUser.color, role } : null;
  const onlineCount = new Set([...(presenceNow.users ?? []).map((u) => u.id), ...(me ? [me.id] : [])]).size || 1;
  // Comments are polled from MySQL. Only an HTTP 403 for THIS board (never a network error, a 5xx, or an answer about another board) means the server no longer lets this user in. The realtime connection normally says the
  // same (a 4403 close) and ends in `fatal`, but the page must not keep offering the board when only the REST side noticed (production QA, P23).
  const comments = useComments(board.id, { enabled: Boolean(role) && !status?.fatal && secondary, fast: commentsOpen });
  const fatal = status?.fatal ?? (comments.error === 'forbidden' && comments.boardId === board.id ? 'forbidden' : null);
  const canWrite = can(role, 'object.write') && !fatal && !resetting;

  const { history, canUndo, canRedo } = useHistory(doc, canWrite);
  // Mirro AI: editors and owners can start jobs; everyone who opens the board sees the results through the normal sync.
  const canUseAi = can(role, 'ai.run') && !fatal && !resetting;
  useEffect(() => { if (!canWrite) { setVoiceOpen(false); setTemplatesOpen(false); } }, [canWrite]); // the voice panel (and its microphone) goes with the edit role
  const ai = useAiJobs(board.id, { enabled: canUseAi && secondary, panelOpen: aiOpen });

  // ---- Comments (Phase 8): MySQL-backed, polled lightly; never part of the Yjs document or the undo history ------------------------
  const canComment = can(role, 'comment.create') && !fatal && !resetting;
  const draft = useCommentsStore((s) => s.draft);
  useEffect(() => {
    useCommentsStore.getState().reset();
    return () => useCommentsStore.getState().reset();
  }, [board.id]);
  useEffect(() => {
    if (draft) setCommentsOpen(true); // starting a comment with the tool opens the panel
  }, [draft]);
  const openThread = (t) => {
    setCommentsOpen(true);
    useCommentsStore.getState().focusThread(t.id);
    revealThread(view, t);
  };
  // deep links from notifications: ?thread=<id> and ?ai=<job id>
  useEffect(() => {
    const threadId = params.get('thread');
    const aiJob = params.get('ai');
    if (aiJob && canUseAi) {
      setAiOpen(true);
      setParams((p) => (p.delete('ai'), p), { replace: true });
    }
    if (!threadId || !comments.loaded || !view) return;
    const t = comments.threads.find((x) => x.id === threadId);
    setParams((p) => (p.delete('thread'), p), { replace: true });
    if (t) openThread(t);
    else toast.info('That conversation is no longer available');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, comments.loaded, comments.threads, view, canUseAi]);
  const openFromNotification = async (n) => {
    if (n.type === 'ai_done' || n.type === 'ai_failed') {
      if (canUseAi) setAiOpen(true);
      return;
    }
    await comments.refresh();
    setParams((p) => (p.set('thread', n.threadId ?? ''), p), { replace: true });
  };

  // ---- AI operations in the keyboard history (Phase 7) ---------------------------------------------------------------------
  // Ctrl+Z / Ctrl+Shift+Z / the toolbar buttons go through `history`, which interleaves this user's edits with their finished AI jobs.
  // The AI step itself is the server's persisted, guarded AI undo or redo (the same endpoints as the Undo AI button).
  useEffect(() => {
    if (!history) return undefined;
    history.aiHandler = async (direction, jobId) => {
      try {
        const out = await (direction === 'undo' ? undoAiJob(jobId) : redoAiJob(jobId));
        void ai.refresh();
        return { ok: true, idempotent: Boolean(out.result?.idempotent), skipped: out.result?.skipped ?? [] };
      } catch (err) {
        const permanent = ['stale_after_restore', 'not_applied', 'forbidden', 'job_not_found'].includes(err?.code) || err?.status === 404;
        return { ok: false, permanent, error: err?.code === 'stale_after_restore' ? 'A version was restored after this AI change, so it can no longer be undone' : err?.message };
      }
    };
    history.onNotice = (m) => toast.info(m);
    return () => {
      history.aiHandler = null;
      history.onNotice = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history]);
  const seenAi = useRef(null);
  useEffect(() => {
    if (!history || !ai.loaded) return;
    if (seenAi.current === null) {
      // jobs that were already finished when the board was opened are not part of this session's history
      seenAi.current = new Set(ai.jobs.filter((j) => !['queued', 'running', 'applying'].includes(j.status)).map((j) => j.id));
    }
    for (const j of ai.jobs) {
      const op = j.operation;
      if (op) history.syncAi(j.id, { state: op.state, stale: op.stale });
      if (j.status === 'succeeded' && op && j.requestedBy?.id === userId && !seenAi.current.has(j.id)) {
        seenAi.current.add(j.id);
        if (op.state === 'applied' && !op.stale) history.recordAi(j.id);
      }
    }
  }, [history, ai.jobs, ai.loaded, userId]);
  // A restore (by anybody) invalidates this user's history: the objects their undo steps refer to may no longer exist or may be different.
  useEffect(
    () =>
      provider?.on('restored', (e) => {
        history?.clear();
        void ai.refresh();
        toast.info(e?.whileAway ? 'This board was restored to an earlier version while you were away' : 'The board was restored to an earlier version');
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, history],
  );

  useEffect(() => {
    useCanvasStore.getState().reset();
    return () => useCanvasStore.getState().reset();
  }, [board.id]);

  useEffect(() => installE2EBoard({ session, view, provider, boardId: board.id, history, presence }), [session, view, provider, board.id, history, presence]);

  const rejected = status?.rejected ?? 0;

  return (
    <div className="flex h-screen min-h-0 flex-col bg-white">
      {/*
        Header layout rules (Phase 9I): every direct child is a fixed-size control (shrink-0) except the title block, which takes the remaining
        width and truncates, so nothing can push the others out of the viewport or overlap them. Detail is dropped in steps as the window narrows:
        xl: labels, "N online", role badge   lg: icon-only buttons   md: 3 avatars, Share without text   below md: Comments, History, role and
        the participant count move into the "More actions" menu   below sm: no avatars, one status pill. Share, Mirro AI, notifications,
        undo/redo and the board title are reachable at every width.
      */}
      <header data-testid="board-header" className="z-20 flex h-14 w-full min-w-0 shrink-0 items-center gap-1 border-b border-slate-200 bg-white px-1.5 sm:gap-2 sm:px-3 xl:gap-3 xl:px-4">
        <Link to="/" aria-label="Back to dashboard" data-testid="back-to-dashboard" className="shrink-0 rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 sm:p-2 hover:text-slate-800 focus-visible:outline-2 focus-visible:outline-indigo-600">
          <ArrowLeft size={19} aria-hidden="true" />
        </Link>
        <span className="hidden shrink-0 xl:inline-flex">
          <Logo size={22} className="[&>span]:text-base" />
        </span>
        <span className="hidden h-5 w-px shrink-0 bg-slate-200 xl:block" aria-hidden="true" />
        <div className="min-w-[2rem] flex-1 sm:min-w-[6rem]">
          <p className="truncate px-2 text-[11px] leading-none text-slate-500" data-testid="board-workspace">
            {board.workspaceName}
          </p>
          <EditableTitle boardId={board.id} title={board.title} canRename={can(role, 'board.rename') && !fatal} onRenamed={onTitleChange} />
        </div>
        <PresenceBar store={presence} self={me} />
        <HistoryButtons history={history} canUndo={canUndo} canRedo={canRedo} canWrite={canWrite} />
        <StatusPills status={status} localReady={localReady} />
        {/* wrapper elements carry the responsive display classes: the components already set their own display value */}
        <span className="hidden shrink-0 md:inline-flex">
          <RoleBadge role={role} />
        </span>
        <NotificationBell currentBoardId={board.id} onOpenHere={openFromNotification} enabled={secondary} />
        {!fatal && (
          <div className="hidden shrink-0 md:block">
          <Button size="sm" variant={commentsOpen ? 'primary' : 'secondary'} onClick={() => setCommentsOpen((v) => !v)} aria-pressed={commentsOpen} aria-label="Comments" title="Comments" data-testid="comments-button" className="px-2! xl:px-3!">
            <MessageSquare size={15} aria-hidden="true" />
            <span className="hidden xl:inline">Comments</span>
            {comments.counts.open > 0 && <span data-testid="comments-open-count" className="rounded-full bg-indigo-600 px-1.5 text-[10px] font-semibold text-white">{comments.counts.open}</span>}
          </Button>
          </div>
        )}
        {!fatal && (
          <div className="hidden shrink-0 md:block">
            <Button size="sm" variant={historyOpen ? 'primary' : 'secondary'} onClick={() => setHistoryOpen((v) => !v)} aria-pressed={historyOpen} aria-label="History" title="History" data-testid="history-button" className="px-2! xl:px-3!">
              <History size={15} aria-hidden="true" />
              <span className="hidden xl:inline">History</span>
            </Button>
          </div>
        )}
        {canWrite && (
          <div className="hidden shrink-0 2xl:block">
            <Button size="sm" variant="secondary" onClick={() => setTemplatesOpen(true)} aria-label="Templates" title="Insert a template" data-testid="template-header-button">
              <LayoutTemplate size={15} aria-hidden="true" />
              <span>Templates</span>
            </Button>
          </div>
        )}
        {!fatal && (
          <div className="hidden shrink-0 2xl:block">
            <Button size="sm" variant="secondary" onClick={() => setExportOpen(true)} aria-label="Export" title="Export as PNG, SVG or PDF" data-testid="export-button">
              <FileDown size={15} aria-hidden="true" />
              <span>Export</span>
            </Button>
          </div>
        )}
        {canUseAi && (
          <Button size="sm" variant={aiOpen ? 'primary' : 'secondary'} onClick={() => setAiOpen((v) => !v)} aria-pressed={aiOpen} aria-label="Mirro AI" title="Mirro AI" data-testid="ai-button" data-active={ai.active ? 'true' : 'false'} className="w-8 px-0! sm:w-auto sm:px-2! xl:px-3!">
            <span className="relative flex">
              <Sparkles size={15} aria-hidden="true" />
              {ai.active && <span className="absolute -right-1 -top-1 h-2 w-2 animate-pulse rounded-full bg-indigo-500 ring-2 ring-white" data-testid="ai-working-dot" />}
            </span>
            <span className="hidden xl:inline">Mirro AI</span>
          </Button>
        )}
        {!fatal && (
          <Button size="sm" onClick={() => setSharing(true)} data-testid="share-button" aria-label="Share" title="Share" className="w-8 px-0! sm:w-auto sm:px-2! lg:px-3!">
            <Share2 size={15} aria-hidden="true" /> <span className="hidden lg:inline">Share</span>
          </Button>
        )}
        {/* below md the lower-priority actions live here, with the same state and the same permissions as the buttons they replace */}
        <div className="shrink-0 md:hidden">
          <Menu
            label="More actions"
            items={[
              { heading: 'Board' },
              { info: `Your role: ${ROLE_LABELS[role] ?? role}`, testId: 'more-role' },
              { info: `${onlineCount} online`, testId: 'more-online' },
              { separator: true },
              ...(!fatal
                ? [
                    { label: commentsOpen ? 'Hide comments' : 'Comments', icon: MessageSquare, badge: comments.counts.open > 0 ? comments.counts.open : null, onSelect: () => setCommentsOpen((v) => !v), testId: 'more-comments' },
                    { label: historyOpen ? 'Hide history' : 'History', icon: History, onSelect: () => setHistoryOpen((v) => !v), testId: 'more-history' },
                    ...(canWrite ? [{ label: 'Templates…', icon: LayoutTemplate, onSelect: () => setTemplatesOpen(true), testId: 'more-templates' }] : []),
                    { label: 'Export…', icon: FileDown, onSelect: () => setExportOpen(true), testId: 'more-export' },
                  ]
                : []),
            ]}
            trigger={(props) => (
              <button type="button" data-testid="header-more" {...props} className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 ring-1 ring-slate-300 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-indigo-600">
                <MoreHorizontal size={17} aria-hidden="true" />
              </button>
            )}
          />
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1">
      <main data-testid="board-canvas-area" data-board-id={board.id} data-role={role} data-generation={generation} data-object-count={objectCount} data-mirro-ready={status?.synced ? 'true' : 'false'} className="relative min-h-0 min-w-0 flex-1">
        {rejected > dismissed && (
          <div role="alert" data-testid="rejected-banner" className="absolute left-1/2 top-3 z-20 flex max-w-xl -translate-x-1/2 items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-lg">
            <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p className="flex-1">
              Some of your changes could not be saved ({rejected} {rejected === 1 ? 'edit' : 'edits'}): your permission changed or the changes were not valid. They are kept on this device and the board was refreshed from the server.
            </p>
            <button
              type="button"
              aria-label="Dismiss"
              className="rounded p-0.5 hover:bg-amber-100"
              onClick={() => {
                setDismissed(rejected);
                provider?.discardRejected();
              }}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        )}
        {status?.recovery && (
          <div role="status" data-testid="recovery-banner" className="absolute left-1/2 top-3 z-20 flex max-w-xl -translate-x-1/2 items-start gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-950 shadow-lg">
            <History size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p className="flex-1">
              A version of this board was restored while you were offline. Your unsynced work was merged where it still applies. A copy of the board as it was on this device, with your changes, is saved so nothing is lost.
              <button type="button" className="ml-2 inline-flex items-center gap-1 font-medium underline" data-testid="recovery-download" onClick={() => downloadRecovery(provider)}>
                <Download size={13} aria-hidden="true" /> Download copy
              </button>
            </p>
            <button type="button" aria-label="Dismiss" data-testid="recovery-dismiss" className="rounded p-0.5 hover:bg-indigo-100" onClick={() => provider?.dismissRecovery()}>
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        )}
        {doc && view && localReady ? (
          <>
            <CanvasStage key={generation} view={view} doc={doc} canWrite={canWrite} canComment={canComment} userId={userId} history={history} provider={provider} presence={presence} />
            {canWrite && <ContextToolbar view={view} doc={doc} />}
            <CommentMarkers view={view} threads={comments.threads} onOpen={openThread} />
            <Toolbar canWrite={canWrite} canComment={canComment} voiceOpen={voiceOpen} onVoice={() => setVoiceOpen((v) => !v)} onExport={fatal ? null : () => setExportOpen(true)} onTemplates={fatal ? null : () => setTemplatesOpen(true)} />
            {voiceOpen && canWrite && <VoicePanel doc={doc} userId={userId} canWrite={canWrite} onClose={closeVoice} />}
            <ZoomControls view={view} />
          </>
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <Spinner label={resetting ? 'Refreshing the board' : 'Opening board'} />
          </div>
        )}
        {fatal && <Blocking fatal={fatal} />}
      </main>
      {((aiOpen && canUseAi) || historyOpen || commentsOpen) && (
        <div data-testid="side-column" className="absolute inset-y-0 right-0 z-30 flex w-full flex-col border-l border-slate-200 bg-slate-50 shadow-xl sm:static sm:z-auto sm:w-[380px] sm:shrink-0 sm:shadow-none">
          {commentsOpen && <CommentsPanel boardId={board.id} role={role} selfId={userId} view={view} data={comments} onClose={() => { setCommentsOpen(false); useCommentsStore.getState().cancelDraft(); }} />}
          {historyOpen && <HistoryPanel boardId={board.id} canEdit={can(role, 'version.restore') && !fatal && !resetting} provider={provider} onClose={() => setHistoryOpen(false)} />}
          {aiOpen && canUseAi && <AiPanel boardId={board.id} view={view} canRun={canUseAi} jobs={ai} onClose={() => setAiOpen(false)} onToast={toast.success} />}
        </div>
      )}
      </div>

      {exportOpen && view && !fatal && (
        <Suspense fallback={null}>
          <ExportDialog view={view} boardTitle={board.title} onClose={() => setExportOpen(false)} />
        </Suspense>
      )}
      {templatesOpen && canWrite && view && doc && !fatal && (
        <Suspense fallback={null}>
          <TemplatePicker doc={doc} view={view} userId={userId} onClose={() => setTemplatesOpen(false)} />
        </Suspense>
      )}
      {sharing && <ShareDialog boardId={board.id} boardTitle={board.title} onClose={() => setSharing(false)} />}
    </div>
  );
}
