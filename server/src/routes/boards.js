import { Router } from 'express';
import { boardListQuerySchema, boardTitleSchema, createShareLinkSchema, memberRoleSchema } from '@mirro/shared/schemas';
import { parse, uuidParam } from '../lib/http.js';

export function createBoardRouter({ boardService, shareService, requireAuth, requireBoard, limiters }) {
  const router = Router();
  router.use(limiters.api, requireAuth);

  const list = (scope) => async (req, res) => {
    const { q, workspaceId } = parse(boardListQuerySchema, req.query);
    res.json({ boards: await boardService.list({ userId: req.user.id, scope, q, workspaceId, limit: scope === 'recent' ? 12 : 200 }) });
  };
  router.get('/', list('all'));
  router.get('/recent', list('recent'));
  router.get('/shared', list('shared'));

  router.get('/:boardId', requireBoard('board.read'), (req, res) => res.json({ board: boardService.describe(req.board, req.role) }));

  router.post('/:boardId/visit', requireBoard('board.read'), async (req, res) => {
    await boardService.visit(req.user.id, req.board.id);
    res.status(204).end();
  });

  router.patch('/:boardId', requireBoard('board.rename'), async (req, res) => {
    const { title } = parse(boardTitleSchema, req.body);
    await boardService.rename(req.board.id, title);
    res.json({ board: boardService.describe({ ...req.board, title }, req.role) });
  });

  router.delete('/:boardId', requireBoard('board.delete'), async (req, res) => {
    await boardService.remove(req.board.id);
    res.status(204).end();
  });

  // People with access. Everyone who can open the board may see who else can; only owners change it.
  router.get('/:boardId/members', requireBoard('board.read'), async (req, res) => res.json({ members: await boardService.people(req.board) }));

  router.put('/:boardId/members/:userId', requireBoard('member.manage'), async (req, res) => {
    const { role } = parse(memberRoleSchema, req.body);
    res.json({ member: await boardService.setMemberRole(req.board, uuidParam(req, 'userId'), role) });
  });

  router.delete('/:boardId/members/:userId', requireBoard('member.manage'), async (req, res) => {
    await boardService.removeMember(req.board, uuidParam(req, 'userId'));
    res.status(204).end();
  });

  router.post('/:boardId/share-links', requireBoard('share.manage'), async (req, res) => {
    const { role, expiresInHours } = parse(createShareLinkSchema, req.body);
    res.status(201).json({ link: await shareService.create({ boardId: req.board.id, userId: req.user.id, role, expiresInHours }) });
  });

  router.get('/:boardId/share-links', requireBoard('share.manage'), async (req, res) =>
    res.json({ links: await shareService.listActive(req.board.id) }),
  );

  router.delete('/:boardId/share-links/:linkId', requireBoard('share.manage'), async (req, res) => {
    await shareService.revoke(req.board.id, uuidParam(req, 'linkId'));
    res.status(204).end();
  });

  return router;
}
