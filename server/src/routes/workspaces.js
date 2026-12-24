import { Router } from 'express';
import { addMemberSchema, memberRoleSchema, workspaceNameSchema, createBoardSchema } from '@mirro/shared/schemas';
import { parse, uuidParam } from '../lib/http.js';
import * as usersRepo from '../repositories/users.js';

export function createWorkspaceRouter({ workspaceService, boardService, requireAuth, requireWorkspace, limiters }) {
  const router = Router();
  router.use(limiters.api, requireAuth);

  router.get('/', async (req, res) => res.json({ workspaces: await workspaceService.list(req.user.id) }));

  router.post('/', async (req, res) => {
    const { name } = parse(workspaceNameSchema, req.body);
    res.status(201).json({ workspace: await workspaceService.create(req.user.id, name) });
  });

  router.get('/:workspaceId', requireWorkspace('workspace.read'), async (req, res) =>
    res.json({ workspace: await workspaceService.get(req.workspace.id, req.role) }),
  );

  router.patch('/:workspaceId', requireWorkspace('workspace.manage'), async (req, res) => {
    const { name } = parse(workspaceNameSchema, req.body);
    res.json({ workspace: await workspaceService.rename(req.workspace.id, name, req.role) });
  });

  router.delete('/:workspaceId', requireWorkspace('workspace.manage'), async (req, res) => {
    await workspaceService.remove(req.workspace.id, req.user.id);
    res.status(204).end();
  });

  router.get('/:workspaceId/members', requireWorkspace('workspace.read'), async (req, res) =>
    res.json({ members: await workspaceService.members(req.workspace.id) }),
  );

  router.post('/:workspaceId/members', requireWorkspace('workspace.manage'), async (req, res) => {
    const body = parse(addMemberSchema, req.body);
    const member = await workspaceService.addMember(req.workspace, body, (email) => usersRepo.findByEmail(req.app.locals.db, email));
    res.status(201).json({ member });
  });

  router.patch('/:workspaceId/members/:userId', requireWorkspace('workspace.manage'), async (req, res) => {
    const { role } = parse(memberRoleSchema, req.body);
    res.json({ member: await workspaceService.setMemberRole(req.workspace, uuidParam(req, 'userId'), role) });
  });

  // The owner removes anyone; any other member may remove only themselves (leave the workspace).
  router.delete('/:workspaceId/members/:userId', requireWorkspace('workspace.read'), async (req, res) => {
    await workspaceService.removeMember(req.workspace, { userId: req.user.id, role: req.role }, uuidParam(req, 'userId'));
    res.status(204).end();
  });

  router.get('/:workspaceId/boards', requireWorkspace('workspace.read'), async (req, res) =>
    res.json({ boards: await boardService.list({ userId: req.user.id, workspaceId: req.workspace.id, limit: 200 }) }),
  );

  router.post('/:workspaceId/boards', requireWorkspace('workspace.create_board'), async (req, res) => {
    const { title } = parse(createBoardSchema, req.body);
    res.status(201).json({ board: await boardService.create({ workspace: req.workspace, userId: req.user.id, title }) });
  });

  return router;
}
