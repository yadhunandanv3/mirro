import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, login, logout, refreshSession, restoreSession } from '../../client/src/lib/api.js';
import { ROLE_LABELS, initials, safeReturnTo, timeAgo } from '../../client/src/lib/format.js';
import { useAuthStore } from '../../client/src/stores/authStore.js';

const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const session = (token = 'tok-1') => ({ user: { id: 'u1', name: 'Ada', email: 'ada@example.com', color: '#4F46E5', kind: 'user' }, accessToken: token, expiresIn: 900 });

describe('client API layer', () => {
  let calls;
  beforeEach(() => {
    calls = [];
    useAuthStore.setState({ status: 'authenticated', user: session().user, accessToken: 'tok-old' });
  });
  afterEach(() => vi.restoreAllMocks());

  const mockFetch = (handler) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init = {}) => {
        const path = new URL(url).pathname;
        calls.push({ path, method: init.method ?? 'GET', auth: init.headers?.Authorization, credentials: init.credentials, headers: init.headers, keepalive: init.keepalive });
        return handler(path, init, calls.length);
      }),
    );

  it('sends the in-memory access token and credentials, never writes the token to storage', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem });
    mockFetch(() => json(200, { ok: true }));
    await api('/api/boards');
    expect(calls[0]).toMatchObject({ path: '/api/boards', auth: 'Bearer tok-old', credentials: 'include' });
    expect(setItem).not.toHaveBeenCalled();
  });

  it('on 401 refreshes once and retries the request with the new token', async () => {
    mockFetch((path, _init, n) => {
      if (path === '/api/auth/refresh') return json(200, session('tok-new'));
      return n === 1 ? json(401, { error: { code: 'token_expired', message: 'expired' } }) : json(200, { boards: [] });
    });
    const data = await api('/api/boards');
    expect(data).toEqual({ boards: [] });
    expect(calls.map((c) => c.path)).toEqual(['/api/boards', '/api/auth/refresh', '/api/boards']);
    expect(calls[2].auth).toBe('Bearer tok-new');
    expect(calls[1].headers['X-Requested-With']).toBe('mirro'); // CSRF header on the cookie endpoint
    expect(useAuthStore.getState().accessToken).toBe('tok-new');
  });

  it('sends the refresh with keepalive (a navigation must not cancel a refresh the server may already have rotated) and nothing else', async () => {
    mockFetch((path, _init, n) => {
      if (path === '/api/auth/refresh') return json(200, session('tok-new'));
      return n === 1 ? json(401, { error: { code: 'token_expired', message: 'expired' } }) : json(200, { boards: [] });
    });
    await api('/api/boards');
    expect(calls.map((c) => [c.path, c.keepalive])).toEqual([['/api/boards', false], ['/api/auth/refresh', true], ['/api/boards', false]]);
    expect(calls[1].credentials).toBe('include'); // the cookie is still sent; nothing about the cookie policy changed
  });

  it('a refresh answered AFTER a logout does not bring the signed-out session back', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    mockFetch(async (path) => {
      if (path === '/api/auth/refresh') {
        await gate;
        return json(200, session('tok-late'));
      }
      return new Response(null, { status: 204 });
    });
    const pending = refreshSession();
    await logout();
    release();
    expect(await pending).toBe(false);
    expect(useAuthStore.getState()).toMatchObject({ status: 'anonymous', user: null, accessToken: null });
  });

  it('a refusal that belongs to an older session does not sign out a newer sign-in', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    mockFetch(async (path) => {
      if (path === '/api/auth/refresh') {
        await gate;
        return json(401, { error: { code: 'invalid_session', message: 'x' } });
      }
      return json(200, null);
    });
    const pending = refreshSession();
    useAuthStore.getState().setSession(session('tok-new-login'));
    release();
    expect(await pending).toBe(false);
    expect(useAuthStore.getState()).toMatchObject({ status: 'authenticated', accessToken: 'tok-new-login' });
  });

  it('single-flight: ten parallel 401s cause exactly one refresh call', async () => {
    let refreshes = 0;
    mockFetch(async (path, init) => {
      if (path === '/api/auth/refresh') {
        refreshes++;
        await new Promise((r) => setTimeout(r, 30));
        return json(200, session('tok-shared'));
      }
      return init.headers.Authorization === 'Bearer tok-shared' ? json(200, { ok: true }) : json(401, { error: { code: 'token_expired', message: 'x' } });
    });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => api(`/api/boards/${i}`)));
    expect(results).toHaveLength(10);
    expect(refreshes).toBe(1);
  });

  it('never loops: a 401 after a successful refresh is returned as an error after exactly one retry', async () => {
    mockFetch((path) => (path === '/api/auth/refresh' ? json(200, session('tok-new')) : json(401, { error: { code: 'unauthenticated', message: 'nope' } })));
    await expect(api('/api/boards')).rejects.toMatchObject({ status: 401 });
    expect(calls.filter((c) => c.path === '/api/auth/refresh')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/api/boards')).toHaveLength(2);
  });

  it('when the refresh itself fails, signs out locally and surfaces the 401', async () => {
    mockFetch((path) => (path === '/api/auth/refresh' ? json(401, { error: { code: 'invalid_session', message: 'gone' } }) : json(401, { error: { code: 'token_expired', message: 'x' } })));
    await expect(api('/api/boards')).rejects.toMatchObject({ status: 401 });
    expect(useAuthStore.getState()).toMatchObject({ status: 'anonymous', accessToken: null, user: null });
    expect(calls.filter((c) => c.path === '/api/auth/refresh')).toHaveLength(1);
  });

  it('does not try to refresh for auth endpoints (a wrong password is just an error)', async () => {
    useAuthStore.setState({ status: 'anonymous', user: null, accessToken: null });
    mockFetch(() => json(401, { error: { code: 'invalid_credentials', message: 'Incorrect email or password' } }));
    await expect(login({ email: 'a@b.co', password: 'x' })).rejects.toMatchObject({ code: 'invalid_credentials', message: 'Incorrect email or password' });
    expect(calls).toHaveLength(1);
  });

  it('login stores the session in memory; logout clears it even if the request fails', async () => {
    useAuthStore.setState({ status: 'anonymous', user: null, accessToken: null });
    mockFetch(() => json(200, session('tok-login')));
    await login({ email: 'a@b.co', password: 'pw' });
    expect(useAuthStore.getState()).toMatchObject({ status: 'authenticated', accessToken: 'tok-login' });
    mockFetch(() => {
      throw new TypeError('network down');
    });
    await expect(logout()).rejects.toBeInstanceOf(ApiError);
    expect(useAuthStore.getState().status).toBe('anonymous');
  });

  it('restoreSession resolves to anonymous when there is no valid cookie, and authenticated when there is', async () => {
    useAuthStore.setState({ status: 'loading', user: null, accessToken: null });
    mockFetch(() => json(401, { error: { code: 'invalid_session', message: 'x' } }));
    expect(await restoreSession()).toBe(false);
    expect(useAuthStore.getState().status).toBe('anonymous');

    useAuthStore.setState({ status: 'loading', user: null, accessToken: null });
    mockFetch(() => json(200, session('tok-restored')));
    expect(await restoreSession()).toBe(true);
    expect(useAuthStore.getState()).toMatchObject({ status: 'authenticated', accessToken: 'tok-restored' });
  });

  it('restoreSession with the server unreachable still leaves the app usable (anonymous)', async () => {
    useAuthStore.setState({ status: 'loading', user: null, accessToken: null });
    mockFetch(() => {
      throw new TypeError('offline');
    });
    expect(await refreshSession()).toBe(false);
    expect(await restoreSession()).toBe(false);
    expect(useAuthStore.getState().status).toBe('anonymous');
  });

  it('exposes server validation details as field errors', async () => {
    mockFetch(() => json(400, { error: { code: 'validation_failed', message: 'Password must be at least 8 characters', details: [{ path: 'password', message: 'Password must be at least 8 characters' }] } }));
    const err = await api('/api/x', { method: 'POST', body: {} }).catch((e) => e);
    expect(err.fieldErrors).toEqual({ password: 'Password must be at least 8 characters' });
  });

  it('turns network failures into a friendly ApiError and returns null for 204', async () => {
    mockFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(api('/api/boards')).rejects.toMatchObject({ status: 0, code: 'network_error' });
    mockFetch(() => new Response(null, { status: 204 }));
    expect(await api('/api/x', { method: 'DELETE' })).toBeNull();
  });
});

describe('client helpers', () => {
  it('only allows in-app return paths', () => {
    expect(safeReturnTo('/join/abc')).toBe('/join/abc');
    expect(safeReturnTo('/board/1?x=2')).toBe('/board/1?x=2');
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '', null, undefined, '/ok\n//evil', 'relative']) {
      expect(safeReturnTo(bad), String(bad)).toBeNull();
    }
  });

  it('formats names, roles and times', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('  single ')).toBe('S');
    expect(initials('')).toBe('?');
    expect(ROLE_LABELS.commenter).toBe('Commenter');
    const now = new Date('2026-12-22T12:00:00Z').getTime();
    expect(timeAgo('2026-12-22T11:59:50Z', now)).toBe('just now');
    expect(timeAgo('2026-12-22T09:00:00Z', now)).toBe('3 hours ago');
    expect(timeAgo('2026-12-20T12:00:00Z', now)).toBe('2 days ago');
  });
});
