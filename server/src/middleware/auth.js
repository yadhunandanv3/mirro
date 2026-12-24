import { TokenError, verifyAccessToken } from '@mirro/shared/auth';
import { AppError, forbidden, notFound, unauthenticated } from '@mirro/shared/errors';
import { getBoardAccess, getWorkspaceAccess } from '@mirro/shared/access';
import { can } from '@mirro/shared/roles';
import { uuidParam } from '../lib/http.js';
import * as sessions from '../repositories/sessions.js';
import * as usersRepo from '../repositories/users.js';

/**
 * requireAuth: validates `Authorization: Bearer <access token>`.
 *  - signature and expiry are checked (HS256 only)
 *  - browser tokens must belong to a session that is still active, so logout takes effect immediately
 *  - evaluation tokens are accepted only while EVAL_ENABLED=true
 * On success sets req.user = { id, name, email, color, kind }.
 */
export function createRequireAuth({ db, config }) {
  return async function requireAuth(req, _res, next) {
    try {
      const header = req.get('authorization') ?? '';
      const [scheme, token] = header.split(' ');
      if (scheme?.toLowerCase() !== 'bearer' || !token) throw unauthenticated('Authentication required');

      let payload;
      try {
        payload = verifyAccessToken(config.jwtSecret, token);
      } catch (err) {
        if (err instanceof TokenError) throw new AppError(401, err.code === 'token_expired' ? 'token_expired' : 'unauthenticated', err.message);
        throw err;
      }

      if (payload.kind === 'eval') {
        if (!config.evalEnabled) throw unauthenticated('Authentication required');
        const user = await usersRepo.findById(db, payload.userId);
        if (!user || user.kind !== 'eval') throw unauthenticated('Authentication required');
        req.user = usersRepo.toPublicUser(user);
        return next();
      }

      if (payload.kind !== 'user' || !payload.sid) throw unauthenticated('Authentication required');
      const row = await sessions.findActiveWithUser(db, payload.sid);
      if (!row || row.id !== payload.userId || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
        throw new AppError(401, 'session_revoked', 'Your session has ended. Please sign in again.');
      }
      req.user = usersRepo.toPublicUser(row);
      req.sessionId = row.sid;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * requireWorkspaceAccess(action): loads :workspaceId, resolves the caller's role and checks `can(role, action)`.
 * 404 = no such workspace, 403 = not a member or role too low. Unknown actions are denied (fail closed).
 */
export function createRequireWorkspaceAccess({ db }) {
  return (action) => async (req, _res, next) => {
    try {
      const workspaceId = uuidParam(req, 'workspaceId');
      const access = await getWorkspaceAccess(db, req.user.id, workspaceId);
      if (!access.exists) throw notFound('Workspace not found');
      if (!access.role || !can(access.role, action)) throw forbidden();
      req.workspace = access.workspace;
      req.role = access.role;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * requireBoardRole(action): loads :boardId, resolves the caller's effective role (workspace owner, board override,
 * workspace role) and checks `can(role, action)`. Deleted boards are 404. The role always comes from the database,
 * never from the request.
 */
export function createRequireBoardRole({ db }) {
  return (action) => async (req, _res, next) => {
    try {
      const boardId = uuidParam(req, 'boardId');
      const access = await getBoardAccess(db, req.user.id, boardId);
      if (!access.exists || access.deleted) throw notFound('Board not found');
      if (!access.role || !can(access.role, action)) throw forbidden();
      req.board = access.board;
      req.role = access.role;
      next();
    } catch (err) {
      next(err);
    }
  };
}
