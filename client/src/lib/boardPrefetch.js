import { API_URL } from './config.js';

/**
 * Startup prefetch of the board's metadata (Phase 9N.1). When the page is opened on a board address with an evaluation token, the metadata
 * request starts together with the other startup requests instead of after them. BoardPage takes the result once; any failure falls back to
 * the normal request, so access is still decided by the server on that normal path. The token is only ever sent to the API of this page.
 */
const pending = new Map();
const MAX_AGE_MS = 15_000;

export function prefetchBoard(boardId, token) {
  const p = fetch(`${API_URL}/api/boards/${boardId}`, { headers: { Authorization: `Bearer ${token}` } }).then(async (res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  });
  p.catch(() => {});
  pending.set(boardId, { p, at: Date.now() });
}

/** The prefetched metadata of a board (once), or null. */
export function takePrefetchedBoard(boardId) {
  const e = pending.get(boardId);
  pending.delete(boardId);
  return e && Date.now() - e.at < MAX_AGE_MS ? e.p : null;
}

/** The board id of an address like /board/<uuid> (or /boards/<uuid>), else null. */
export const boardIdOfPath = (pathname) => pathname.match(/^\/boards?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i)?.[1] ?? null;
