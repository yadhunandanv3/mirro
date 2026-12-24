import { ROLES, isRole } from '../roles/index.js';

/**
 * Effective role resolution (architecture section 6.3). Node-only (needs a database).
 *   1. A workspace owner is always owner of every board in the workspace.
 *   2. Otherwise an explicit board_members row overrides the workspace role (it can raise or lower it).
 *   3. Otherwise the workspace_members role applies.
 *   4. Anything else, including an unrecognised role string, means no access (fail closed).
 */
export function resolveRole({ isWorkspaceOwner = false, boardRole = null, workspaceRole = null } = {}) {
  if (isWorkspaceOwner) return ROLES.OWNER;
  if (boardRole !== null && boardRole !== undefined) return isRole(boardRole) ? boardRole : null;
  if (workspaceRole !== null && workspaceRole !== undefined) return isRole(workspaceRole) ? workspaceRole : null;
  return null;
}

/**
 * Load a board together with the caller's relationship to it.
 * @returns {Promise<{exists: boolean, deleted: boolean, board: object|null, role: string|null}>}
 */
export async function getBoardAccess(db, userId, boardId) {
  const [rows] = await db.execute(
    `SELECT b.id, b.workspace_id, b.title, b.created_by, b.is_eval, b.deleted_at, b.created_at, b.updated_at,
            w.name AS workspace_name, w.owner_id AS workspace_owner_id,
            bm.role AS board_role, wm.role AS workspace_role
       FROM boards b
       JOIN workspaces w ON w.id = b.workspace_id
       LEFT JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = ?
       LEFT JOIN workspace_members wm ON wm.workspace_id = b.workspace_id AND wm.user_id = ?
      WHERE b.id = ?`,
    [userId, userId, boardId],
  );
  const row = rows[0];
  if (!row) return { exists: false, deleted: false, board: null, role: null };
  if (row.deleted_at) return { exists: true, deleted: true, board: null, role: null };
  const role = resolveRole({
    isWorkspaceOwner: row.workspace_owner_id === userId,
    boardRole: row.board_role,
    workspaceRole: row.workspace_role,
  });
  return { exists: true, deleted: false, board: row, role };
}

/** The caller's effective role on a board, or null (no access, deleted or missing board). */
export async function getEffectiveRole(db, userId, boardId) {
  return (await getBoardAccess(db, userId, boardId)).role;
}

/** A user row (without secrets) or null. */
export async function getUserById(db, userId) {
  const [rows] = await db.execute('SELECT id, email, display_name, kind, color FROM users WHERE id = ?', [userId]);
  return rows[0] ?? null;
}

/**
 * The browser session behind an access token and its user, or null. `active` is false when the session was revoked or expired.
 * Used by every service that must honour logout immediately (REST middleware, WebSocket authentication).
 */
export async function getSessionWithUser(db, sessionId) {
  const [rows] = await db.execute(
    `SELECT s.id AS sid, s.expires_at, s.revoked_at, u.id, u.email, u.display_name, u.kind, u.color
       FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
    [sessionId],
  );
  const row = rows[0];
  if (!row) return null;
  return { ...row, active: !row.revoked_at && new Date(row.expires_at).getTime() > Date.now() };
}

/**
 * Load a workspace together with the caller's role in it.
 * @returns {Promise<{exists: boolean, workspace: object|null, role: string|null}>}
 */
export async function getWorkspaceAccess(db, userId, workspaceId) {
  const [rows] = await db.execute(
    `SELECT w.id, w.name, w.owner_id, w.created_at, wm.role AS member_role
       FROM workspaces w
       LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ?
      WHERE w.id = ?`,
    [userId, workspaceId],
  );
  const row = rows[0];
  if (!row) return { exists: false, workspace: null, role: null };
  const role = resolveRole({ isWorkspaceOwner: row.owner_id === userId, workspaceRole: row.member_role });
  return { exists: true, workspace: row, role };
}
