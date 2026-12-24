import { UserMinus, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { useAsync } from '../../hooks/useAsync.js';
import { api } from '../../lib/api.js';
import { ROLE_LABELS } from '../../lib/format.js';
import { toast } from '../../stores/toastStore.js';
import { useAuthStore } from '../../stores/authStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import Button from '../ui/Button.jsx';
import { FormError, SelectField, TextField } from '../ui/Field.jsx';
import Modal from '../ui/Modal.jsx';
import { Avatar, ErrorState, RoleBadge, Spinner } from '../ui/misc.jsx';

const GRANTABLE = ['editor', 'commenter', 'viewer'];

/** Workspace name, members and the danger zone. Owners manage; everyone else can see members and leave. */
export default function WorkspaceSettingsDialog({ workspace, onClose, onRenamed, onDeleted, onLeft }) {
  const me = useAuthStore((s) => s.user);
  const loadWorkspaces = useWorkspaceStore((s) => s.load);
  const isOwner = workspace.role === 'owner';
  const members = useAsync(() => api(`/api/workspaces/${workspace.id}/members`), [workspace.id]);
  const [name, setName] = useState(workspace.name);
  const [nameError, setNameError] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [invite, setInvite] = useState({ email: '', role: 'editor' });
  const [inviteError, setInviteError] = useState('');
  const [inviting, setInviting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState('');
  const [dangerError, setDangerError] = useState('');
  const [busyId, setBusyId] = useState(null);

  async function saveName(e) {
    e.preventDefault();
    setNameError('');
    setSavingName(true);
    try {
      await api(`/api/workspaces/${workspace.id}`, { method: 'PATCH', body: { name } });
      await loadWorkspaces();
      toast.success('Workspace renamed');
      onRenamed?.();
    } catch (err) {
      setNameError(Object.values(err.fieldErrors ?? {})[0] ?? err.message);
    } finally {
      setSavingName(false);
    }
  }

  async function addMember(e) {
    e.preventDefault();
    setInviteError('');
    setInviting(true);
    try {
      await api(`/api/workspaces/${workspace.id}/members`, { method: 'POST', body: invite });
      setInvite({ email: '', role: invite.role });
      toast.success('Member added');
      members.reload({ silent: true });
      loadWorkspaces();
    } catch (err) {
      setInviteError(Object.values(err.fieldErrors ?? {})[0] ?? err.message);
    } finally {
      setInviting(false);
    }
  }

  async function changeRole(member, role) {
    setBusyId(member.userId);
    try {
      await api(`/api/workspaces/${workspace.id}/members/${member.userId}`, { method: 'PATCH', body: { role } });
      members.reload({ silent: true });
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  }

  async function removeMember(member) {
    setBusyId(member.userId);
    try {
      await api(`/api/workspaces/${workspace.id}/members/${member.userId}`, { method: 'DELETE' });
      if (member.userId === me.id) {
        toast.success('You left the workspace');
        await loadWorkspaces();
        onLeft?.();
        return;
      }
      toast.success(`${member.name} was removed`);
      members.reload({ silent: true });
      loadWorkspaces();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  }

  async function deleteWorkspace() {
    setDangerError('');
    try {
      await api(`/api/workspaces/${workspace.id}`, { method: 'DELETE' });
      await loadWorkspaces();
      toast.success('Workspace deleted');
      onDeleted?.();
    } catch (err) {
      setDangerError(err.message);
    }
  }

  return (
    <Modal title="Workspace settings" description={isOwner ? 'Rename the workspace and manage who belongs to it.' : 'You are a member of this workspace.'} onClose={onClose} size="lg">
      <div className="space-y-6">
        {isOwner && (
          <form onSubmit={saveName} noValidate className="flex items-end gap-3">
            <TextField label="Workspace name" value={name} onChange={(e) => setName(e.target.value)} error={nameError} className="flex-1" maxLength={120} />
            <Button type="submit" loading={savingName} disabled={!name.trim() || name.trim() === workspace.name}>
              Save
            </Button>
          </form>
        )}

        <section aria-labelledby="ws-members">
          <h3 id="ws-members" className="text-sm font-semibold text-slate-900">
            Members
          </h3>
          {isOwner && (
            <form onSubmit={addMember} noValidate className="mt-3 flex flex-wrap items-start gap-3">
              <TextField label="Add by email" type="email" value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} placeholder="colleague@example.com" error={inviteError} className="min-w-52 flex-1" hint="They need a Mirro account." />
              <SelectField label="Role" value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value })} className="w-36">
                {GRANTABLE.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r]}
                  </option>
                ))}
              </SelectField>
              <Button type="submit" loading={inviting} className="mt-[26px]">
                <UserPlus size={16} aria-hidden="true" /> Add
              </Button>
            </form>
          )}
          {members.loading && !members.data ? (
            <Spinner label="Loading members" className="py-6" />
          ) : members.error ? (
            <ErrorState error={members.error} onRetry={members.reload} />
          ) : (
            <ul className="mt-3 divide-y divide-slate-100" data-testid="workspace-members">
              {members.data.members.map((m) => (
                <li key={m.userId} className="flex items-center gap-3 py-2.5">
                  <Avatar name={m.name} color={m.color} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-slate-900">
                      {m.name} {m.userId === me.id && <span className="font-normal text-slate-400">(you)</span>}
                    </p>
                    <p className="truncate text-xs text-slate-500">{m.email}</p>
                  </div>
                  {isOwner && !m.isOwner ? (
                    <SelectField label={`Role for ${m.name}`} hideLabel value={m.role} disabled={busyId === m.userId} onChange={(e) => changeRole(m, e.target.value)} className="w-32">
                      {GRANTABLE.map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABELS[r]}
                        </option>
                      ))}
                    </SelectField>
                  ) : (
                    <RoleBadge role={m.role} />
                  )}
                  {((isOwner && !m.isOwner) || (!isOwner && m.userId === me.id)) && (
                    <button type="button" onClick={() => removeMember(m)} disabled={busyId === m.userId} aria-label={m.userId === me.id ? 'Leave workspace' : `Remove ${m.name}`} title={m.userId === me.id ? 'Leave workspace' : 'Remove from workspace'} className="rounded-lg p-2 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40">
                      <UserMinus size={16} aria-hidden="true" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {isOwner && <p className="mt-2 text-xs text-slate-400">Removing someone also removes any access they had to boards in this workspace.</p>}
        </section>

        {isOwner && (
          <section aria-labelledby="ws-danger" className="rounded-xl border border-rose-200 p-4">
            <h3 id="ws-danger" className="text-sm font-semibold text-rose-700">
              Delete workspace
            </h3>
            <p className="mt-1 text-xs text-slate-600">This permanently deletes the workspace and all of its boards for everyone. Type the workspace name to confirm.</p>
            <div className="mt-3 flex items-start gap-3">
              <TextField label="Confirm name" value={confirmDelete} onChange={(e) => setConfirmDelete(e.target.value)} className="flex-1" placeholder={workspace.name} />
              <Button variant="danger" className="mt-[26px]" disabled={confirmDelete !== workspace.name} onClick={deleteWorkspace}>
                Delete
              </Button>
            </div>
            <div className="mt-3">
              <FormError>{dangerError}</FormError>
            </div>
          </section>
        )}
      </div>
    </Modal>
  );
}
