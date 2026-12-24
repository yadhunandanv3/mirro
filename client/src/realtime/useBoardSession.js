import { useEffect, useState, useSyncExternalStore } from 'react';
import { refreshSession } from '../lib/api.js';
import { WS_URL } from '../lib/config.js';
import { useAuthStore } from '../stores/authStore.js';
import { BoardSession } from './boardSession.js';
import { createOutbox, createPersistence, scopeOf } from './localStore.js';
import { acquireSession } from './sessionRegistry.js';

const tokenExpiresSoon = (token, withinMs = 30_000) => {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return !payload.exp || payload.exp * 1000 - Date.now() < withinMs;
  } catch {
    return true;
  }
};

/**
 * Where the provider gets its access token: the in-memory token of the existing auth store, refreshed through the existing
 * single-flight refresh. Returns null when the session is really over, throws when the server just cannot be reached.
 */
export async function getAccessToken({ force = false } = {}) {
  const state = useAuthStore.getState();
  // Evaluation tokens cannot be refreshed: use the token until it expires, then the session is over.
  if (state.user?.kind === 'eval') return state.accessToken && !tokenExpiresSoon(state.accessToken, 0) ? state.accessToken : null;
  if (state.accessToken && !force && !tokenExpiresSoon(state.accessToken)) return state.accessToken;
  const ok = await refreshSession();
  const after = useAuthStore.getState();
  if (ok) return after.accessToken;
  if (after.status !== 'authenticated') return null; // refresh was refused: signed out
  throw new Error('network');
}

const noop = () => () => {};
const emptySnapshot = { generation: 0, doc: null, provider: null, localReady: false, resetting: false };

/** The board session for the signed-in user, shared across React remounts. */
export function useBoardSession({ boardId, role }) {
  const userId = useAuthStore((s) => s.user?.id);
  const [session, setSession] = useState(null);

  useEffect(() => {
    if (!userId || !boardId) return undefined;
    const handle = acquireSession(`${userId}:${boardId}`, () => {
      const scope = scopeOf(userId, boardId);
      const s = new BoardSession({
        boardId,
        userId,
        role,
        url: WS_URL,
        getToken: getAccessToken,
        createOutbox: () => createOutbox(scope),
        createPersistence: (doc) => createPersistence(scope, doc),
      });
      return s;
    });
    setSession(handle.session);
    const online = () => handle.session.getSnapshot().provider?.setOnline(true);
    const offline = () => handle.session.getSnapshot().provider?.setOnline(false);
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    if (navigator.onLine === false) handle.session.starting.then(offline);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      handle.release();
    };
    // role is only the initial hint; live role changes come from the server through the provider
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, boardId]);

  const snapshot = useSyncExternalStore(session?.subscribe ?? noop, session?.getSnapshot ?? (() => emptySnapshot));
  return { session, ...snapshot };
}

export { BoardSession };
