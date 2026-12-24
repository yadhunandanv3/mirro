import { getBoardAccess } from '@mirro/shared/access';
import { generateOpaqueToken, hashToken } from '@mirro/shared/auth';
import { withTransaction } from '@mirro/shared/db';
import { AppError, notFound } from '@mirro/shared/errors';
import { roleRank } from '@mirro/shared/roles';
import { newId } from '../lib/http.js';
import * as boards from '../repositories/boards.js';

const toLink = (r) => ({ id: r.id, role: r.role, expiresAt: r.expires_at, createdAt: r.created_at });

export function createShareService({ db }) {
  return {
    /**
     * Create a share link. The raw token is returned ONCE and only its SHA-256 is stored, so it cannot be shown again.
     * The role is limited to editor, commenter or viewer by validation; "owner" can never be shared.
     */
    async create({ boardId, userId, role, expiresInHours }) {
      if (!['editor', 'commenter', 'viewer'].includes(role)) throw new AppError(400, 'invalid_role', 'Links can grant editor, commenter or viewer access only');
      const token = generateOpaqueToken();
      const id = newId();
      const expiresAt = expiresInHours ? new Date(Date.now() + expiresInHours * 3_600_000) : null;
      await db.execute('INSERT INTO share_links (id, board_id, token_hash, role, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)', [
        id,
        boardId,
        hashToken(token),
        role,
        userId,
        expiresAt,
      ]);
      return { id, token, role, expiresAt, createdAt: new Date() };
    },

    /** Links that are neither revoked nor expired. Tokens are never included. */
    async listActive(boardId) {
      const [rows] = await db.execute(
        `SELECT id, role, expires_at, created_at FROM share_links
          WHERE board_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP(3))
          ORDER BY created_at DESC, id`,
        [boardId],
      );
      return rows.map(toLink);
    },

    /**
     * Revoking a link stops anyone from joining with it from now on. People who already joined KEEP their access;
     * remove them from "People with access" to take it away.
     */
    async revoke(boardId, linkId) {
      const [result] = await db.execute('UPDATE share_links SET revoked_at = ? WHERE id = ? AND board_id = ? AND revoked_at IS NULL', [
        new Date(),
        linkId,
        boardId,
      ]);
      if (result.affectedRows === 0) throw notFound('Share link not found');
    },

    /**
     * Join a board through a link. Never lowers an existing permission and never grants owner.
     * @returns {{boardId, boardTitle, workspaceName, role, changed}}
     */
    async redeem({ token, userId }) {
      const [links] = await db.execute('SELECT id, board_id, role, expires_at, revoked_at FROM share_links WHERE token_hash = ?', [hashToken(token)]);
      const link = links[0];
      if (!link) throw new AppError(404, 'invalid_link', 'This invitation link is not valid');
      if (link.revoked_at) throw new AppError(410, 'link_revoked', 'This invitation link has been revoked');
      if (link.expires_at && new Date(link.expires_at).getTime() <= Date.now()) throw new AppError(410, 'link_expired', 'This invitation link has expired');
      if (!['editor', 'commenter', 'viewer'].includes(link.role)) throw new AppError(400, 'invalid_role', 'This invitation link is not valid');

      return withTransaction(db, async (conn) => {
        const access = await getBoardAccess(conn, userId, link.board_id);
        if (!access.exists || access.deleted || access.board.is_eval) throw new AppError(404, 'invalid_link', 'This invitation link is not valid');
        const current = access.role;
        const summary = { boardId: link.board_id, boardTitle: access.board.title, workspaceName: access.board.workspace_name };
        if (current && roleRank(current) >= roleRank(link.role)) return { ...summary, role: current, changed: false };
        await boards.insertMember(conn, { boardId: link.board_id, userId, role: link.role });
        return { ...summary, role: link.role, changed: true };
      });
    },
  };
}
