import { useAuthStore } from '../stores/authStore.js';
import { boardIdOfPath, prefetchBoard } from './boardPrefetch.js';
import { API_URL } from './config.js';

/**
 * Evaluation-only browser access (architecture section 0.3). The company's browsers cannot sign in (evaluation users have
 * no password), so when the server runs with EVAL_ENABLED=true a board can be opened with a token in the URL FRAGMENT:
 *
 *     /board/<board_id>#eval_token=<jwt>        (#token=<jwt> is accepted as an alias)
 *
 * A fragment is never sent to any server, proxy log or Referer header. It is read once and REMOVED from the address bar
 * immediately. The token then lives in memory (the auth store) and in sessionStorage of THIS TAB only, so a reload of the
 * evaluation tab keeps working. It is never written to localStorage, cookies or the server. With the flag off the fragment
 * is dropped and nothing is stored. An evaluation session never touches the cookie of a normal signed-in user.
 */
export const EVAL_STORAGE_KEY = 'mirro.eval.token';
const FRAGMENT = /(?:^#|&)(?:eval_token|token)=([^&]+)/;

/** Read and remove the token from the URL fragment. Returns the token or null. Leaves any other fragment alone. */
export function takeTokenFromFragment(win = window) {
  const match = FRAGMENT.exec(win.location.hash);
  if (!match) return null;
  let token = null;
  try {
    token = decodeURIComponent(match[1]);
  } catch {
    token = null;
  }
  const rest = win.location.hash.replace(FRAGMENT, '').replace(/^#?&/, '#');
  const cleanHash = rest === '#' ? '' : rest;
  win.history.replaceState(win.history.state, '', `${win.location.pathname}${win.location.search}${cleanHash}`);
  return token;
}

export const isEvalSession = () => useAuthStore.getState().user?.kind === 'eval';

export function forgetEvalToken(win = window) {
  try {
    win.sessionStorage.removeItem(EVAL_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}

async function evalEnabled() {
  try {
    const res = await fetch(`${API_URL}/api/config`);
    return res.ok && (await res.json()).evalEnabled === true;
  } catch {
    return false;
  }
}

/** Try to start an evaluation session from a token. Resolves true when the store now holds an evaluation user. */
export async function startEvalSession(token, win = window) {
  // The configuration check and the identity request are independent: they run at the same time (they used to run one after the other).
  const [enabled, meResult] = token
    ? await Promise.all([
        evalEnabled(),
        fetch(`${API_URL}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null),
      ])
    : [false, null];
  if (!token || !enabled) {
    forgetEvalToken(win);
    return false;
  }
  try {
    const user = meResult?.ok ? (await meResult.json()).user : null;
    if (user?.kind !== 'eval') throw new Error('not an evaluation token');
    win.sessionStorage.setItem(EVAL_STORAGE_KEY, token);
    useAuthStore.getState().setSession({ user, accessToken: token });
    return true;
  } catch {
    forgetEvalToken(win);
    return false;
  }
}

/** Startup: an evaluation token (fragment first, then this tab's storage) wins over the cookie session; otherwise normal restore. */
export async function initSession(restoreSession, win = window) {
  const fromFragment = takeTokenFromFragment(win);
  let stored = null;
  try {
    stored = win.sessionStorage.getItem(EVAL_STORAGE_KEY);
  } catch {
    stored = null;
  }
  const token = fromFragment ?? stored;
  const boardId = token ? boardIdOfPath(win.location.pathname) : null;
  if (boardId) prefetchBoard(boardId, token); // starts with the other startup requests; BoardPage uses it, or falls back to the normal request
  if (token && (await startEvalSession(token, win))) return true;
  return restoreSession();
}
