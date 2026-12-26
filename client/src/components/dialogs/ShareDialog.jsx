import { Check, Copy, Link2, Trash2, UserMinus } from 'lucide-react';
import { useState } from 'react';
import { useAsync } from '../../hooks/useAsync.js';
import { api } from '../../lib/api.js';
import { ROLE_DESCRIPTIONS, ROLE_LABELS, formatExpiry, timeAgo } from '../../lib/format.js';
import { toast } from '../../stores/toastStore.js';
import Button from '../ui/Button.jsx';
import { FormError, SelectField } from '../ui/Field.jsx';
import Modal from '../ui/Modal.jsx';
import { Avatar, ErrorState, RoleBadge, Spinner } from '../ui/misc.jsx';

const GRANTABLE = ['editor', 'commenter', 'viewer'];
const EXPIRY_OPTIONS = [
  { label: 'Never expires', value: '' },
  { label: '1 day', value: '24' },
  { label: '7 days', value: '168' },
  { label: '30 days', value: '720' },
];

async function copyText(text, inputEl) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      inputEl?.select();
      return document.execCommand('copy');
    } catch {
      return false;
    }
  }
}

function PersonRow({ person, canManage, boardId, onChanged }) {
  const [busy, setBusy] = useState(false);
  const editable = canManage && !person.locked;

  async function changeRole(role) {
    setBusy(true);
    try {
      await api(`/api/boards/${boardId}/members/${person.userId}`, { method: 'PUT', body: { role } });
      toast.success(`${person.name} is now ${ROLE_LABELS[role].toLowerCase()}`);
      onChanged();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    try {
      await api(`/api/boards/${boardId}/members/${person.userId}`, { method: 'DELETE' });
      toast.success(`${person.name} no longer has access`);
      onChanged();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex items-center gap-3 py-2.5" data-testid="person-row">
      <Avatar name={person.name} color={person.color} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-slate-900">{person.name}</p>
        <p className="truncate text-xs text-slate-500">
          {person.email}
          {person.source === 'workspace' && ' · workspace member'}
        </p>
      </div>
      {editable ? (
        <>
          <SelectField label={`Role for ${person.name}`} hideLabel value={person.role} disabled={busy} onChange={(e) => changeRole(e.target.value)} className="w-32">
            {GRANTABLE.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </SelectField>
          <button
            type="button"
            onClick={remove}
            disabled={busy || person.source !== 'board'}
            aria-label={`Remove ${person.name}`}
            title={person.source === 'board' ? 'Remove access' : 'Has access through the workspace. Remove them in workspace settings.'}
            className="rounded-lg p-2 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-slate-400"
          >
            <UserMinus size={16} aria-hidden="true" />
          </button>
        </>
      ) : (
        <RoleBadge role={person.role} />
      )}
    </li>
  );
}

function LinkSection({ boardId }) {
  const links = useAsync(() => api(`/api/boards/${boardId}/share-links`), [boardId]);
  const [role, setRole] = useState('viewer');
  const [expiry, setExpiry] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState(null); // { url, role }
  const [copied, setCopied] = useState(false);

  async function generate() {
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const { link } = await api(`/api/boards/${boardId}/share-links`, { method: 'POST', body: { role, expiresInHours: expiry ? Number(expiry) : null } });
      setCreated({ url: `${window.location.origin}/join/${link.token}`, role: link.role });
      links.reload({ silent: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function copy(e) {
    const input = e.currentTarget.closest('[data-link-box]')?.querySelector('input');
    if (await copyText(created.url, input)) {
      setCopied(true);
      toast.success('Link copied to clipboard');
    } else toast.error('Could not copy automatically. Select the link and copy it.');
  }

  async function revoke(link) {
    try {
      await api(`/api/boards/${boardId}/share-links/${link.id}`, { method: 'DELETE' });
      toast.success('Link revoked. Nobody new can join with it.');
      links.reload({ silent: true });
    } catch (err) {
      toast.error(err.message);
    }
  }

  return (
    <section aria-labelledby="share-link-heading" className="mt-6">
      <h3 id="share-link-heading" className="flex items-center gap-2 text-sm font-semibold text-slate-900">
        <Link2 size={16} aria-hidden="true" /> Invite with a link
      </h3>
      <p className="mt-1 text-xs text-slate-500">People who open the link must sign in. It can never grant owner access.</p>

      <div className="mt-3 grid grid-cols-2 items-end gap-3 sm:flex sm:flex-wrap">
        <SelectField label="Access level" value={role} onChange={(e) => setRole(e.target.value)} className="sm:w-44">
          {GRANTABLE.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABELS[r]}
            </option>
          ))}
        </SelectField>
        <SelectField label="Expires" value={expiry} onChange={(e) => setExpiry(e.target.value)} className="sm:w-44">
          {EXPIRY_OPTIONS.map((o) => (
            <option key={o.label} value={o.value}>
              {o.label}
            </option>
          ))}
        </SelectField>
        <Button onClick={generate} loading={busy} className="col-span-2 sm:col-span-1">
          Generate link
        </Button>
      </div>
      <p className="mt-2 text-xs text-slate-500">{ROLE_DESCRIPTIONS[role]}</p>
      <div className="mt-3">
        <FormError>{error}</FormError>
      </div>

      {created && (
        <div data-link-box className="mt-3 rounded-xl bg-indigo-50 p-3 ring-1 ring-indigo-100" data-testid="created-link">
          <p className="text-xs font-medium text-indigo-900">New {ROLE_LABELS[created.role].toLowerCase()} link. Copy it now: for security it cannot be shown again.</p>
          <div className="mt-2 flex gap-2">
            <input readOnly aria-label="Share link" value={created.url} onFocus={(e) => e.target.select()} className="min-w-0 flex-1 rounded-lg border-0 bg-white px-3 py-2 text-sm text-slate-700 ring-1 ring-inset ring-indigo-200" />
            <Button variant="secondary" onClick={copy}>
              {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </div>
      )}

      <div className="mt-4">
        <h4 className="text-xs font-medium uppercase tracking-wide text-slate-400">Active links</h4>
        {links.loading && !links.data ? (
          <Spinner label="Loading links" className="py-4" />
        ) : links.error ? (
          <p className="mt-2 text-sm text-rose-600">{links.error.message}</p>
        ) : links.data.links.length === 0 ? (
          <p className="mt-2 text-sm text-slate-500">No active links.</p>
        ) : (
          <ul className="mt-1 divide-y divide-slate-100" data-testid="active-links">
            {links.data.links.map((l) => (
              <li key={l.id} className="flex items-center gap-3 py-2.5">
                <RoleBadge role={l.role} />
                <p className="min-w-0 flex-1 truncate text-xs text-slate-500">
                  Created {timeAgo(l.createdAt)} · {formatExpiry(l.expiresAt)}
                </p>
                <Button variant="ghost" size="sm" onClick={() => revoke(l)} aria-label={`Revoke ${ROLE_LABELS[l.role].toLowerCase()} link created ${timeAgo(l.createdAt)}`}>
                  <Trash2 size={14} aria-hidden="true" /> Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs text-slate-400">Revoking a link stops new people joining with it. People who already joined keep their access until you remove them above.</p>
      </div>
    </section>
  );
}

/** "Share" dialog: who has access (with role controls for owners) and invite links (owners only). */
export default function ShareDialog({ boardId, boardTitle, onClose }) {
  const state = useAsync(async () => {
    const [{ board }, { members }] = await Promise.all([api(`/api/boards/${boardId}`), api(`/api/boards/${boardId}/members`)]);
    return { board, members };
  }, [boardId]);

  return (
    <Modal title={`Share “${boardTitle}”`} description="Control who can open this board and what they can do." onClose={onClose} size="lg">
      {state.loading && !state.data ? (
        <Spinner label="Loading people" className="py-10" />
      ) : state.error ? (
        <ErrorState error={state.error} onRetry={state.reload} />
      ) : (
        <>
          <section aria-labelledby="people-heading">
            <h3 id="people-heading" className="text-sm font-semibold text-slate-900">
              People with access <span className="font-normal text-slate-400">({state.data.members.length})</span>
            </h3>
            <ul className="mt-1 divide-y divide-slate-100">
              {state.data.members.map((p) => (
                <PersonRow key={p.userId} person={p} boardId={boardId} canManage={state.data.board.permissions.share} onChanged={() => state.reload({ silent: true })} />
              ))}
            </ul>
            {!state.data.board.permissions.share && <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">Only owners can change who has access or create invite links.</p>}
          </section>
          {state.data.board.permissions.share && <LinkSection boardId={boardId} />}
        </>
      )}
    </Modal>
  );
}
