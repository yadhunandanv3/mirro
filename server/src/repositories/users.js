const COLORS = ['#4F46E5', '#7C3AED', '#0891B2', '#059669', '#D97706', '#DC2626', '#DB2777', '#2563EB'];

/** Deterministic avatar colour from the user id. */
export const colorFor = (id) => COLORS[Number.parseInt(id.slice(0, 8), 16) % COLORS.length];

export const toPublicUser = (row) => ({ id: row.id, name: row.display_name, email: row.email, color: row.color, kind: row.kind });

export async function findByEmail(db, email) {
  const [rows] = await db.execute('SELECT id, email, display_name, password_hash, kind, color FROM users WHERE email = ?', [email]);
  return rows[0] ?? null;
}

export async function findById(db, id) {
  const [rows] = await db.execute('SELECT id, email, display_name, kind, color FROM users WHERE id = ?', [id]);
  return rows[0] ?? null;
}

export async function insert(db, { id, email, name, passwordHash, color }) {
  await db.execute('INSERT INTO users (id, email, display_name, password_hash, kind, color) VALUES (?, ?, ?, ?, ?, ?)', [
    id,
    email,
    name,
    passwordHash,
    'user',
    color,
  ]);
}
