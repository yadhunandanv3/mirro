import { VERSION_NAME_MAX } from '@mirro/shared';
import { notFound } from '@mirro/shared/errors';

/**
 * Version history on the Express side: listing (straight SQL, never reading the state blobs) and forwarding of save and restore to
 * the realtime service, which owns the document. Every query is scoped by board id, so a version id of another board is simply
 * "not found".
 */
export function createVersionService({ db, gateway }) {
  const shape = (r, currentSeq) => ({
    id: r.id,
    name: r.label,
    kind: r.kind,
    createdAt: new Date(r.created_at).toISOString(),
    createdBy: r.created_by ? { id: r.created_by, name: r.created_by_name ?? null } : null,
    objectCount: r.object_count == null ? null : Number(r.object_count),
    byteSize: r.byte_size == null ? null : Number(r.byte_size),
    baseSeq: Number(r.base_seq),
    // For a pre_restore version: how many committed updates were made after the restore it undoes (0 means nothing would be lost
    // by restoring it; the panel warns when this is above 0). The restore itself is the update right after base_seq.
    changesSince: r.kind === 'pre_restore' ? Math.max(0, currentSeq - (Number(r.base_seq) + 1)) : null,
  });
  return {
    async list(boardId) {
      const [[seqRow]] = await db.execute('SELECT GREATEST(COALESCE((SELECT MAX(seq) FROM board_updates WHERE board_id = ?), 0), COALESCE((SELECT MAX(up_to_seq) FROM board_snapshots WHERE board_id = ?), 0)) AS seq', [boardId, boardId]);
      const currentSeq = Number(seqRow.seq);
      const [rows] = await db.execute(
        `SELECT v.id, v.label, v.kind, v.base_seq, v.object_count, v.byte_size, v.created_by, v.created_at, u.display_name AS created_by_name
           FROM board_versions v LEFT JOIN users u ON u.id = v.created_by
          WHERE v.board_id = ? ORDER BY v.created_at DESC, v.id DESC LIMIT 100`,
        [boardId],
      );
      const [[b]] = await db.execute('SELECT restore_generation FROM boards WHERE id = ?', [boardId]);
      return { versions: rows.map((r) => shape(r, currentSeq)), currentSeq, restoreGeneration: Number(b?.restore_generation ?? 0) };
    },
    async create({ boardId, userId, name }) {
      const made = await gateway.createVersion({ boardId, actorUserId: userId, name });
      const [rows] = await db.execute('SELECT v.id, v.label, v.kind, v.base_seq, v.object_count, v.byte_size, v.created_by, v.created_at, u.display_name AS created_by_name FROM board_versions v LEFT JOIN users u ON u.id = v.created_by WHERE v.id = ? AND v.board_id = ?', [made.id, boardId]);
      if (!rows[0]) throw notFound('Version not found');
      return shape(rows[0], rows[0].base_seq);
    },
    restore({ boardId, userId, versionId }) {
      return gateway.restoreVersion({ boardId, versionId, actorUserId: userId });
    },
  };
}

export { VERSION_NAME_MAX };
