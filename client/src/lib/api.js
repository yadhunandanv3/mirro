import { useAuthStore } from '../stores/authStore.js';
import { clearUserCaches } from '../realtime/localStore.js';
import { API_URL } from './config.js';
import { forgetEvalToken } from './evalBootstrap.js';

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** Server validation details as { fieldName: message }. */
  get fieldErrors() {
    const out = {};
    if (Array.isArray(this.details)) for (const d of this.details) if (d.path && !out[d.path]) out[d.path] = d.message;
    return out;
  }
}

async function send(path, { method = 'GET', body, token, signal, keepalive = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  // Cookie-authenticated endpoints require this header (CSRF guard); it also forces a CORS preflight.
  if (path.startsWith('/api/auth/')) headers['X-Requested-With'] = 'mirro';
  try {
    return await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'include',
      signal,
      keepalive,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError(0, 'network_error', 'Cannot reach the server. Check your connection and try again.');
  }
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function toError(res) {
  const data = await readJson(res);
  const e = data?.error;
  return new ApiError(res.status, e?.code ?? 'error', e?.message ?? `Request failed (${res.status})`, e?.details);
}

let refreshInFlight = null;

/**
 * Exchange the HttpOnly refresh cookie for a new access token. SINGLE-FLIGHT: while one refresh is running every
 * caller shares its promise, so ten parallel 401s cause one network call. Resolves true on success, false otherwise.
 */
export function refreshSession() {
  // An evaluation session has no refresh cookie of its own. Calling the cookie endpoint here could swap in a normal
  // user who is signed in in the same browser, so it is never done: the token is used until it expires.
  if (useAuthStore.getState().user?.kind === 'eval') {
    forgetEvalToken();
    useAuthStore.getState().clear();
    return Promise.resolve(false);
  }
  if (!refreshInFlight) {
    const epoch = useAuthStore.getState().epoch;
    refreshInFlight = (async () => {
      try {
        // keepalive: the server rotates the refresh cookie when it PROCESSES this request. A navigation that cancelled the request before the
        // response arrived would leave the browser with the old cookie, and after the 10 s grace period the replay protection would end the
        // session. A keepalive request is not cancelled by leaving the page, so the rotated cookie is always stored.
        const res = await send('/api/auth/refresh', { method: 'POST', keepalive: true });
        if (res.ok) {
          const data = await readJson(res);
          return useAuthStore.getState().applyRefresh(epoch, { user: data.user, accessToken: data.accessToken }); // false: signed out or in again meanwhile
        }
        if (useAuthStore.getState().epoch === epoch) useAuthStore.getState().clear(); // a refusal that belongs to an older session must not sign out a newer one
        return false;
      } catch {
        // Server unreachable: keep any existing session in memory, but report failure to the caller.
        return false;
      } finally {
        refreshInFlight = null;
      }
    })();
  }
  return refreshInFlight;
}

/** Called once at startup to restore a session after a page reload. */
export async function restoreSession() {
  const ok = await refreshSession();
  if (!ok && useAuthStore.getState().status === 'loading') useAuthStore.getState().clear();
  return ok;
}

/**
 * Call the API. Adds the in-memory access token. On a 401 it refreshes the session ONCE (single-flight) and retries
 * ONCE. A second 401 is returned as an error, so there is never a refresh loop. `auth: false` is for login,
 * register, refresh and logout, which never trigger a refresh.
 */
export async function api(path, { method = 'GET', body, auth = true, signal } = {}) {
  const attempt = () => send(path, { method, body, signal, token: auth ? useAuthStore.getState().accessToken : undefined });
  let res = await attempt();
  if (res.status === 401 && auth) {
    const refreshed = await refreshSession();
    if (refreshed) res = await attempt();
  }
  if (!res.ok) throw await toError(res);
  return res.status === 204 ? null : readJson(res);
}

/** Sign-in, sign-up and sign-out. These talk to the cookie endpoints and update the in-memory session. */
export async function login(credentials) {
  const data = await api('/api/auth/login', { method: 'POST', body: credentials, auth: false });
  useAuthStore.getState().setSession(data);
  return data;
}

export async function register(details) {
  const data = await api('/api/auth/register', { method: 'POST', body: details, auth: false });
  useAuthStore.getState().setSession(data);
  return data;
}

export async function logout() {
  const userId = useAuthStore.getState().user?.id;
  if (useAuthStore.getState().user?.kind === 'eval') {
    // Never call the cookie logout endpoint for an evaluation session: it would end a normal user's session.
    forgetEvalToken();
    useAuthStore.getState().clear();
    return;
  }
  try {
    await api('/api/auth/logout', { method: 'POST', auth: false });
  } finally {
    useAuthStore.getState().clear();
    // Remove this user's cached boards from the device (boards with unsynced changes are kept, still scoped to the user).
    if (userId) void clearUserCaches(userId);
  }
}
