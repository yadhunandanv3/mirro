import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken, signAccessToken } from '@mirro/shared/auth';
import { PASSWORD, TEST_SECRET, cleanupTestData, dbAvailable, startApi, uniqueEmail } from '../helpers/api.js';

const available = await dbAvailable();
if (!available) console.warn('[api-auth.test] skipped: MySQL is not configured or not reachable.');

describe.skipIf(!available)('authentication API', () => {
  let api;
  beforeAll(async () => {
    api = await startApi();
  });
  afterAll(async () => {
    await cleanupTestData(api.pool);
    await api.close();
  });

  describe('registration', () => {
    it('creates the user, a personal workspace and an owner membership, and starts a session', async () => {
      const c = api.client();
      const email = uniqueEmail('reg');
      const res = await c.post('/api/auth/register', { name: 'Ada Lovelace', email, password: PASSWORD });
      expect(res.status).toBe(201);
      expect(res.body.user).toMatchObject({ name: 'Ada Lovelace', email, kind: 'user' });
      expect(typeof res.body.accessToken).toBe('string');
      expect(res.body.expiresIn).toBe(900);

      const [[ws]] = await api.pool.query(
        `SELECT w.id, w.name, w.owner_id, wm.role FROM workspaces w JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = w.owner_id WHERE w.id = ?`,
        [res.body.workspaceId],
      );
      expect(ws).toMatchObject({ name: "Ada Lovelace's workspace", owner_id: res.body.user.id, role: 'owner' });
    });

    it('never returns a password or hash, and stores a bcrypt hash', async () => {
      const c = api.client();
      const email = uniqueEmail('secrecy');
      const res = await c.post('/api/auth/register', { name: 'Secrecy Test', email, password: PASSWORD });
      expect(res.text).not.toMatch(/password|hash/i);
      const [[row]] = await api.pool.query('SELECT password_hash FROM users WHERE email = ?', [email]);
      expect(row.password_hash).toMatch(/^\$2[aby]\$/);
      expect(row.password_hash).not.toContain(PASSWORD);
    });

    it('sets an HttpOnly refresh cookie scoped to /api/auth and stores only its hash', async () => {
      const c = api.client();
      const res = await c.post('/api/auth/register', { name: 'Cookie Test', email: uniqueEmail('cookie'), password: PASSWORD });
      const cookie = res.setCookie.find((l) => l.startsWith('mirro_refresh='));
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/Path=\/api\/auth/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).not.toMatch(/Secure/i); // development default
      const raw = c.cookies.get('mirro_refresh');
      const [rows] = await api.pool.query('SELECT token_hash FROM auth_sessions WHERE user_id = ?', [res.body.user.id]);
      expect(rows).toHaveLength(1);
      expect(rows[0].token_hash).toBe(hashToken(raw));
      expect(rows[0].token_hash).not.toBe(raw);
      expect(res.text).not.toContain(raw); // the refresh token is never in the body
    });

    it('normalises the email (trim + lower case) and rejects duplicates in any casing', async () => {
      const c = api.client();
      const base = uniqueEmail('Case');
      const res = await c.post('/api/auth/register', { name: 'Case', email: `  ${base.toUpperCase()}  `, password: PASSWORD });
      expect(res.status).toBe(201);
      expect(res.body.user.email).toBe(base.toLowerCase());
      const dup = await api.client().post('/api/auth/register', { name: 'Dup', email: base.toLowerCase(), password: PASSWORD });
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('email_taken');
      const dup2 = await api.client().post('/api/auth/register', { name: 'Dup', email: base.toUpperCase(), password: PASSWORD });
      expect(dup2.status).toBe(409);
    });

    it('validates input with clear errors', async () => {
      const c = api.client();
      const short = await c.post('/api/auth/register', { name: 'X', email: uniqueEmail('v'), password: 'short' });
      expect(short.status).toBe(400);
      expect(short.body.error.code).toBe('validation_failed');
      expect(short.body.error.details[0].path).toBe('password');
      const badEmail = await c.post('/api/auth/register', { name: 'X', email: 'not-an-email', password: PASSWORD });
      expect(badEmail.status).toBe(400);
      expect(badEmail.body.error.details[0].path).toBe('email');
      const noName = await c.post('/api/auth/register', { name: '   ', email: uniqueEmail('v'), password: PASSWORD });
      expect(noName.status).toBe(400);
      const tooLong = await c.post('/api/auth/register', { name: 'X', email: uniqueEmail('v'), password: 'a'.repeat(80) });
      expect(tooLong.status).toBe(400);
    });

    it('creates no partial data when registration fails validation', async () => {
      const email = uniqueEmail('nopartial');
      await api.client().post('/api/auth/register', { name: 'X', email, password: 'x' });
      const [rows] = await api.pool.query('SELECT id FROM users WHERE email = ?', [email]);
      expect(rows).toHaveLength(0);
    });
  });

  describe('login and access tokens', () => {
    let email;
    beforeAll(async () => {
      email = (await api.client().register('login')).email;
    });

    it('logs in with valid credentials (email is case-insensitive) and GET /me returns the user', async () => {
      const c = api.client();
      const res = await c.post('/api/auth/login', { email: email.toUpperCase(), password: PASSWORD });
      expect(res.status).toBe(200);
      expect(res.body.user.email).toBe(email);
      expect(c.cookies.has('mirro_refresh')).toBe(true);
      const me = await c.get('/api/auth/me', { token: res.body.accessToken });
      expect(me.status).toBe(200);
      expect(me.body.user).toMatchObject({ email, kind: 'user' });
      expect(me.text).not.toMatch(/password|hash/i);
    });

    it('rejects a wrong password and an unknown email with the same message', async () => {
      const wrong = await api.client().post('/api/auth/login', { email, password: 'definitely wrong' });
      const unknown = await api.client().post('/api/auth/login', { email: uniqueEmail('nobody'), password: PASSWORD });
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body.error).toEqual(unknown.body.error);
      expect(wrong.body.error.code).toBe('invalid_credentials');
    });

    it('rejects missing, malformed, forged and unsigned tokens with 401', async () => {
      const c = api.client();
      expect((await c.get('/api/auth/me')).status).toBe(401);
      expect((await c.get('/api/auth/me', { token: 'garbage' })).status).toBe(401);
      const forged = signAccessToken({ secret: 'a-different-secret-that-is-long-enough-123', userId: crypto.randomUUID(), sid: crypto.randomUUID(), ttlSeconds: 600 });
      expect((await c.get('/api/auth/me', { token: forged })).status).toBe(401);
      const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: crypto.randomUUID(), kind: 'user', sid: crypto.randomUUID(), exp: Math.floor(Date.now() / 1000) + 600 })}.`;
      expect((await c.get('/api/auth/me', { token: none })).status).toBe(401);
    });

    it('rejects an expired access token with the code token_expired', async () => {
      const c = api.client();
      const user = await c.register('expired');
      const [[s]] = await api.pool.query('SELECT id FROM auth_sessions WHERE user_id = ?', [user.id]);
      const past = Math.floor(Date.now() / 1000) - 3600;
      const expired = signAccessToken({ secret: TEST_SECRET, userId: user.id, sid: s.id, ttlSeconds: 60, now: past });
      const res = await c.get('/api/auth/me', { token: expired });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('token_expired');
    });

    it('rejects a valid token whose session no longer exists or was revoked', async () => {
      const c = api.client();
      const user = await c.register('revoked');
      await api.pool.query('UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE user_id = ?', [user.id]);
      const res = await c.get('/api/auth/me');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('session_revoked');
    });
  });

  describe('refresh token rotation and logout', () => {
    it('restores a session from the cookie alone and rotates the refresh token', async () => {
      const c = api.client();
      const user = await c.register('refresh');
      const oldCookie = c.cookies.get('mirro_refresh');
      c.token = null; // simulate a page reload: only the cookie survives
      const res = await c.post('/api/auth/refresh');
      expect(res.status).toBe(200);
      expect(res.body.user.id).toBe(user.id);
      const newCookie = c.cookies.get('mirro_refresh');
      expect(newCookie).toBeTruthy();
      expect(newCookie).not.toBe(oldCookie);
      expect((await c.get('/api/auth/me', { token: res.body.accessToken })).status).toBe(200);
      const [[row]] = await api.pool.query('SELECT token_hash, prev_token_hash FROM auth_sessions WHERE user_id = ?', [user.id]);
      expect(row.token_hash).toBe(hashToken(newCookie));
      expect(row.prev_token_hash).toBe(hashToken(oldCookie));
    });

    it('tolerates a concurrent refresh with the previous token inside the grace window (no new cookie issued)', async () => {
      const c = api.client();
      await c.register('grace');
      const oldCookie = c.cookies.get('mirro_refresh');
      expect((await c.post('/api/auth/refresh')).status).toBe(200);
      const other = api.client();
      other.cookies.set('mirro_refresh', oldCookie);
      const res = await other.post('/api/auth/refresh');
      expect(res.status).toBe(200);
      expect(other.cookies.get('mirro_refresh')).toBe(oldCookie); // unchanged: the server cannot re-issue a token it only stores hashed
    });

    it('revokes the whole session when an old refresh token is replayed after the grace window', async () => {
      const c = api.client();
      const user = await c.register('reuse');
      const stolen = c.cookies.get('mirro_refresh');
      expect((await c.post('/api/auth/refresh')).status).toBe(200);
      const legit = c.cookies.get('mirro_refresh');
      await api.pool.query('UPDATE auth_sessions SET rotated_at = ? WHERE user_id = ?', [new Date(Date.now() - 60_000), user.id]);

      const thief = api.client();
      thief.cookies.set('mirro_refresh', stolen);
      const res = await thief.post('/api/auth/refresh');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('session_reused');

      const victim = api.client();
      victim.cookies.set('mirro_refresh', legit);
      expect((await victim.post('/api/auth/refresh')).status).toBe(401); // the legitimate holder is logged out too
      const [[row]] = await api.pool.query('SELECT revoked_at FROM auth_sessions WHERE user_id = ?', [user.id]);
      expect(row.revoked_at).not.toBeNull();
    });

    it('rejects refresh without a cookie, with an unknown cookie, or an expired session', async () => {
      expect((await api.client().post('/api/auth/refresh')).status).toBe(401);
      const bogus = api.client();
      bogus.cookies.set('mirro_refresh', crypto.randomBytes(32).toString('base64url'));
      expect((await bogus.post('/api/auth/refresh')).status).toBe(401);

      const c = api.client();
      const user = await c.register('expiredsession');
      await api.pool.query('UPDATE auth_sessions SET expires_at = ? WHERE user_id = ?', [new Date(Date.now() - 1000), user.id]);
      const res = await c.post('/api/auth/refresh');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('invalid_session');
    });

    it('enforces the CSRF guard on cookie-authenticated endpoints', async () => {
      const c = api.client();
      await c.register('csrf');
      const noHeader = await c.post('/api/auth/refresh', undefined, { csrf: false });
      expect(noHeader.status).toBe(403);
      expect(noHeader.body.error.code).toBe('csrf_failed');
      const badOrigin = await c.post('/api/auth/refresh', undefined, { origin: 'http://evil.example' });
      expect(badOrigin.status).toBe(403);
      const logoutNoHeader = await c.post('/api/auth/logout', undefined, { csrf: false });
      expect(logoutNoHeader.status).toBe(403);
      const ok = await c.post('/api/auth/refresh', undefined, { origin: 'http://localhost:5173' });
      expect(ok.status).toBe(200);
    });

    it('logout revokes the session, clears the cookie and kills the access token immediately', async () => {
      const c = api.client();
      await c.register('logout');
      const token = c.token;
      const refreshCookie = c.cookies.get('mirro_refresh');
      const res = await c.post('/api/auth/logout');
      expect(res.status).toBe(204);
      expect(res.setCookie.join(' ')).toMatch(/mirro_refresh=;/);
      expect(c.cookies.has('mirro_refresh')).toBe(false);

      const stale = api.client();
      stale.cookies.set('mirro_refresh', refreshCookie);
      expect((await stale.post('/api/auth/refresh')).status).toBe(401);
      const me = await c.get('/api/auth/me', { token });
      expect(me.status).toBe(401);
      expect(me.body.error.code).toBe('session_revoked');
      expect((await c.post('/api/auth/logout')).status).toBe(204); // idempotent
    });
  });

  describe('operational safeguards', () => {
    it('returns the standard JSON error envelope for unknown routes and invalid JSON', async () => {
      const c = api.client();
      const nf = await c.get('/api/nope');
      expect(nf.status).toBe(404);
      expect(nf.body.error.code).toBe('not_found');
      const bad = await fetch(`${api.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
      expect(bad.status).toBe(400);
    });

    it('limits repeated failed logins per IP and email, but does not count successful ones', async () => {
      const limited = await startApi({ rateLimit: true, limits: { login: { limit: 3, windowMs: 60_000 } } });
      try {
        const c = limited.client();
        const user = await c.register('limited');
        for (let i = 0; i < 5; i++) expect((await c.post('/api/auth/login', { email: user.email, password: PASSWORD })).status).toBe(200);
        for (let i = 0; i < 3; i++) expect((await c.post('/api/auth/login', { email: user.email, password: 'nope-nope-nope' })).status).toBe(401);
        const blocked = await c.post('/api/auth/login', { email: user.email, password: 'nope-nope-nope' });
        expect(blocked.status).toBe(429);
        expect(blocked.body.error.code).toBe('rate_limited');
        const otherEmail = await c.post('/api/auth/login', { email: uniqueEmail('someoneelse'), password: 'nope-nope-nope' });
        expect(otherEmail.status).toBe(401); // a different email has its own budget
      } finally {
        await cleanupTestData(limited.pool);
        await limited.close();
      }
    });

    it('accepts evaluation tokens only while EVAL_ENABLED=true', async () => {
      const id = crypto.randomUUID();
      const evalEmail = uniqueEmail('evalperson');
      await api.pool.query("INSERT INTO users (id, email, display_name, kind) VALUES (?, ?, 'Eval Person', 'eval')", [id, evalEmail]);
      const token = signAccessToken({ secret: TEST_SECRET, userId: id, kind: 'eval', ttlSeconds: 600 });
      expect((await api.client().get('/api/auth/me', { token })).status).toBe(401);

      const on = await startApi({ env: { EVAL_ENABLED: 'true' } });
      try {
        const res = await on.client().get('/api/auth/me', { token });
        expect(res.status).toBe(200);
        expect(res.body.user.kind).toBe('eval');
        // Evaluation users are not reachable through the normal sign-in form (no password).
        const login = await on.client().post('/api/auth/login', { email: evalEmail, password: PASSWORD });
        expect(login.status).toBe(401);
      } finally {
        await on.close();
      }
    });

    it('serves GET /api/config without authentication', async () => {
      const res = await api.client().get('/api/config');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ evalEnabled: false });
    });
  });
});
