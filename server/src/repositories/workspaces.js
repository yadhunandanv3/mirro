const COUNTS = `
  (SELECT COUNT(*) FROM boards b WHERE b.workspace_id = w.id AND b.deleted_at IS NULL AND b.is_eval = 0) AS board_count,
  (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.id) AS member_count`;

export const toWorkspace = (r, role) => ({
  id: r.id,
  name: r.name,
  role: role ?? r.role,
  ownerId: r.owner_id,
  boardCount: Number(r.board_count ?? 0),
  memberCount: Number(r.member_count ?? 0),
  createdAt: r.created_at,
});

/** Workspaces the user belongs to. Workspaces owned by evaluation users never appear in normal dashboards. */
export async function listForUser(db, userId) {
  const [rows] = await db.execute(
    `SELECT w.id, w.name, w.owner_id, w.created_at, wm.role, ${COUNTS}
       FROM workspace_members wm
       JOIN workspaces w ON w.id = wm.workspace_id
       JOIN users ou ON ou.id = w.owner_id
      WHERE wm.user_id = ? AND ou.kind <> 'eval'
      ORDER BY w.created_at, w.id`,
    [userId],
  );
  return rows.map((r) => toWorkspace(r));
}

export async function getWithCounts(db, workspaceId) {
  const [rows] = await db.execute(`SELECT w.id, w.name, w.owner_id, w.created_at, ${COUNTS} FROM workspaces w WHERE w.id = ?`, [workspaceId]);
  return rows[0] ?? null;
}

export async function insertWithOwner(conn, { id, name, ownerId }) {
  await conn.execute('INSERT INTO workspaces (id, name, owner_id) VALUES (?, ?, ?)', [id, name, ownerId]);
  await conn.execute("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')", [id, ownerId]);
}

export async function rename(db, id, name) {
  await db.execute('UPDATE workspaces SET name = ? WHERE id = ?', [name, id]);
}

export async function countOwnedBy(db, userId) {
  const [rows] = await db.execute('SELECT COUNT(*) AS n FROM workspaces WHERE owner_id = ?', [userId]);
  return Number(rows[0].n);
}

export async function listBoardIds(db, workspaceId) {
  const [rows] = await db.execute('SELECT id FROM boards WHERE workspace_id = ?', [workspaceId]);
  return rows.map((r) => r.id);
}

export async function remove(db, id) {
  await db.execute('DELETE FROM workspaces WHERE id = ?', [id]);
}

export async function listMembers(db, workspaceId) {
  const [rows] = await db.execute(
    `SELECT u.id, u.display_name, u.email, u.color, wm.role, wm.created_at
       FROM workspace_members wm JOIN users u ON u.id = wm.user_id
      WHERE wm.workspace_id = ?
      ORDER BY (wm.role = 'owner') DESC, u.display_name, u.id`,
    [workspaceId],
  );
  return rows.map((r) => ({
    userId: r.id,
    name: r.display_name,
    email: r.email,
    color: r.color,
    role: r.role,
    isOwner: r.role === 'owner',
    joinedAt: r.created_at,
  }));
}

export async function findMember(db, workspaceId, userId) {
  const [rows] = await db.execute('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [workspaceId, userId]);
  return rows[0] ?? null;
}

export async function insertMember(db, { workspaceId, userId, role }) {
  await db.execute('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)', [workspaceId, userId, role]);
}

export async function updateMemberRole(db, { workspaceId, userId, role }) {
  await db.execute('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?', [role, workspaceId, userId]);
}

/** Remove a member and every board-level grant they hold inside this workspace, in one transaction (caller supplies conn). */
export async function removeMemberAndBoardGrants(conn, { workspaceId, userId }) {
  await conn.execute(
    'DELETE bm FROM board_members bm JOIN boards b ON b.id = bm.board_id WHERE b.workspace_id = ? AND bm.user_id = ?',
    [workspaceId, userId],
  );
  await conn.execute('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [workspaceId, userId]);
}
