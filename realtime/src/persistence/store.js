/**
 * SQL for the Yjs update log and snapshots. The realtime service is the ONLY writer of these tables.
 * All queries are parameterized. LIMIT values are inlined integers (prepared statements reject numeric LIMIT parameters).
 */
const int = (n) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('expected a non-negative integer');
  return n;
};

/** Snapshots, newest first, including their state bytes. */
export async function listSnapshots(db, boardId, limit = 5) {
  const [rows] = await db.execute(
    `SELECT id, up_to_seq, state FROM board_snapshots WHERE board_id = ? ORDER BY up_to_seq DESC LIMIT ${int(limit)}`,
    [boardId],
  );
  return rows.map((r) => ({ id: r.id, up_to_seq: Number(r.up_to_seq), state: r.state }));
}

/** The snapshot at position `offset` (0 = newest) with its state bytes, or null. One row at a time: loading a room needs only the newest. */
export async function snapshotAt(db, boardId, offset) {
  const [rows] = await db.execute(`SELECT id, up_to_seq, state FROM board_snapshots WHERE board_id = ? ORDER BY up_to_seq DESC LIMIT 1 OFFSET ${int(offset)}`, [boardId]);
  return rows[0] ? { id: rows[0].id, up_to_seq: Number(rows[0].up_to_seq), state: rows[0].state } : null;
}

/** Snapshot ids and watermarks only (no state bytes), newest first. */
export async function listSnapshotMeta(db, boardId) {
  const [rows] = await db.execute('SELECT id, up_to_seq FROM board_snapshots WHERE board_id = ? ORDER BY up_to_seq DESC', [boardId]);
  return rows.map((r) => ({ id: r.id, up_to_seq: Number(r.up_to_seq) }));
}

/** Update rows with afterSeq < seq <= upToSeq, in seq order. */
export async function listUpdates(db, boardId, afterSeq, upToSeq, limit = 500) {
  const [rows] = await db.execute(
    `SELECT seq, update_data FROM board_updates WHERE board_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ${int(limit)}`,
    [boardId, afterSeq, Number.isFinite(upToSeq) ? upToSeq : Number.MAX_SAFE_INTEGER],
  );
  return rows.map((r) => ({ seq: Number(r.seq), data: r.update_data }));
}

/** Highest seq in the log, 0 when empty. */
export async function maxUpdateSeq(db, boardId) {
  const [rows] = await db.execute('SELECT COALESCE(MAX(seq), 0) AS n FROM board_updates WHERE board_id = ?', [boardId]);
  return Number(rows[0].n);
}

export async function getUpdate(db, boardId, seq) {
  const [rows] = await db.execute('SELECT seq, update_data FROM board_updates WHERE board_id = ? AND seq = ?', [boardId, seq]);
  return rows[0] ? { seq: Number(rows[0].seq), data: rows[0].update_data } : null;
}

export async function insertUpdate(conn, { boardId, seq, data, kind = 'client', actorUserId = null, refId = null }) {
  await conn.execute('INSERT INTO board_updates (board_id, seq, update_data, kind, actor_user_id, ref_id) VALUES (?, ?, ?, ?, ?, ?)', [
    boardId,
    seq,
    Buffer.from(data.buffer, data.byteOffset, data.byteLength),
    kind,
    actorUserId,
    refId,
  ]);
}

/** Keeps the dashboard's "Edited ... ago" honest. Same transaction as the update row. */
export async function touchBoard(conn, boardId) {
  await conn.execute('UPDATE boards SET updated_at = ? WHERE id = ?', [new Date(), boardId]);
}

export async function insertSnapshot(conn, { boardId, upToSeq, state }) {
  await conn.execute('INSERT INTO board_snapshots (board_id, up_to_seq, state, byte_size) VALUES (?, ?, ?, ?)', [
    boardId,
    upToSeq,
    Buffer.from(state.buffer, state.byteOffset, state.byteLength),
    state.byteLength,
  ]);
}

/** Delete update rows covered by a snapshot (seq <= upToSeq). */
export async function trimLog(conn, boardId, upToSeq) {
  const [result] = await conn.execute('DELETE FROM board_updates WHERE board_id = ? AND seq <= ?', [boardId, upToSeq]);
  return result.affectedRows;
}

/** Keep only the newest `keep` snapshots. */
export async function pruneSnapshots(conn, boardId, keep = 2) {
  const [result] = await conn.execute(
    `DELETE FROM board_snapshots WHERE board_id = ?
       AND id NOT IN (SELECT id FROM (SELECT id FROM board_snapshots WHERE board_id = ? ORDER BY up_to_seq DESC LIMIT ${int(keep)}) keepers)`,
    [boardId, boardId],
  );
  return result.affectedRows;
}

// ---- versions (Phase 7) --------------------------------------------------------------------------------------------------
/** Insert a version row. `state` is a full Yjs state (what encodeStateAsUpdate returns for the document at base_seq). */
export async function insertVersion(conn, { id, boardId, label, kind, baseSeq, objectCount, state, createdBy = null }) {
  await conn.execute('INSERT INTO board_versions (id, board_id, label, kind, base_seq, object_count, byte_size, state, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    id,
    boardId,
    label,
    kind,
    baseSeq,
    objectCount,
    state.byteLength,
    Buffer.from(state.buffer, state.byteOffset, state.byteLength),
    createdBy,
  ]);
}

/** Keep the newest `keep` versions of one kind for one board (same transaction as the insert). Versions are independent of log trimming and snapshot pruning. */
export async function pruneVersions(conn, boardId, kind, keep) {
  const [result] = await conn.execute(
    `DELETE FROM board_versions WHERE board_id = ? AND kind = ?
       AND id NOT IN (SELECT id FROM (SELECT id FROM board_versions WHERE board_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT ${int(keep)}) keepers)`,
    [boardId, kind, boardId, kind],
  );
  return result.affectedRows;
}

/** Is there a version of this kind newer than `intervalMs`? (database clock, so tests and servers agree) */
export async function hasRecentVersion(conn, boardId, kind, intervalMs) {
  const [rows] = await conn.execute('SELECT 1 FROM board_versions WHERE board_id = ? AND kind = ? AND created_at > (UTC_TIMESTAMP(3) - INTERVAL ? MICROSECOND) LIMIT 1', [boardId, kind, Math.max(0, Math.round(intervalMs)) * 1000]);
  return rows.length > 0;
}

export async function getVersion(db, boardId, versionId) {
  const [rows] = await db.execute('SELECT id, board_id, label, kind, base_seq, object_count, byte_size, state, created_by, created_at FROM board_versions WHERE id = ? AND board_id = ?', [versionId, boardId]);
  return rows[0] ?? null;
}

export async function getSnapshotRow(db, boardId, upToSeq) {
  const [rows] = await db.execute('SELECT id, up_to_seq, state FROM board_snapshots WHERE board_id = ? AND up_to_seq = ?', [boardId, upToSeq]);
  return rows[0] ? { id: rows[0].id, up_to_seq: Number(rows[0].up_to_seq), state: rows[0].state } : null;
}
