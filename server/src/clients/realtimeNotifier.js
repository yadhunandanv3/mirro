import { errorCode } from '@mirro/shared/db';

/**
 * Tells the realtime service that somebody's access changed, so their live WebSocket connections are re-checked NOW
 * instead of at the next periodic sweep (the sweep stays as the safety net).
 *
 * Fire-and-forget by design: it is called AFTER the database change committed, never blocks or fails the user's request,
 * and a failure only means the realtime service finds out a few seconds later through its sweep. The shared INTERNAL_SECRET
 * authenticates the call; the notification carries only an id, never a role (realtime re-reads the role from MySQL).
 */
export function createRealtimeNotifier({ config, logger }) {
  const enabled = Boolean(config.internalSecret && config.realtimeUrl);
  const timeoutMs = config.realtimeNotifyTimeoutMs ?? 2000;

  async function post(path) {
    if (!enabled) return false;
    try {
      const res = await fetch(new URL(path, config.realtimeUrl), {
        method: 'POST',
        headers: { 'x-internal-secret': config.internalSecret, 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) logger.warn('realtime refused a permission notification', { status: res.status });
      return res.ok;
    } catch (err) {
      logger.warn('could not notify realtime of a permission change; its periodic sweep will catch up', { code: errorCode(err) });
      return false;
    }
  }

  return {
    enabled,
    /** Re-check every connection on a board. */
    board: (boardId) => post(`/internal/boards/${encodeURIComponent(boardId)}/permissions/refresh`),
    /** Re-check every connection of a user (membership change, role change, logout). */
    user: (userId) => post(`/internal/users/${encodeURIComponent(userId)}/permissions/refresh`),
    boards: (boardIds) => Promise.all(boardIds.map((id) => post(`/internal/boards/${encodeURIComponent(id)}/permissions/refresh`))),
  };
}

/** Does nothing. Used when no INTERNAL_SECRET is configured, and by tests that do not run a realtime service. */
export const noopNotifier = Object.freeze({
  enabled: false,
  board: async () => false,
  user: async () => false,
  boards: async () => [],
});
