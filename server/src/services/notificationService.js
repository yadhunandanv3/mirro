import { getBoardAccess } from '@mirro/shared/access';
import { plainBody } from '@mirro/shared/comments';

const iso = (d) => (d ? new Date(d).toISOString() : null);
const AI_TEXT = { cluster: 'cluster your notes', diagram: 'generate your diagram', summary: 'summarise the board' };
// Friendly, fixed wording for terminal failures: raw provider errors, credentials and board content never reach a notification.
const FAIL_TEXT = { quota_exhausted: 'the daily AI budget was used up', invalid_output: 'the AI answer could not be used', not_enough_notes: 'too few sticky notes were selected', expired: 'it waited too long', lease_expired: 'the AI worker stopped responding' };

/** Notifications of ONE recipient. Everything is scoped by user id; protected board details are only returned while the user still has access. */
export function createNotificationService({ db }) {
  async function accessMap(userId, boardIds) {
    const map = new Map();
    await Promise.all(
      [...new Set(boardIds)].slice(0, 50).map(async (id) => {
        const a = await getBoardAccess(db, userId, id);
        map.set(id, a.exists && !a.deleted && a.role ? { title: a.board.title, role: a.role } : null);
      }),
    );
    return map;
  }

  async function shape(rows, userId) {
    const access = await accessMap(userId, rows.map((r) => r.board_id));
    return rows.map((r) => {
      const a = access.get(r.board_id);
      const base = { id: r.id, type: r.type, read: Boolean(r.read_at), createdAt: iso(r.created_at), boardId: a ? r.board_id : null, inaccessible: !a };
      if (!a) return base; // no access any more (removed, board deleted): nothing protected is returned
      const actor = r.actor_id ? { id: r.actor_id, name: r.actor_name } : null;
      if (r.type === 'mention' || r.type === 'reply') {
        const gone = !r.comment_id || r.comment_deleted_at;
        return { ...base, boardTitle: a.title, actor, commentId: gone ? null : r.comment_id, threadId: gone ? null : (r.comment_parent_id ?? r.comment_id), objectId: gone ? null : r.comment_object_id ?? null, excerpt: gone ? null : plainBody(r.comment_body), commentDeleted: Boolean(gone) };
      }
      const job = r.job_id ? { id: r.job_id, type: r.job_type, status: r.job_status } : null;
      return {
        ...base,
        boardTitle: a.title,
        job,
        text: r.type === 'ai_done' ? `Mirro AI finished: it was asked to ${AI_TEXT[r.job_type] ?? 'help'}.` : `Mirro AI could not ${AI_TEXT[r.job_type] ?? 'finish'}${FAIL_TEXT[r.job_error] ? `: ${FAIL_TEXT[r.job_error]}` : '.'}`,
      };
    });
  }

  const SELECT = `SELECT n.id, n.type, n.board_id, n.comment_id, n.ai_job_id, n.actor_id, n.read_at, n.created_at, u.display_name AS actor_name,
                         c.body AS comment_body, c.deleted_at AS comment_deleted_at, c.parent_id AS comment_parent_id, c.object_id AS comment_object_id,
                         j.id AS job_id, j.type AS job_type, j.status AS job_status, j.error_code AS job_error
                    FROM notifications n
                    LEFT JOIN users u ON u.id = n.actor_id
                    LEFT JOIN comments c ON c.id = n.comment_id
                    LEFT JOIN ai_jobs j ON j.id = n.ai_job_id`;

  async function unreadCount(userId) {
    const [rows] = await db.execute('SELECT board_id, COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL GROUP BY board_id LIMIT 200', [userId]);
    const access = await accessMap(userId, rows.map((r) => r.board_id));
    return rows.reduce((sum, r) => sum + (access.get(r.board_id) ? Number(r.n) : 0), 0);
  }

  return {
    unreadCount,
    async list(userId, { limit = 30, before = null, unreadOnly = false } = {}) {
      const take = Math.min(50, Math.max(1, Number(limit) || 30));
      const args = [userId];
      let where = 'n.user_id = ?';
      if (unreadOnly) where += ' AND n.read_at IS NULL';
      if (before) {
        where += ' AND (n.created_at < ? OR (n.created_at = ? AND n.id < ?))';
        args.push(before.at, before.at, before.id);
      }
      const [rows] = await db.query(`${SELECT} WHERE ${where} ORDER BY n.created_at DESC, n.id DESC LIMIT ${take + 1}`, args);
      const page = rows.slice(0, take);
      const last = page.at(-1);
      return {
        notifications: await shape(page, userId),
        unreadCount: await unreadCount(userId),
        nextCursor: rows.length > take && last ? `${new Date(last.created_at).toISOString()}|${last.id}` : null,
      };
    },
    /** Mark read: only the caller's own rows can change, whatever ids are sent. */
    async markRead(userId, { ids, all }) {
      let updated = 0;
      if (all) [{ affectedRows: updated }] = await db.execute('UPDATE notifications SET read_at = UTC_TIMESTAMP(3) WHERE user_id = ? AND read_at IS NULL', [userId]);
      else if (ids?.length) [{ affectedRows: updated }] = await db.query('UPDATE notifications SET read_at = UTC_TIMESTAMP(3) WHERE user_id = ? AND read_at IS NULL AND id IN (?)', [userId, ids]);
      return { updated, unreadCount: await unreadCount(userId) };
    },
  };
}
