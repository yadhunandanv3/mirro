import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD, cleanupTestData, dbAvailable, startApi } from '../helpers/api.js';

/**
 * Phase 9J.2: session continuity around refresh-token rotation. The server behaviour (rotation, the 10 s grace period and replay
 * revocation) is unchanged; these tests pin it down, including the one case the browser can still hit: a refresh the server
 * processed whose response the browser never stored (documented in docs/PROGRESS.md, "Phase 9J.2").
 */
const available = await dbAvailable();
if (!available) console.warn('[api-auth-session-continuity.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('session continuity', () => {
  let api;
  beforeAll(async () => {
    api = await startApi();
  });
  afterAll(async () => {
    await cleanupTestData(api.pool);
    await api.close();
  });

  const withCookie = (cookie) => {
    const c = api.client();
    c.cookies.set('mirro_refresh', cookie);
    return c;
  };
  const age = (userId, ms) => api.pool.query('UPDATE auth_sessions SET rotated_at = ? WHERE user_id = ?', [new Date(Date.now() - ms), userId]);

  it('three rapid reloads (sequential refreshes with the cookie the browser stored) keep the session and the identity', async () => {
    const c = api.client();
    const user = await c.register('rapid');
    for (let i = 0; i < 3; i++) {
      const res = await c.post('/api/auth/refresh');
      expect(res.status).toBe(200);
      expect(res.body.user.id).toBe(user.id);
    }
    await age(user.id, 15_000); // returning after 15 s with the latest cookie is fine
    expect((await c.post('/api/auth/refresh')).status).toBe(200);
  });

  it('concurrent refreshes with the same cookie (several tabs) all succeed; exactly one rotates; the rotated cookie keeps working', async () => {
    const c = api.client();
    const user = await c.register('tabs');
    const cookie = c.cookies.get('mirro_refresh');
    const tabs = Array.from({ length: 5 }, () => withCookie(cookie));
    const results = await Promise.all(tabs.map((t) => t.post('/api/auth/refresh')));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    for (const r of results) expect(r.body.user.id).toBe(user.id);
    const rotated = tabs.map((t) => t.cookies.get('mirro_refresh')).filter((v) => v !== cookie);
    expect(rotated.length).toBe(1);
    const [[row]] = await api.pool.query('SELECT revoked_at FROM auth_sessions WHERE user_id = ?', [user.id]);
    expect(row.revoked_at).toBeNull();
    await age(user.id, 30_000); // the tab that received the rotated cookie returns after 30 s
    expect((await withCookie(rotated[0]).post('/api/auth/refresh')).status).toBe(200);
  });

  it('LOST RESPONSE: the server rotated but the browser kept the old cookie; inside the grace period it still works (and still holds the old cookie)', async () => {
    const c = api.client();
    const user = await c.register('lostgrace');
    const stale = c.cookies.get('mirro_refresh');
    expect((await withCookie(stale).post('/api/auth/refresh')).status).toBe(200); // response "lost": the new cookie is discarded
    const again = withCookie(stale);
    expect((await again.post('/api/auth/refresh')).status).toBe(200);
    expect(again.cookies.get('mirro_refresh')).toBe(stale); // the server cannot hand out a token it only stores hashed
    expect(user.id).toBeTruthy();
  });

  it('LOST RESPONSE after the grace period: replay protection ends the session (by design; the client now avoids creating this state)', async () => {
    const c = api.client();
    const user = await c.register('lostlate');
    const stale = c.cookies.get('mirro_refresh');
    expect((await withCookie(stale).post('/api/auth/refresh')).status).toBe(200);
    await age(user.id, 15_000);
    const res = await withCookie(stale).post('/api/auth/refresh');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('session_reused');
    const [[row]] = await api.pool.query('SELECT revoked_at FROM auth_sessions WHERE user_id = ?', [user.id]);
    expect(row.revoked_at).not.toBeNull();
  });

  it('logout ends the session for every tab that shares the cookie, and a reload afterwards stays signed out', async () => {
    const c = api.client();
    await c.register('logout');
    const cookie = c.cookies.get('mirro_refresh');
    const otherTab = withCookie(cookie);
    expect((await c.post('/api/auth/logout')).status).toBe(204);
    expect((await c.post('/api/auth/refresh')).status).toBe(401);
    expect((await otherTab.post('/api/auth/refresh')).status).toBe(401);
  });

  it('a revoked session and an expired session are rejected, and refresh never loops (each call is one request, one answer)', async () => {
    const a = api.client();
    const ua = await a.register('revoked');
    await api.pool.query('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ?', [new Date(), ua.id]);
    expect((await a.post('/api/auth/refresh')).status).toBe(401);
    const b = api.client();
    const ub = await b.register('expired');
    await api.pool.query('UPDATE auth_sessions SET expires_at = ? WHERE user_id = ?', [new Date(Date.now() - 1000), ub.id]);
    expect((await b.post('/api/auth/refresh')).status).toBe(401);
  });

  it('revoking one session by replay detection does not touch another user or another session of the same user', async () => {
    const first = api.client();
    const user = await first.register('multi');
    const second = api.client(); // a second device: logs in with the same credentials
    const login = await second.post('/api/auth/login', { email: user.email, password: PASSWORD });
    const bystander = api.client();
    const other = await bystander.register('bystander');
    const stale = first.cookies.get('mirro_refresh');
    expect((await withCookie(stale).post('/api/auth/refresh')).status).toBe(200);
    await age(user.id, 15_000);
    expect((await withCookie(stale).post('/api/auth/refresh')).status).toBe(401); // first device's session is revoked
    expect((await bystander.post('/api/auth/refresh')).status).toBe(200);
    expect((await bystander.post('/api/auth/refresh')).body.user.id).toBe(other.id);
    expect(login.status).toBe(200);
    expect((await second.post('/api/auth/refresh')).status).toBe(200);
  });
});
