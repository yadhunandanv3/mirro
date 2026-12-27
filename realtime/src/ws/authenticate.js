import { getBoardAccess, getSessionWithUser, getUserById } from '@mirro/shared/access';
import { TokenError, verifyAccessToken } from '@mirro/shared/auth';
import { can } from '@mirro/shared/roles';
import { WS_CLOSE } from '@mirro/shared/protocol';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Authentication or authorization failed. `closeCode` is the WebSocket close code to use. */
export class AuthFailure extends Error {
  constructor(closeCode, code, message) {
    super(message);
    this.name = 'AuthFailure';
    this.closeCode = closeCode;
    this.code = code;
  }
}

const unauthenticated = (code = 'unauthenticated', message = 'Authentication required') => new AuthFailure(WS_CLOSE.UNAUTHENTICATED, code, message);

/**
 * Check a first-message `auth` request. Nothing about the board is revealed before this succeeds.
 *   1. the access token must be a valid, unexpired HS256 JWT
 *   2. a browser token must belong to a session that is still active (logout/expiry end it at once);
 *      an evaluation token is accepted only while EVAL_ENABLED=true
 *   3. the user must have a role on the board (database lookup, never taken from the client)
 * @returns {{user: {id, name, color}, sid: string|null, expiresAtMs: number|null, role: string}}
 */
export async function authenticate({ db, config }, { token, boardId }) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096 || typeof boardId !== 'string') throw unauthenticated();
  let payload;
  try {
    payload = verifyAccessToken(config.jwtSecret, token);
  } catch (err) {
    if (err instanceof TokenError) throw unauthenticated(err.code === 'token_expired' ? 'token_expired' : 'unauthenticated', err.message);
    throw err;
  }

  // The board lookup only needs the user id that the (signature-checked) token names; it runs at the same time as the user or session check
  // instead of after it. Its result is used only when that check succeeds and names the same user, so the order of the outcomes is unchanged.
  const earlyAccess = UUID.test(boardId) && typeof payload.userId === 'string' ? getBoardAccess(db, payload.userId, boardId) : null;
  earlyAccess?.catch(() => {}); // a failure is reported when (and only when) the result is awaited below

  let user;
  let sid = null;
  let expiresAtMs = null;
  if (payload.kind === 'eval') {
    if (!config.evalEnabled) throw unauthenticated();
    user = await getUserById(db, payload.userId);
    if (!user || user.kind !== 'eval') throw unauthenticated();
    expiresAtMs = payload.exp * 1000;
  } else if (payload.kind === 'user' && payload.sid) {
    const session = await getSessionWithUser(db, payload.sid);
    if (!session || !session.active || session.id !== payload.userId) throw unauthenticated('session_revoked', 'Your session has ended');
    user = session;
    sid = session.sid;
  } else {
    throw unauthenticated();
  }

  if (!UUID.test(boardId)) throw new AuthFailure(WS_CLOSE.BOARD_NOT_FOUND, 'board_not_found', 'Board not found');
  const access = earlyAccess && user.id === payload.userId ? await earlyAccess : await getBoardAccess(db, user.id, boardId);
  if (!access.exists || access.deleted) throw new AuthFailure(WS_CLOSE.BOARD_NOT_FOUND, 'board_not_found', 'Board not found');
  if (!access.role || !can(access.role, 'board.read')) throw new AuthFailure(WS_CLOSE.FORBIDDEN, 'forbidden', 'You do not have access to this board');
  return { user: { id: user.id, name: user.display_name, color: user.color }, sid, expiresAtMs, tokenExpMs: payload.exp * 1000, role: access.role };
}

/**
 * Accept a refreshed access token on an already authenticated connection (`{t:'reauth', token}`), so the browser can keep one
 * socket open across access-token refreshes. The new token must be valid and belong to the SAME user and the SAME session
 * (a different login must reconnect). Evaluation connections get their expiry extended; browser connections are tied to the
 * session. The role is re-resolved from MySQL as part of the check.
 * @returns {Promise<{role: string, tokenExpMs: number, expiresAtMs: number|null}>}
 */
export async function reauthenticate({ db, config }, conn, token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096) throw unauthenticated();
  let payload;
  try {
    payload = verifyAccessToken(config.jwtSecret, token);
  } catch (err) {
    if (err instanceof TokenError) throw unauthenticated(err.code === 'token_expired' ? 'token_expired' : 'unauthenticated', err.message);
    throw err;
  }
  if (payload.userId !== conn.user.id) throw unauthenticated('identity_mismatch', 'The token belongs to a different user');
  let expiresAtMs = null;
  if (payload.kind === 'eval') {
    if (!config.evalEnabled || conn.sid) throw unauthenticated();
    expiresAtMs = payload.exp * 1000;
  } else if (payload.kind !== 'user' || !payload.sid || payload.sid !== conn.sid) {
    throw unauthenticated('session_mismatch', 'The token belongs to a different session');
  }
  const probe = { ...conn, expiresAtMs };
  const result = await reauthorize({ db }, probe);
  if (!result.ok) throw new AuthFailure(result.closeCode, result.code, result.message);
  return { role: result.role, tokenExpMs: payload.exp * 1000, expiresAtMs };
}

/**
 * Re-check a live connection: has its session ended, has an evaluation token expired, what is its role now?
 * @returns {Promise<{ok: true, role: string} | {ok: false, closeCode: number, code: string, message: string}>}
 */
export async function reauthorize({ db }, conn) {
  if (conn.expiresAtMs && Date.now() >= conn.expiresAtMs) return { ok: false, closeCode: WS_CLOSE.UNAUTHENTICATED, code: 'token_expired', message: 'Access token expired' };
  if (conn.sid) {
    const session = await getSessionWithUser(db, conn.sid);
    if (!session || !session.active) return { ok: false, closeCode: WS_CLOSE.UNAUTHENTICATED, code: 'session_revoked', message: 'Your session has ended' };
  }
  const access = await getBoardAccess(db, conn.user.id, conn.boardId);
  if (!access.exists || access.deleted) return { ok: false, closeCode: WS_CLOSE.BOARD_NOT_FOUND, code: 'board_not_found', message: 'Board not found' };
  if (!access.role || !can(access.role, 'board.read')) return { ok: false, closeCode: WS_CLOSE.FORBIDDEN, code: 'forbidden', message: 'Your access to this board was removed' };
  return { ok: true, role: access.role };
}
