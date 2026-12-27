import { AlertCircle, AtSign, Bell, CheckCheck, MessageSquare, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Avatar } from '../components/ui/misc.jsx';
import { timeAgo } from '../lib/format.js';
import { useNotifications } from './useNotifications.js';

const ICON = { mention: AtSign, reply: MessageSquare, ai_done: Sparkles, ai_failed: AlertCircle };

function headline(n) {
  if (n.inaccessible) return 'This notification is no longer available';
  const who = n.actor?.name ?? 'Someone';
  if (n.type === 'mention') return `${who} mentioned you`;
  if (n.type === 'reply') return `${who} replied to your comment`;
  return n.text ?? (n.type === 'ai_done' ? 'Mirro AI finished' : 'Mirro AI could not finish');
}

/**
 * The notification bell: unread badge, a dropdown with the newest notifications, mark one or all as read. Clicking opens the board,
 * and the board then opens the thread or the AI activity (`?thread=` / `?ai=`). The server hides everything about a board the
 * person can no longer open, so such a notification shows only a neutral line.
 * `onOpenHere(n)` lets a board that is already open handle its own notification without a page change.
 */
export default function NotificationBell({ currentBoardId = null, onOpenHere, enabled = true }) {
  const { notifications, unreadCount, loaded, error, refresh, markRead } = useNotifications({ enabled });
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (!open) return undefined;
    void refresh();
    const away = (e) => !box.current?.contains(e.target) && setOpen(false);
    const esc = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open, refresh]);

  const openOne = async (n) => {
    if (!n.read) await markRead({ ids: [n.id] });
    setOpen(false);
    if (n.inaccessible || !n.boardId) return;
    const isAi = n.type === 'ai_done' || n.type === 'ai_failed';
    if (n.boardId === currentBoardId && onOpenHere) return onOpenHere(n);
    const q = isAi ? `?ai=${encodeURIComponent(n.job?.id ?? '')}` : n.threadId ? `?thread=${encodeURIComponent(n.threadId)}` : '';
    navigate(`/board/${n.boardId}${q}`);
  };

  return (
    <div ref={box} className="relative shrink-0">
      <button type="button" data-testid="notification-bell" aria-label={unreadCount ? `Notifications, ${unreadCount} unread` : 'Notifications'} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="relative flex h-8 w-8 items-center justify-center rounded-full text-slate-600 sm:h-9 sm:w-9 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600">
        <Bell size={19} aria-hidden="true" />
        {unreadCount > 0 && <span data-testid="notification-badge" className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-semibold text-white">{unreadCount > 99 ? '99+' : unreadCount}</span>}
      </button>
      {open && (
        <div role="dialog" aria-label="Notifications" data-testid="notification-list" className="fixed inset-x-3 top-14 z-50 mt-1 rounded-xl bg-white shadow-xl ring-1 ring-slate-200 sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:mt-2 sm:w-[22rem]">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
            <h2 className="text-sm font-semibold text-slate-900">Notifications</h2>
            <button type="button" data-testid="notifications-mark-all" disabled={!unreadCount} onClick={() => markRead({ all: true })} className="flex items-center gap-1 text-xs font-medium text-indigo-700 hover:underline disabled:text-slate-400 disabled:no-underline">
              <CheckCheck size={14} aria-hidden="true" /> Mark all as read
            </button>
          </div>
          <div className="max-h-96 overflow-y-auto">
            {!loaded && <p className="px-4 py-6 text-center text-sm text-slate-500">Loading…</p>}
            {loaded && error && (
              <p role="alert" data-testid="notifications-error" className="px-4 py-3 text-sm text-red-800">
                Notifications could not be loaded.{' '}
                <button type="button" className="font-medium underline" onClick={refresh}>Try again</button>
              </p>
            )}
            {loaded && !error && notifications.length === 0 && <p data-testid="notifications-empty" className="px-4 py-8 text-center text-sm text-slate-500">You are all caught up.</p>}
            <ul>
              {notifications.map((n) => {
                const Icon = ICON[n.type] ?? Bell;
                return (
                  <li key={n.id}>
                    <button type="button" data-testid="notification-item" data-type={n.type} data-read={n.read ? 'true' : 'false'} onClick={() => openOne(n)} className={`flex w-full items-start gap-2.5 px-4 py-3 text-left hover:bg-slate-50 ${n.read ? '' : 'bg-indigo-50/60'}`}>
                      {n.actor ? <Avatar name={n.actor.name} color={n.actor.color} size={28} /> : <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-600"><Icon size={14} aria-hidden="true" /></span>}
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm text-slate-900">{headline(n)}</span>
                        {n.excerpt && <span className="mt-0.5 block truncate text-xs text-slate-600">{n.excerpt}</span>}
                        {n.commentDeleted && <span className="mt-0.5 block text-xs italic text-slate-500">The comment was deleted.</span>}
                        <span className="mt-0.5 block text-[11px] text-slate-500">{n.boardTitle ? `${n.boardTitle} · ` : ''}{timeAgo(n.createdAt)}</span>
                      </span>
                      {!n.read && <span aria-label="Unread" className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-indigo-600" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
