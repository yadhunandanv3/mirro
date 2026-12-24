import { Router } from 'express';
import { loginSchema, registerSchema } from '@mirro/shared/schemas';
import { parseCookies, parse } from '../lib/http.js';

export const REFRESH_COOKIE = 'mirro_refresh';

export function createAuthRouter({ authService, config, requireAuth, limiters, csrf }) {
  const router = Router();
  const { cookieSecure, cookieSameSite, refreshTtlSeconds } = config.auth;
  // The refresh cookie is only ever sent to /api/auth/*, is invisible to JavaScript and is never put in a URL.
  const cookieBase = { httpOnly: true, secure: cookieSecure, sameSite: cookieSameSite, path: '/api/auth' };
  const setRefreshCookie = (res, token) => res.cookie(REFRESH_COOKIE, token, { ...cookieBase, maxAge: refreshTtlSeconds * 1000 });
  const clearRefreshCookie = (res) => res.clearCookie(REFRESH_COOKIE, cookieBase);
  const session = (result) => ({ user: result.user, accessToken: result.accessToken, expiresIn: result.expiresIn });
  const agent = (req) => ({ userAgent: req.get('user-agent') });

  router.post('/register', limiters.register, async (req, res) => {
    const result = await authService.register(parse(registerSchema, req.body), agent(req));
    setRefreshCookie(res, result.refreshToken);
    res.status(201).json({ ...session(result), workspaceId: result.workspaceId });
  });

  router.post('/login', limiters.login, async (req, res) => {
    const result = await authService.login(parse(loginSchema, req.body), agent(req));
    setRefreshCookie(res, result.refreshToken);
    res.json(session(result));
  });

  router.post('/refresh', limiters.refresh, csrf, async (req, res) => {
    const token = parseCookies(req.headers.cookie)[REFRESH_COOKIE];
    try {
      const result = await authService.refresh(token);
      if (result.refreshToken) setRefreshCookie(res, result.refreshToken);
      res.json(session(result));
    } catch (err) {
      if (err.status === 401) clearRefreshCookie(res); // drop a dead cookie so the browser stops sending it
      throw err;
    }
  });

  router.post('/logout', csrf, async (req, res) => {
    await authService.logout(parseCookies(req.headers.cookie)[REFRESH_COOKIE]);
    clearRefreshCookie(res);
    res.status(204).end();
  });

  router.get('/me', requireAuth, (req, res) => res.json({ user: req.user }));

  return router;
}
