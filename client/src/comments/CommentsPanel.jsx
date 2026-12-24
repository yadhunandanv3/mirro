import { AlertCircle, Check, MessageSquare, MoreHorizontal, RotateCcw, Send, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { COMMENT_BODY_MAX } from '@mirro/shared/comments';
import { can } from '@mirro/shared/roles';
import { useCanvasStore } from '../canvas/canvasStore.js';
import Button from '../components/ui/Button.jsx';
import Menu from '../components/ui/Menu.jsx';
import { Avatar, Spinner } from '../components/ui/misc.jsx';
import { timeAgo } from '../lib/format.js';
import { commentErrorMessage, createComment, deleteComment, editComment, fetchMembers, resolveThread } from './commentsApi.js';
import { useCommentsStore } from './commentsStore.js';
import MentionInput, { toEditable, toStored } from './MentionInput.jsx';
import RichBody from './RichBody.jsx';
import { revealThread } from './navigate.js';

const FILTERS = [['open', 'Open'], ['resolved', 'Resolved'], ['all', 'All']];

/** One composer (new thread, reply or edit). Keeps its text in the store so a failed or offline send never loses it. */
function Composer({ draftKey, boardId, payload, members, selfId, placeholder, submitLabel, onDone, onCancel, initial, disabled, editId, rows = 3 }) {
  const store = useCommentsStore;
  const [text, setTextState] = useState(() => store.getState().getText(draftKey) || initial?.text || '');
  const [mentions, setMentions] = useState(initial?.mentions ?? {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const trimmed = text.trim();
  const tooLong = toStored(text, mentions).length > COMMENT_BODY_MAX;
  const send = async () => {
    if (!trimmed || busy || tooLong) return;
    setBusy(true);
    setError(null);
    try {
      const body = toStored(text.trim(), mentions);
      let out;
      if (editId) out = await editComment(editId, body);
      else out = await createComment(boardId, { ...payload, body, requestId: store.getState().requestIdFor(draftKey) });
      store.getState().clearText(draftKey);
      setTextState('');
      setMentions({});
      onDone?.(out);
    } catch (err) {
      setError(commentErrorMessage(err)); // the text stays in the box and in the store; the same requestId is reused on retry
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2" data-testid={`composer-${draftKey.split(':')[0]}`}>
      <MentionInput
        value={text}
        mentions={mentions}
        members={members}
        selfId={selfId}
        rows={rows}
        placeholder={placeholder}
        disabled={disabled || busy}
        autoFocus
        onSubmit={send}
        onChange={(v, m) => {
          setTextState(v);
          setMentions(m);
          store.getState().setText(draftKey, v);
        }}
      />
      {error && <p role="alert" data-testid="composer-error" className="flex items-start gap-1.5 text-xs text-red-700"><AlertCircle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />{error}</p>}
      <div className="flex items-center justify-between gap-2">
        <span className={`text-[11px] ${tooLong ? 'text-red-700' : 'text-slate-400'}`}>{tooLong ? `Too long (max ${COMMENT_BODY_MAX})` : 'Type @ to mention someone'}</span>
        <div className="flex gap-1.5">
          {onCancel && <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>}
          <Button size="sm" onClick={send} disabled={!trimmed || busy || tooLong || disabled} data-testid="composer-send">
            <Send size={13} aria-hidden="true" /> {busy ? 'Sending…' : error ? 'Retry' : submitLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

function CommentItem({ c, users, selfId, canModerate, canComment, onChanged, boardId, members, isRoot }) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [err, setErr] = useState(null);
  const author = c.author ?? users[c.authorId] ?? { name: 'Someone' };
  const mine = c.author?.id === selfId;
  const mayDelete = !c.deleted && (mine || canModerate);
  const mayEdit = !c.deleted && mine && canComment;
  const remove = async () => {
    setErr(null);
    try {
      await deleteComment(c.id);
      setConfirming(false);
      onChanged();
    } catch (e) {
      setErr(commentErrorMessage(e));
    }
  };
  if (c.deleted)
    return <p data-testid="comment-deleted" className="text-sm italic text-slate-500">This comment was deleted.</p>;
  return (
    <div data-testid="comment-item" data-comment-id={c.id} className="flex gap-2">
      <Avatar name={author.name} color={author.color} size={26} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium text-slate-900">{author.name}</span>
          <time className="text-[11px] text-slate-500" dateTime={c.createdAt} title={new Date(c.createdAt).toLocaleString()}>{timeAgo(c.createdAt)}</time>
          {c.edited && <span data-testid="comment-edited" className="text-[11px] text-slate-400">(edited)</span>}
          {(mayEdit || mayDelete) && (
            <span className="ml-auto">
              <Menu
                label="Comment actions"
                trigger={(props) => (
                  <button type="button" {...props} data-testid="comment-menu" className="rounded p-1 text-slate-500 hover:bg-slate-100">
                    <MoreHorizontal size={15} aria-hidden="true" />
                  </button>
                )}
                items={[
                  ...(mayEdit ? [{ label: 'Edit', onSelect: () => setEditing(true) }] : []),
                  ...(mayDelete ? [{ label: 'Delete', onSelect: () => setConfirming(true), danger: true, icon: Trash2 }] : []),
                ]}
              />
            </span>
          )}
        </div>
        {editing ? (
          <Composer draftKey={`edit:${c.id}`} editId={c.id} boardId={boardId} members={members} selfId={selfId} initial={toEditable(c.body, users)} submitLabel="Save" placeholder="Edit your comment" rows={2} onCancel={() => { useCommentsStore.getState().clearText(`edit:${c.id}`); setEditing(false); }} onDone={() => { setEditing(false); onChanged(); }} />
        ) : (
          <RichBody body={c.body} users={users} />
        )}
        {confirming && (
          <div role="alertdialog" aria-label="Delete this comment" className="mt-1 flex items-center gap-2 rounded-lg bg-red-50 p-2 text-xs text-red-900">
            <span className="flex-1">{isRoot ? 'Delete this comment? Replies stay.' : 'Delete this reply?'}</span>
            <Button size="sm" variant="danger" onClick={remove} data-testid="comment-delete-confirm">Delete</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Keep</Button>
          </div>
        )}
        {err && <p role="alert" className="mt-1 text-xs text-red-700">{err}</p>}
      </div>
    </div>
  );
}

function Thread({ t, users, selfId, role, view, boardId, members, onChanged, active, objectMissing }) {
  const [replying, setReplying] = useState(false);
  const [error, setError] = useState(null);
  const ref = useRef(null);
  const canComment = can(role, 'comment.create');
  const canResolve = can(role, 'comment.resolve');
  const canModerate = can(role, 'comment.moderate');
  const focus = useCommentsStore((s) => s.focus);
  useEffect(() => {
    if (focus?.threadId === t.id) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focus, t.id]);
  const toggle = async () => {
    setError(null);
    try {
      await resolveThread(t.id, !t.resolved);
      onChanged();
    } catch (e) {
      setError(commentErrorMessage(e));
    }
  };
  const go = () => {
    useCommentsStore.getState().setHighlight(t.id);
    if (!revealThread(view, t)) return;
  };
  return (
    <li ref={ref} data-testid="comment-thread" data-thread-id={t.id} data-resolved={t.resolved ? 'true' : 'false'} className={`rounded-xl border bg-white p-3 shadow-sm ${active ? 'border-indigo-400 ring-2 ring-indigo-200' : 'border-slate-200'}`}>
      <button type="button" onClick={go} className="mb-2 flex w-full items-center gap-1.5 text-left text-[11px] font-medium text-slate-500 hover:text-indigo-700" data-testid="thread-locate">
        <MessageSquare size={12} aria-hidden="true" />
        {t.objectId ? (objectMissing ? <span data-testid="thread-missing-object" className="text-amber-700">The object this was about is no longer on the board</span> : 'On an object — show it') : 'On the canvas — show the spot'}
        {t.resolved && <span data-testid="thread-resolved-badge" className="ml-auto rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-700">Resolved</span>}
      </button>
      <div className="space-y-3">
        <CommentItem c={t} users={users} selfId={selfId} canModerate={canModerate} canComment={canComment} onChanged={onChanged} boardId={boardId} members={members} isRoot />
        {t.replies.map((r) => (
          <CommentItem key={r.id} c={r} users={users} selfId={selfId} canModerate={canModerate} canComment={canComment} onChanged={onChanged} boardId={boardId} members={members} />
        ))}
      </div>
      {t.resolved && t.resolved.by && <p className="mt-2 text-[11px] text-slate-500">Resolved by {users[t.resolved.by.id]?.name ?? t.resolved.by.name} {timeAgo(t.resolved.at)}</p>}
      {error && <p role="alert" className="mt-1 text-xs text-red-700">{error}</p>}
      {(canComment || canResolve) && !t.deleted && (
        <div className="mt-2 border-t border-slate-100 pt-2">
          {replying ? (
            <Composer draftKey={`reply:${t.id}`} boardId={boardId} payload={{ parentId: t.id }} members={members} selfId={selfId} placeholder="Write a reply" submitLabel="Reply" rows={2} onCancel={() => { useCommentsStore.getState().clearText(`reply:${t.id}`); setReplying(false); }} onDone={() => { setReplying(false); onChanged(); }} />
          ) : (
            <div className="flex gap-1.5">
              {canComment && <Button size="sm" variant="secondary" onClick={() => setReplying(true)} data-testid="thread-reply">Reply</Button>}
              {canResolve && (
                <Button size="sm" variant="ghost" onClick={toggle} data-testid="thread-resolve">
                  {t.resolved ? <><RotateCcw size={13} aria-hidden="true" /> Reopen</> : <><Check size={13} aria-hidden="true" /> Resolve</>}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** The Comments side panel. */
export default function CommentsPanel({ boardId, role, selfId, view, data, onClose, online = true }) {
  const [filter, setFilter] = useState('open');
  const [members, setMembers] = useState([]);
  const draft = useCommentsStore((s) => s.draft);
  const highlight = useCommentsStore((s) => s.highlightId);
  const canComment = can(role, 'comment.create');
  const selected = useCanvasStore((s) => (s.selectedIds.length === 1 ? s.selectedIds[0] : null));
  const { threads, users, counts, loaded, error, refresh, offline } = data;

  useEffect(() => {
    let alive = true;
    fetchMembers(boardId).then((r) => alive && setMembers((r.members ?? []).map((m) => ({ userId: m.userId ?? m.id, name: m.name, color: m.color, role: m.role }))), () => {});
    return () => {
      alive = false;
    };
  }, [boardId, role]);

  const shown = useMemo(() => threads.filter((t) => (filter === 'all' ? true : filter === 'open' ? !t.resolved : Boolean(t.resolved))), [threads, filter]);
  const total = counts.open + counts.resolved;

  return (
    <section aria-label="Comments" data-testid="comments-panel" className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-slate-200 bg-white px-4 py-3">
        <MessageSquare size={16} className="text-indigo-600" aria-hidden="true" />
        <h2 className="text-sm font-semibold text-slate-900">Comments</h2>
        <span data-testid="comments-count" className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">{total} {total === 1 ? 'thread' : 'threads'}</span>
        <button type="button" onClick={onClose} aria-label="Close comments" className="ml-auto rounded p-1 text-slate-500 hover:bg-slate-100"><X size={16} aria-hidden="true" /></button>
      </header>
      <div role="tablist" aria-label="Filter threads" className="flex gap-1 border-b border-slate-200 bg-white px-3 py-2">
        {FILTERS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={filter === k} data-testid={`comments-filter-${k}`} onClick={() => setFilter(k)} className={`rounded-lg px-2.5 py-1 text-xs font-medium ${filter === k ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'}`}>
            {label}{k !== 'all' && <span className="ml-1 opacity-80">{counts[k]}</span>}
          </button>
        ))}
      </div>
      {(offline || !online) && <p role="status" data-testid="comments-offline" className="bg-amber-50 px-4 py-2 text-xs text-amber-900">You are offline. Comments need a connection: what you write stays in the box until it is sent.</p>}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {!canComment && <p data-testid="comments-readonly" className="rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-600">You can read comments on this board but not write them.</p>}
        {canComment && selected && !draft && view?.get(selected) && (
          <Button size="sm" variant="secondary" className="w-full" onClick={() => useCommentsStore.getState().startDraft({ objectId: selected })} data-testid="comment-on-selection">
            <MessageSquare size={13} aria-hidden="true" /> Comment on the selected object
          </Button>
        )}
        {draft && canComment && (
          <div data-testid="new-thread" className="rounded-xl border border-indigo-300 bg-white p-3 shadow-sm">
            <p className="mb-2 text-xs font-medium text-slate-600">{draft.objectId ? 'New comment on the selected object' : 'New comment on this spot'}</p>
            <Composer draftKey={`new:${draft.nonce}`} boardId={boardId} payload={draft.objectId ? { objectId: draft.objectId } : { x: draft.point.x, y: draft.point.y }} members={members} selfId={selfId} placeholder="Write a comment" submitLabel="Comment" onCancel={() => useCommentsStore.getState().cancelDraft()} onDone={(out) => { useCommentsStore.getState().cancelDraft(); useCommentsStore.getState().focusThread(out.comment.id); refresh(); }} />
          </div>
        )}
        {!loaded && <div className="py-6"><Spinner label="Loading comments" /></div>}
        {loaded && error && (
          <div role="alert" data-testid="comments-error" className="rounded-lg bg-red-50 p-3 text-sm text-red-900">
            {error === 'forbidden' ? 'You no longer have access to these comments.' : 'Comments could not be loaded.'}
            {error !== 'forbidden' && <Button size="sm" variant="secondary" className="ml-2" onClick={refresh} data-testid="comments-retry">Try again</Button>}
          </div>
        )}
        {loaded && !error && shown.length === 0 && !draft && (
          <p data-testid="comments-empty" className="py-8 text-center text-sm text-slate-500">
            {filter === 'resolved' ? 'No resolved threads.' : filter === 'open' ? 'No open threads.' : 'No comments yet.'}
            {canComment && filter !== 'resolved' && <><br />Pick the comment tool (M) and click an object or a spot.</>}
          </p>
        )}
        <ul className="space-y-3">
          {shown.map((t) => (
            <Thread key={t.id} t={t} users={users} selfId={selfId} role={role} view={view} boardId={boardId} members={members} onChanged={refresh} active={highlight === t.id} objectMissing={Boolean(t.objectId && view && !view.get(t.objectId))} />
          ))}
        </ul>
        {data.truncated && <p className="text-center text-xs text-slate-500">Showing the first 500 threads.</p>}
      </div>
    </section>
  );
}
