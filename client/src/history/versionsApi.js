import { api } from '../lib/api.js';

const base = (boardId) => `/api/boards/${encodeURIComponent(boardId)}/versions`;

export const listVersions = (boardId, signal) => api(base(boardId), { signal });
export const saveVersion = (boardId, name) => api(base(boardId), { method: 'POST', body: { name } });
export const restoreVersion = (boardId, versionId) => api(`${base(boardId)}/${encodeURIComponent(versionId)}/restore`, { method: 'POST' });

export function versionErrorMessage(err) {
  const known = {
    forbidden: 'Only editors can save or restore versions.',
    version_not_found: 'That version no longer exists. The list was refreshed.',
    version_unreadable: 'That version is damaged and cannot be restored.',
    version_invalid: 'That version contains invalid objects and cannot be restored.',
    board_busy: 'The board was busy and nothing was changed. Please try again.',
    room_unavailable: 'The board is temporarily unavailable. Please try again.',
    not_durable: 'The change could not be saved yet. Please check the board and try again.',
    persistence_unavailable: 'The change could not be saved. Nothing was changed.',
    validation_failed: err?.message,
  };
  return known[err?.code] ?? (err?.message || 'Something went wrong. Please try again.');
}
