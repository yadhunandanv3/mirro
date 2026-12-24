import { withTransaction } from '@mirro/shared/db';
import { AppError, badRequest, notFound } from '@mirro/shared/errors';
import { noopNotifier } from '../clients/realtimeNotifier.js';
import { newId } from '../lib/http.js';
import * as repo from '../repositories/workspaces.js';

export function createWorkspaceService({ db, notifier = noopNotifier }) {
  return {
    list: (userId) => repo.listForUser(db, userId),

    /** Workspace + owner membership are created together or not at all. */
    async create(userId, name) {
      const id = newId();
      await withTransaction(db, (conn) => repo.insertWithOwner(conn, { id, name, ownerId: userId }));
      return repo.toWorkspace(await repo.getWithCounts(db, id), 'owner');
    },

    async get(workspaceId, role) {
      const row = await repo.getWithCounts(db, workspaceId);
      if (!row) throw notFound('Workspace not found');
      return repo.toWorkspace(row, role);
    },

    async rename(workspaceId, name, role) {
      await repo.rename(db, workspaceId, name);
      return this.get(workspaceId, role);
    },

    /** Deleting a workspace deletes its boards. A user must always keep at least one workspace of their own. */
    async remove(workspaceId, userId) {
      if ((await repo.countOwnedBy(db, userId)) <= 1) {
        throw new AppError(409, 'last_workspace', 'You cannot delete your only workspace. Create another one first.');
      }
      const boardIds = await repo.listBoardIds(db, workspaceId); // the boards disappear with the workspace; remember them first
      await repo.remove(db, workspaceId);
      void notifier.boards(boardIds);
    },

    members: (workspaceId) => repo.listMembers(db, workspaceId),

    async addMember(workspace, { email, role }, findUserByEmail) {
      const user = await findUserByEmail(email);
      if (!user || user.kind !== 'user') throw new AppError(404, 'user_not_found', 'No registered user has that email address');
      if (await repo.findMember(db, workspace.id, user.id)) throw new AppError(409, 'already_member', 'That person is already a member');
      await repo.insertMember(db, { workspaceId: workspace.id, userId: user.id, role });
      return (await repo.listMembers(db, workspace.id)).find((m) => m.userId === user.id);
    },

    async setMemberRole(workspace, targetUserId, role) {
      if (targetUserId === workspace.owner_id) throw new AppError(400, 'owner_protected', "The workspace owner's role cannot be changed");
      if (!(await repo.findMember(db, workspace.id, targetUserId))) throw notFound('Member not found');
      await repo.updateMemberRole(db, { workspaceId: workspace.id, userId: targetUserId, role });
      void notifier.user(targetUserId); // a downgrade must reach their open boards immediately
      return (await repo.listMembers(db, workspace.id)).find((m) => m.userId === targetUserId);
    },

    /** The owner can remove anyone except themselves (the last owner). Other members can remove only themselves (leave). */
    async removeMember(workspace, actor, targetUserId) {
      if (targetUserId === workspace.owner_id) throw new AppError(400, 'last_owner', 'The workspace owner cannot be removed');
      if (actor.role !== 'owner' && actor.userId !== targetUserId) throw badRequest('Only the owner can remove other members');
      if (!(await repo.findMember(db, workspace.id, targetUserId))) throw notFound('Member not found');
      await withTransaction(db, (conn) => repo.removeMemberAndBoardGrants(conn, { workspaceId: workspace.id, userId: targetUserId }));
      void notifier.user(targetUserId);
    },
  };
}
