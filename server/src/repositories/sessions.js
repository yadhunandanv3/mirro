export async function insert(db, { id, userId, tokenHash, userAgent, expiresAt }) {
  await db.execute(
    'INSERT INTO auth_sessions (id, user_id, token_hash, user_agent, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, userId, tokenHash, userAgent ? userAgent.slice(0, 255) : null, expiresAt, new Date()],
  );
}

/** Find a session by its current or its previous refresh token hash. */
export async function findByTokenHash(db, hash) {
  const [rows] = await db.execute(
    `SELECT id, user_id, token_hash, prev_token_hash, rotated_at, expires_at, revoked_at
       FROM auth_sessions WHERE token_hash = ? OR prev_token_hash = ? LIMIT 1`,
    [hash, hash],
  );
  return rows[0] ?? null;
}

/** Session joined with its user, used to validate access tokens on every request. */
export async function findActiveWithUser(db, sid) {
  const [rows] = await db.execute(
    `SELECT s.id AS sid, s.expires_at, s.revoked_at, u.id, u.email, u.display_name, u.kind, u.color
       FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
    [sid],
  );
  return rows[0] ?? null;
}

/** Compare-and-swap rotation: succeeds only if the session still holds `oldHash`. */
export async function rotate(db, { id, oldHash, newHash, expiresAt }) {
  const now = new Date();
  const [result] = await db.execute(
    `UPDATE auth_sessions
        SET prev_token_hash = token_hash, token_hash = ?, rotated_at = ?, last_used_at = ?, expires_at = ?
      WHERE id = ? AND token_hash = ? AND revoked_at IS NULL`,
    [newHash, now, now, expiresAt, id, oldHash],
  );
  return result.affectedRows === 1;
}

export async function revoke(db, id) {
  await db.execute('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [new Date(), id]);
}
