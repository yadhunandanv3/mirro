import { useState } from 'react';
import Button from '../ui/Button.jsx';
import { FormError, SelectField, TextField } from '../ui/Field.jsx';
import Modal from '../ui/Modal.jsx';

/** One text field + submit. Used to create or rename workspaces and boards. */
export function TextPromptDialog({ title, description, label, initial = '', submitLabel, onSubmit, onClose, placeholder, extra }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    if (!value.trim()) {
      setError(`${label} is required`);
      return;
    }
    setError('');
    setFormError('');
    setBusy(true);
    try {
      await onSubmit(value.trim());
    } catch (err) {
      setError(Object.values(err.fieldErrors ?? {})[0] ?? '');
      setFormError(Object.keys(err.fieldErrors ?? {}).length ? '' : err.message);
      setBusy(false);
    }
  }

  return (
    <Modal title={title} description={description} onClose={onClose}>
      <form onSubmit={submit} noValidate className="space-y-4">
        <FormError>{formError}</FormError>
        <TextField data-autofocus label={label} value={value} onChange={(e) => setValue(e.target.value)} error={error} placeholder={placeholder} maxLength={160} />
        {extra?.({ busy })}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Create a board: a title plus the workspace to put it in (only workspaces where the user can create boards). */
export function CreateBoardDialog({ workspaces, defaultWorkspaceId, onSubmit, onClose }) {
  const [workspaceId, setWorkspaceId] = useState(defaultWorkspaceId ?? workspaces[0]?.id ?? '');
  return (
    <TextPromptDialog
      title="Create a board"
      description="A board is an infinite canvas you can share with your team."
      label="Board name"
      placeholder="e.g. Sprint retrospective"
      submitLabel="Create board"
      onClose={onClose}
      onSubmit={(title) => onSubmit({ title, workspaceId })}
      extra={() =>
        workspaces.length > 1 ? (
          <SelectField label="Workspace" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </SelectField>
        ) : null
      }
    />
  );
}

export function ConfirmDialog({ title, children, confirmLabel = 'Delete', onConfirm, onClose, danger = true }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run() {
    setBusy(true);
    setError('');
    try {
      await onConfirm();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  return (
    <Modal title={title} onClose={onClose} size="sm">
      <div className="space-y-4">
        <div className="text-sm text-slate-600">{children}</div>
        <FormError>{error}</FormError>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" data-autofocus onClick={onClose}>
            Cancel
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} loading={busy} onClick={run}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
