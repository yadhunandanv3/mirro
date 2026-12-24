import { api } from '../lib/api.js';

const board = (id) => `/api/boards/${encodeURIComponent(id)}/comments`;

/** All threads of a board (any status), following the cursor up to a bound. Resolved ones are filtered in the panel. */
export async function fetchThreads(boardId, signal) {
  const threads = [];
  let users = {};
  let counts = { open: 0, resolved: 0 };
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const q = `?status=all&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const data = await api(`${board(boardId)}${q}`, { signal });
    threads.push(...data.threads);
    users = { ...users, ...data.users };
    counts = data.counts;
    cursor = data.nextCursor;
    if (!cursor) break;
  }
  return { threads, users, counts, truncated: Boolean(cursor) };
}

export const createComment = (boardId, payload) => api(board(boardId), { method: 'POST', body: payload });
export const editComment = (id, body) => api(`/api/comments/${encodeURIComponent(id)}`, { method: 'PATCH', body: { body } });
export const deleteComment = (id) => api(`/api/comments/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const resolveThread = (id, resolved) => api(`/api/comments/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: { resolved } });
export const fetchMembers = (boardId) => api(`${board(boardId)}/mentionable`);

export function commentErrorMessage(err) {
  if (err?.code === 'network_error') return 'You seem to be offline. Your text is kept here; send it again when you are back.';
  const known = {
    forbidden: 'You do not have permission to do that on this board.',
    object_not_found: 'That object no longer exists, so it cannot be commented on.',
    comment_not_found: 'That conversation no longer exists.',
    validation_failed: err?.message,
    rate_limited: 'Too many requests. Please wait a moment.',
  };
  return known[err?.code] ?? (err?.message || 'Something went wrong. Please try again.');
}
