import crypto from 'node:crypto';
import { COMMENT_BODY_MAX, COMMENT_PAGE_DEFAULT, COMMENT_PAGE_MAX, MAX_MENTIONS, mentionedIds, rewriteMentions } from '@mirro/shared/comments';
import { getBoardAccess } from '@mirro/shared/access';
import { AppError, forbidden, notFound } from '@mirro/shared/errors';
import { can } from '@mirro/shared/roles';
import { withTransaction } from '@mirro/shared/db';

const iso = (d) => (d ? new Date(d).toISOString() : null);

/**
 * Comments live in MySQL, never in the Yjs document: they are not canvas objects, so they never enter undo history, snapshots,
 * versions, restores, duplication or the evaluation API. A thread is anchored to a stable object id (or to a canvas point); if the
 * object disappears the thread stays and says so; if a restore brings the same id back the thread is attached again, with no
 * server work at all.
 *
 * Every mutation re-reads the caller's role from MySQL (so a downgrade or removal takes effect at once) and writes the comment and
 * the notifications it causes in ONE transaction.
 */
export function createCommentService({ db, gateway }) {
  const SELECT = `SELECT c.id, c.board_id, c.parent_id, c.author_id, c.object_id, c.x, c.y, c.body, c.resolved_at, c.resolved_by, c.edited_at, c.deleted_at, c.created_at,
                         u.display_name AS author_name, u.color AS author_color, r.display_name AS resolved_by_name
                    FROM comments c JOIN users u ON u.id = c.author_id LEFT JOIN users r ON r.id = c.resolved_by`;

  const shape = (r) => ({
    id: r.id,
    threadId: r.parent_id ?? r.id,
    parentId: r.parent_id ?? null,
    author: { id: r.author_id, name: r.author_name, color: r.author_color },
    body: r.deleted_at ? null : r.body,
    deleted: Boolean(r.deleted_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.edited_at ?? r.created_at),
    edited: Boolean(r.edited_at),
    ...(r.parent_id
      ? {}
      : {
          objectId: r.object_id ?? null,
          point: r.object_id || r.x == null ? null : { x: Number(r.x), y: Number(r.y) },
          resolved: r.resolved_at ? { at: iso(r.resolved_at), by: r.resolved_by ? { id: r.resolved_by, name: r.resolved_by_name } : null } : null,
        }),
  });

  /** Current board role of any user, from MySQL (null when they have none). */
  const roleOf = async (userId, boardId, exec = db) => {
    const a = await getBoardAccess(exec, userId, boardId);
    return a.exists && !a.deleted ? a.role : null;
  };

  /**
   * Authorization at the moment of the write. Routes check the role first (cheap rejection), but the role can change between that
   * check and the INSERT, so every mutation checks again with the connection of ITS OWN transaction, immediately before it writes.
   * This reuses the transaction's connection (no second pool connection is ever requested while one is held).
   */
  const recheck = async (conn, userId, boardId, allowed) => {
    const role = await roleOf(userId, boardId, conn);
    if (!role || !allowed(role)) throw forbidden();
    return role;
  };

  /** Resolve mention tokens against the CURRENT board membership; returns the cleaned body and the user ids that really are members. */
  async function cleanMentions(body, boardId, exec = db) {
    const ids = mentionedIds(body, MAX_MENTIONS);
    const names = new Map();
    for (const id of ids) {
      if (!(await roleOf(id, boardId, exec))) continue;
      const [[u]] = await exec.execute('SELECT display_name FROM users WHERE id = ?', [id]);
      if (u) names.set(id, u.display_name);
    }
    // names come from the database, never from the client; tokens of non-members become plain text
    return { body: rewriteMentions(body, (id) => names.get(id)), valid: [...names.keys()] };
  }

  const insertNotification = (conn, { userId, type, boardId, commentId, actorId }) =>
    conn.execute('INSERT IGNORE INTO notifications (id, user_id, type, board_id, comment_id, actor_id) VALUES (?, ?, ?, ?, ?, ?)', [crypto.randomUUID(), userId, type, boardId, commentId, actorId]);

  async function hydrate(rows) {
    const users = {};
    for (const r of rows) {
      users[r.author_id] = { name: r.author_name, color: r.author_color };
      if (r.resolved_by) users[r.resolved_by] = users[r.resolved_by] ?? { name: r.resolved_by_name, color: null };
    }
    const need = new Set();
    for (const r of rows) if (r.body && !r.deleted_at) for (const id of mentionedIds(r.body, MAX_MENTIONS)) if (!users[id]) need.add(id);
    if (need.size) {
      const [found] = await db.query('SELECT id, display_name, color FROM users WHERE id IN (?)', [[...need]]);
      for (const u of found) users[u.id] = { name: u.display_name, color: u.color };
    }
    return users;
  }

  return {
    async list({ boardId, status = 'open', limit = COMMENT_PAGE_DEFAULT, after = null }) {
      const take = Math.min(COMMENT_PAGE_MAX, Math.max(1, Number(limit) || COMMENT_PAGE_DEFAULT));
      const where = ['c.board_id = ?', 'c.parent_id IS NULL', "(c.deleted_at IS NULL OR EXISTS (SELECT 1 FROM comments rr WHERE rr.parent_id = c.id AND rr.deleted_at IS NULL))"];
      const args = [boardId];
      if (status === 'open') where.push('c.resolved_at IS NULL');
      else if (status === 'resolved') where.push('c.resolved_at IS NOT NULL');
      if (after) {
        where.push('(c.created_at > ? OR (c.created_at = ? AND c.id > ?))');
        args.push(after.at, after.at, after.id);
      }
      const [roots] = await db.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY c.created_at, c.id LIMIT ${take + 1}`, args);
      const more = roots.length > take;
      const page = roots.slice(0, take);
      let replies = [];
      if (page.length) [replies] = await db.query(`${SELECT} WHERE c.parent_id IN (?) AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`, [page.map((r) => r.id)]);
      const users = await hydrate([...page, ...replies]);
      const byThread = new Map();
      for (const r of replies) byThread.set(r.parent_id, [...(byThread.get(r.parent_id) ?? []), shape(r)]);
      const [[counts]] = await db.execute(
        `SELECT SUM(resolved_at IS NULL) AS open_count, SUM(resolved_at IS NOT NULL) AS resolved_count FROM comments c
          WHERE board_id = ? AND parent_id IS NULL AND (deleted_at IS NULL OR EXISTS (SELECT 1 FROM comments rr WHERE rr.parent_id = c.id AND rr.deleted_at IS NULL))`,
        [boardId],
      );
      const last = page.at(-1);
      return {
        threads: page.map((r) => ({ ...shape(r), replies: byThread.get(r.id) ?? [] })),
        users,
        counts: { open: Number(counts.open_count ?? 0), resolved: Number(counts.resolved_count ?? 0) },
        nextCursor: more && last ? `${new Date(last.created_at).toISOString()}|${last.id}` : null,
      };
    },

    async create({ board, user, input }) {
      const { objectId = null, x = null, y = null, parentId = null, requestId = null } = input;
      // duplicate submission: the same composer submission returns the comment that already exists
      if (requestId) {
        const [[dup]] = await db.execute(`${SELECT} WHERE c.author_id = ? AND c.request_key = ?`, [user.id, requestId]);
        if (dup) {
          if (dup.board_id !== board.id) throw new AppError(409, 'request_reused', 'That submission id was already used elsewhere');
          return { comment: shape(dup), users: await hydrate([dup]), duplicate: true };
        }
      }
      let root = null;
      if (parentId) {
        const [[parent]] = await db.execute(`${SELECT} WHERE c.id = ?`, [parentId]);
        if (!parent || parent.board_id !== board.id || parent.deleted_at) throw new AppError(404, 'comment_not_found', 'The comment you are replying to does not exist');
        root = parent.parent_id ? (await db.execute(`${SELECT} WHERE c.id = ?`, [parent.parent_id]))[0][0] : parent; // replies stay one level deep
        if (!root || root.deleted_at || root.board_id !== board.id) throw new AppError(404, 'comment_not_found', 'The conversation no longer exists');
      } else if (objectId) {
        // a targeted lookup in the authoritative realtime service: never the whole board
        const found = await gateway.listObjects({ boardId: board.id, actorUserId: user.id, ids: [objectId] });
        if (!found.some((o) => o.id === objectId)) throw new AppError(400, 'object_not_found', 'That object does not exist on this board');
      }
      const id = crypto.randomUUID();
      try {
        await withTransaction(db, async (conn) => {
          // the actor's right to comment, the mention membership and the thread author's access are all read on THIS connection, right before the INSERT
          await recheck(conn, user.id, board.id, (r) => can(r, 'comment.create'));
          const { body, valid } = await cleanMentions(input.body, board.id, conn);
          if (!body.trim()) throw new AppError(400, 'validation_failed', 'body: write something first');
          if (root) {
            const [[live]] = await conn.execute('SELECT deleted_at FROM comments WHERE id = ? AND board_id = ?', [root.id, board.id]);
            if (!live || live.deleted_at) throw new AppError(404, 'comment_not_found', 'The conversation no longer exists');
          }
          const tellRootAuthor = Boolean(root && root.author_id !== user.id && !valid.includes(root.author_id) && (await roleOf(root.author_id, board.id, conn)));
          await conn.execute('INSERT INTO comments (id, board_id, parent_id, author_id, object_id, request_key, x, y, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
            id,
            board.id,
            root ? root.id : null,
            user.id,
            root ? null : objectId,
            requestId,
            root || objectId ? null : x,
            root || objectId ? null : y,
            body,
          ]);
          const told = new Set();
          for (const uid of valid) {
            if (uid === user.id) continue;
            await insertNotification(conn, { userId: uid, type: 'mention', boardId: board.id, commentId: id, actorId: user.id });
            told.add(uid);
          }
          // a reply notifies the thread's author, unless they were just notified because they were mentioned
          if (tellRootAuthor && !told.has(root.author_id)) {
            await insertNotification(conn, { userId: root.author_id, type: 'reply', boardId: board.id, commentId: id, actorId: user.id });
          }
        });
      } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY' && requestId) {
          const [[dup]] = await db.execute(`${SELECT} WHERE c.author_id = ? AND c.request_key = ?`, [user.id, requestId]);
          if (dup) return { comment: shape(dup), users: await hydrate([dup]), duplicate: true };
        }
        throw err;
      }
      const [[row]] = await db.execute(`${SELECT} WHERE c.id = ?`, [id]);
      return { comment: { ...shape(row), ...(root ? {} : { replies: [] }) }, users: await hydrate([row]), duplicate: false };
    },

    /** Load a comment for the routes that address it by id. A comment of a board the user cannot see is "not found". */
    async load(commentId, userId) {
      const [[row]] = await db.execute(`${SELECT} WHERE c.id = ?`, [commentId]);
      if (!row) throw notFound('Comment not found');
      const access = await getBoardAccess(db, userId, row.board_id);
      if (!access.exists || access.deleted || !access.role) throw notFound('Comment not found');
      return { row, role: access.role, board: access.board };
    },

    async edit({ row, role, user, body: raw }) {
      if (!can(role, 'comment.create')) throw forbidden();
      if (row.author_id !== user.id) throw new AppError(403, 'forbidden', 'You can only edit your own comments');
      if (row.deleted_at) throw notFound('Comment not found');
      let unchanged = false;
      await withTransaction(db, async (conn) => {
        await recheck(conn, user.id, row.board_id, (r) => can(r, 'comment.create'));
        const [[cur]] = await conn.execute('SELECT body, deleted_at FROM comments WHERE id = ? FOR UPDATE', [row.id]);
        if (!cur || cur.deleted_at) throw notFound('Comment not found');
        const { body, valid } = await cleanMentions(raw, row.board_id, conn);
        if (!body.trim()) throw new AppError(400, 'validation_failed', 'body: write something first');
        if (body === cur.body) {
          unchanged = true;
          return;
        }
        await conn.execute('UPDATE comments SET body = ?, edited_at = UTC_TIMESTAMP(3) WHERE id = ?', [body, row.id]);
        // only people mentioned for the first time are told: the unique key makes repeats harmless
        for (const uid of valid) if (uid !== user.id) await insertNotification(conn, { userId: uid, type: 'mention', boardId: row.board_id, commentId: row.id, actorId: user.id });
      });
      if (unchanged) return { comment: shape(row), users: await hydrate([row]) };
      const [[fresh]] = await db.execute(`${SELECT} WHERE c.id = ?`, [row.id]);
      return { comment: shape(fresh), users: await hydrate([fresh]) };
    },

    async remove({ row, role, user }) {
      const allowed = (r) => (row.author_id === user.id && can(r, 'comment.create')) || can(r, 'comment.moderate');
      if (!allowed(role)) throw new AppError(403, 'forbidden', 'You can only delete your own comments');
      await withTransaction(db, async (conn) => {
        await recheck(conn, user.id, row.board_id, allowed); // the role may have changed since the route looked at it
        await conn.execute('UPDATE comments SET deleted_at = COALESCE(deleted_at, UTC_TIMESTAMP(3)) WHERE id = ?', [row.id]);
      });
      return { deleted: true };
    },

    async resolve({ row, role, user, resolved }) {
      if (!can(role, 'comment.resolve')) throw forbidden();
      if (row.parent_id) throw new AppError(400, 'not_a_thread', 'Only a conversation can be resolved, not a reply');
      if (row.deleted_at) throw notFound('Comment not found');
      await withTransaction(db, async (conn) => {
        await recheck(conn, user.id, row.board_id, (r) => can(r, 'comment.resolve'));
        if (resolved) await conn.execute('UPDATE comments SET resolved_at = COALESCE(resolved_at, UTC_TIMESTAMP(3)), resolved_by = COALESCE(resolved_by, ?) WHERE id = ? AND deleted_at IS NULL', [user.id, row.id]);
        else await conn.execute('UPDATE comments SET resolved_at = NULL, resolved_by = NULL WHERE id = ?', [row.id]);
      });
      const [[fresh]] = await db.execute(`${SELECT} WHERE c.id = ?`, [row.id]);
      return { comment: shape(fresh), users: await hydrate([fresh]) };
    },
  };
}

export { COMMENT_BODY_MAX };
