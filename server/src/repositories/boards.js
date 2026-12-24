import { escapeLike, safeLimit } from '../lib/http.js';

export const toBoard = (r) => ({
  id: r.id,
  title: r.title,
  workspaceId: r.workspace_id,
  workspaceName: r.workspace_name,
  role: r.role,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastOpenedAt: r.last_opened_at ?? undefined,
});

/**
 * Boards the user may open. Evaluation sandbox boards (is_eval = 1) and deleted boards are never listed.
 * The role expression mirrors shared/access resolveRole: workspace owner, then board override, then workspace role.
 * scope: 'all' | 'recent' (opened before, newest first) | 'shared' (access only through a board grant, not the workspace)
 */
export async function listAccessible(db, { userId, scope = 'all', q, workspaceId, limit }) {
  const params = [userId, userId, userId];
  let join = '';
  let where = `b.deleted_at IS NULL AND b.is_eval = 0 AND (w.owner_id = ? OR bm.role IS NOT NULL OR wm.role IS NOT NULL)`;
  params.push(userId);
  let order = 'b.updated_at DESC, b.id';
  let extraSelect = '';

  if (scope === 'shared') {
    where += ' AND w.owner_id <> ? AND wm.role IS NULL AND bm.role IS NOT NULL';
    params.push(userId);
  }
  if (scope === 'recent') {
    join = 'JOIN board_visits bv ON bv.board_id = b.id AND bv.user_id = ?';
    extraSelect = ', bv.last_opened_at';
    order = 'bv.last_opened_at DESC, b.id';
  }
  if (workspaceId) {
    where += ' AND b.workspace_id = ?';
    params.push(workspaceId);
  }
  if (q) {
    where += " AND b.title LIKE ? ESCAPE '\\\\'";
    params.push(`%${escapeLike(q)}%`);
  }
  // Parameter order follows placeholder order in the final SQL text: select CASE, bm, wm, [bv], where...
  const ordered = scope === 'recent' ? [params[0], params[1], params[2], userId, ...params.slice(3)] : params;

  const [rows] = await db.execute(
    `SELECT b.id, b.title, b.workspace_id, b.created_by, b.created_at, b.updated_at, w.name AS workspace_name,
            CASE WHEN w.owner_id = ? THEN 'owner' ELSE COALESCE(bm.role, wm.role) END AS role${extraSelect}
       FROM boards b
       JOIN workspaces w ON w.id = b.workspace_id
       LEFT JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = ?
       LEFT JOIN workspace_members wm ON wm.workspace_id = b.workspace_id AND wm.user_id = ?
       ${join}
      WHERE ${where}
      ORDER BY ${order}
      LIMIT ${safeLimit(limit)}`,
    ordered,
  );
  return rows.map(toBoard);
}

export async function insert(conn, { id, workspaceId, title, createdBy }) {
  await conn.execute('INSERT INTO boards (id, workspace_id, title, created_by, is_eval) VALUES (?, ?, ?, ?, 0)', [id, workspaceId, title, createdBy]);
}

export async function insertMember(conn, { boardId, userId, role }) {
  await conn.execute(
    'INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE role = ?',
    [boardId, userId, role, role],
  );
}

export async function rename(db, id, title) {
  await db.execute('UPDATE boards SET title = ? WHERE id = ?', [title, id]);
}

/** Boards are soft-deleted so their update history is not destroyed by a mis-click. */
export async function softDelete(db, id) {
  await db.execute('UPDATE boards SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date(), id]);
}

export async function recordVisit(db, userId, boardId) {
  const now = new Date();
  await db.execute(
    'INSERT INTO board_visits (user_id, board_id, last_opened_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE last_opened_at = ?',
    [userId, boardId, now, now],
  );
}

/** Everyone with any access to the board: workspace members and board-level grants. */
export async function listPeople(db, { boardId, workspaceId }) {
  const [rows] = await db.execute(
    `SELECT u.id, u.display_name, u.email, u.color, wm.role AS workspace_role, bm.role AS board_role,
            (w.owner_id = u.id) AS is_workspace_owner
       FROM users u
       JOIN workspaces w ON w.id = ?
       LEFT JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = w.id
       LEFT JOIN board_members bm ON bm.user_id = u.id AND bm.board_id = ?
      WHERE wm.user_id IS NOT NULL OR bm.user_id IS NOT NULL`,
    [workspaceId, boardId],
  );
  return rows;
}

export async function findBoardMember(db, boardId, userId) {
  const [rows] = await db.execute('SELECT role FROM board_members WHERE board_id = ? AND user_id = ?', [boardId, userId]);
  return rows[0] ?? null;
}

export async function deleteBoardMember(db, boardId, userId) {
  await db.execute('DELETE FROM board_members WHERE board_id = ? AND user_id = ?', [boardId, userId]);
}
