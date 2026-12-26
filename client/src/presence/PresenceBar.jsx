import { useState } from 'react';
import { useMediaQuery } from '../lib/useMediaQuery.js';
import { Avatar, RoleBadge } from '../components/ui/misc.jsx';
import { usePresenceSnapshot } from './usePresence.js';

const MAX_AVATARS = 4; // at the xl breakpoint and wider; fewer on narrower screens so the avatars never crowd the title

/**
 * Who is on the board: stacked initials in each person's colour, "N online", and a list (name, role, number of open tabs) on
 * click or keyboard focus. People are grouped by identity: two tabs of one person are one avatar.
 */
/**
 * `self` is this browser's own person ({id, name, color, role}). The server never sends our own state back to us, so we add
 * ourselves here; other tabs of the same person (which do arrive) are merged into that entry.
 */
function withSelf(others, self) {
  if (!self) return others;
  const me = { ...self, connections: 1, self: true };
  const rest = [];
  for (const u of others) {
    if (u.id === self.id) me.connections += u.connections;
    else rest.push(u);
  }
  return [me, ...rest];
}

export default function PresenceBar({ store, self }) {
  const snapshot = usePresenceSnapshot(store);
  const users = withSelf(snapshot.users, self);
  const [open, setOpen] = useState(false);
  const wide = useMediaQuery('(min-width: 1280px)');
  const medium = useMediaQuery('(min-width: 768px)');
  if (!users.length) return null;
  const shown = users.slice(0, wide ? MAX_AVATARS : medium ? 3 : 2);
  const extra = users.length - shown.length;
  return (
    <div className="relative hidden shrink-0 sm:block">
      <div className="flex items-center gap-1.5 rounded-full py-0.5 pl-0.5 pr-1.5 hover:bg-slate-100 xl:gap-2 xl:pr-2.5">
        <ul role="list" data-testid="presence" onClick={() => setOpen((v) => !v)} className="flex cursor-pointer items-center -space-x-2">
          {shown.map((u) => (
            <li key={u.id} data-testid="presence-avatar" data-user-id={u.id} title={`${u.name}${u.self ? ' (you)' : ''}${u.role ? `, ${u.role}` : ''}`} className="rounded-full ring-2 ring-white">
              <Avatar name={u.name} color={u.color} size={26} />
            </li>
          ))}
          {extra > 0 && (
            <li data-testid="presence-overflow" className="z-10 flex h-[26px] min-w-[26px] items-center justify-center rounded-full bg-slate-200 px-1 text-[11px] font-medium text-slate-700 ring-2 ring-white">
              +{extra}
            </li>
          )}
        </ul>
        <button type="button" data-testid="presence-button" aria-expanded={open} aria-label={`${users.length} online`} onClick={() => setOpen((v) => !v)} onBlur={() => setTimeout(() => setOpen(false), 120)} className="rounded text-xs font-medium text-slate-600 focus-visible:outline-2 focus-visible:outline-indigo-600">
          <span data-testid="presence-count" className="hidden xl:inline">{users.length} online</span>
          <span aria-hidden="true" className="xl:hidden">{users.length}</span>
        </button>
      </div>
      {open && (
        <ul role="list" data-testid="presence-list" className="absolute right-0 top-full z-30 mt-1 w-64 max-w-[calc(100vw-1rem)] rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg">
          {users.map((u) => (
            <li key={u.id} data-testid="presence-row" data-user-id={u.id} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm">
              <Avatar name={u.name} color={u.color} size={24} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-slate-800">
                  {u.name}
                  {u.self ? <span className="font-normal text-slate-500"> (you)</span> : null}
                </span>
                {u.connections > 1 && <span className="block text-xs text-slate-500">{u.connections} tabs open</span>}
              </span>
              {u.role && <RoleBadge role={u.role} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
