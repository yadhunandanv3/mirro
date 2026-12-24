import { resolveRole } from '@mirro/shared/access';
import { withTransaction } from '@mirro/shared/db';
import { AppError, notFound } from '@mirro/shared/errors';
import { can } from '@mirro/shared/roles';
import { noopNotifier } from '../clients/realtimeNotifier.js';
import { newId } from '../lib/http.js';
import * as repo from '../repositories/boards.js';

export function createBoardService({ db, notifier = noopNotifier }) {
  /** Board metadata for the caller. `access` is the object produced by requireBoardRole. */
  const describe = (board, role) => ({
    id: board.id,
    title: board.title,
    workspaceId: board.workspace_id,
    workspaceName: board.workspace_name,
    role,
    createdBy: board.created_by,
    createdAt: board.created_at,
    updatedAt: board.updated_at,
    permissions: {
      edit: can(role, 'object.write'),
      comment: can(role, 'comment.create'),
      rename: can(role, 'board.rename'),
      share: can(role, 'share.manage'),
      delete: can(role, 'board.delete'),
    },
  });

  /** All people with access, with the role they effectively hold on this board. */
  async function people(board) {
    const rows = await repo.listPeople(db, { boardId: board.id, workspaceId: board.workspace_id });
    return rows
      .map((r) => {
        const isOwner = Boolean(Number(r.is_workspace_owner));
        const role = resolveRole({ isWorkspaceOwner: isOwner, boardRole: r.board_role, workspaceRole: r.workspace_role });
        return {
          userId: r.id,
          name: r.display_name,
          email: r.email,
          color: r.color,
          role,
          source: isOwner ? 'owner' : r.board_role ? 'board' : 'workspace',
          // Only the workspace owner is fixed. Everyone else's board role can be changed by a board owner.
          locked: isOwner,
        };
      })
      .filter((p) => p.role)
      .sort((a, b) => Number(b.locked) - Number(a.locked) || a.name.localeCompare(b.name));
  }

  return {
    describe,
    people,
    list: (query) => repo.listAccessible(db, query),

    /** Board plus, when the creator is not already the workspace owner, an explicit owner grant for the creator. */
    async create({ workspace, userId, title }) {
      const id = newId();
      await withTransaction(db, async (conn) => {
        await repo.insert(conn, { id, workspaceId: workspace.id, title, createdBy: userId });
        if (workspace.owner_id !== userId) await repo.insertMember(conn, { boardId: id, userId, role: 'owner' });
      });
      const [created] = await repo.listAccessible(db, { userId, workspaceId: workspace.id, limit: 200 }).then((rows) => rows.filter((b) => b.id === id));
      return created;
    },

    async rename(boardId, title) {
      await repo.rename(db, boardId, title);
    },

    async remove(boardId) {
      await repo.softDelete(db, boardId);
      void notifier.board(boardId); // everyone connected to a deleted board is disconnected (4404)
    },

    visit: (userId, boardId) => repo.recordVisit(db, userId, boardId),

    /**
     * Set (or create) a board-level role. Allowed targets are people who already have access; the workspace owner is
     * fixed, and nobody can be promoted to owner through the API.
     */
    async setMemberRole(board, targetUserId, role) {
      if (targetUserId === board.workspace_owner_id) throw new AppError(400, 'owner_protected', "The workspace owner's access cannot be changed");
      const person = (await people(board)).find((p) => p.userId === targetUserId);
      if (!person) throw notFound('That person does not have access to this board');
      await withTransaction(db, (conn) => repo.insertMember(conn, { boardId: board.id, userId: targetUserId, role }));
      void notifier.user(targetUserId);
      return (await people(board)).find((p) => p.userId === targetUserId);
    },

    /** Remove a board-level grant. People who only have workspace access must be removed from the workspace instead. */
    async removeMember(board, targetUserId) {
      if (targetUserId === board.workspace_owner_id) throw new AppError(400, 'last_owner', 'The workspace owner cannot be removed from the board');
      if (!(await repo.findBoardMember(db, board.id, targetUserId))) {
        throw new AppError(400, 'workspace_member', 'This person has access through the workspace. Remove them from the workspace instead.');
      }
      await repo.deleteBoardMember(db, board.id, targetUserId);
      void notifier.user(targetUserId);
    },
  };
}
