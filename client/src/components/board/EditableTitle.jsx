import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { toast } from '../../stores/toastStore.js';

/** The board title; people who may rename it can click to edit (Enter saves, Escape cancels). */
export default function EditableTitle({ boardId, title, canRename, onRenamed }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);
  const input = useRef(null);
  useEffect(() => setValue(title), [title]);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);

  const commit = async () => {
    setEditing(false);
    const next = value.trim();
    if (!next || next === title) return setValue(title);
    try {
      const res = await api(`/api/boards/${boardId}`, { method: 'PATCH', body: { title: next } });
      onRenamed(res?.board?.title ?? next);
    } catch (err) {
      setValue(title);
      toast.error(err?.message ?? 'Could not rename the board');
    }
  };

  if (editing) {
    return (
      <input
        ref={input}
        aria-label="Board title"
        data-testid="board-title-input"
        value={value}
        maxLength={120}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            setValue(title);
            setEditing(false);
          }
        }}
        className="h-8 w-full min-w-0 max-w-xs rounded-md border border-indigo-300 bg-white px-2 text-sm font-semibold text-slate-900 outline-2 outline-indigo-600"
      />
    );
  }
  return canRename ? (
    <button type="button" data-testid="board-title" title={`${title} (click to rename)`} aria-label={`Board title: ${title}. Click to rename`} onClick={() => setEditing(true)} className="max-w-full truncate rounded-md px-2 py-1 text-left text-sm font-semibold text-slate-900 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600">
      {title}
    </button>
  ) : (
    <h1 data-testid="board-title" title={title} className="max-w-full truncate px-2 py-1 text-sm font-semibold text-slate-900">
      {title}
    </h1>
  );
}
