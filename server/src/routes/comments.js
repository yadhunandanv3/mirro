import { Router } from 'express';
import { z } from 'zod';
import { COMMENT_BODY_MAX, COMMENT_PAGE_DEFAULT, COMMENT_PAGE_MAX } from '@mirro/shared/comments';
import { AppError } from '@mirro/shared/errors';
import { isUuid, parse, uuidParam } from '../lib/http.js';

const body = z.string().trim().min(1, 'Write something first').max(COMMENT_BODY_MAX, `Comments are limited to ${COMMENT_BODY_MAX} characters`);
const coord = z.number().finite().min(-1e7).max(1e7);
const objectId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'not a valid object id');

const createSchema = z
  .object({ body, objectId: objectId.optional(), x: coord.optional(), y: coord.optional(), parentId: z.string().uuid().optional(), requestId: z.string().uuid().optional() })
  .strict()
  .superRefine((v, ctx) => {
    const point = v.x !== undefined || v.y !== undefined;
    if (point && (v.x === undefined || v.y === undefined)) ctx.addIssue({ code: 'custom', path: ['x'], message: 'x and y must be given together' });
    if (v.parentId) {
      if (v.objectId || point) ctx.addIssue({ code: 'custom', path: ['parentId'], message: 'a reply takes its place from the conversation: no objectId or point' });
    } else if (!v.objectId && !point) ctx.addIssue({ code: 'custom', path: ['objectId'], message: 'say what the comment is about: an objectId or a point (x, y)' });
    else if (v.objectId && point) ctx.addIssue({ code: 'custom', path: ['objectId'], message: 'use either an objectId or a point, not both' });
  });
const editSchema = z.object({ body }).strict();
const resolveSchema = z.object({ resolved: z.boolean() }).strict();
const listSchema = z.object({ status: z.enum(['open', 'resolved', 'all']).default('open'), limit: z.coerce.number().int().min(1).max(COMMENT_PAGE_MAX).default(COMMENT_PAGE_DEFAULT), cursor: z.string().max(120).optional() });

function parseCursor(raw) {
  if (!raw) return null;
  const [at, id] = raw.split('|');
  if (!at || !isUuid(id) || Number.isNaN(Date.parse(at))) throw new AppError(400, 'validation_failed', 'cursor: not valid');
  return { at: new Date(at), id };
}

/**
 * Comments (architecture 8.5, Phase 8).
 *   GET    /api/boards/:id/comments?status=open|resolved|all&limit&cursor   any role that can open the board
 *   POST   /api/boards/:id/comments   { body, objectId | x,y | parentId, requestId? }   commenter and above
 *   PATCH  /api/comments/:id          { body }                 the author (still a commenter or above)
 *   DELETE /api/comments/:id                                    the author, or an owner (moderation)
 *   POST   /api/comments/:id/resolve  { resolved: true|false }  editor and above (false reopens)
 * Roles are read from MySQL on every call; a comment of a board you cannot open is "not found".
 */
export function createCommentRouters({ commentService, people, requireAuth, requireBoard, limiters }) {
  const board = Router({ mergeParams: true });
  board.use(limiters.api, requireAuth);
  // People who can be @mentioned: exactly the people with access to THIS board, with no e-mail addresses (the autocomplete needs only a name, colour and role).
  board.get('/mentionable', requireBoard('comment.read'), async (req, res) => {
    const list = await people(req.board);
    res.json({ members: list.map((p) => ({ userId: p.userId, name: p.name, color: p.color, role: p.role })) });
  });
  board.get('/', requireBoard('comment.read'), async (req, res) => {
    const q = parse(listSchema, req.query);
    res.json(await commentService.list({ boardId: req.board.id, status: q.status, limit: q.limit, after: parseCursor(q.cursor) }));
  });
  board.post('/', requireBoard('comment.create'), async (req, res) => {
    const input = parse(createSchema, req.body);
    const out = await commentService.create({ board: req.board, user: req.user, input });
    res.status(out.duplicate ? 200 : 201).json(out);
  });

  const comments = Router();
  comments.use(limiters.api, requireAuth);
  const load = async (req) => commentService.load(uuidParam(req, 'commentId'), req.user.id);
  comments.patch('/:commentId', async (req, res) => {
    const { body: text } = parse(editSchema, req.body);
    const { row, role } = await load(req);
    res.json(await commentService.edit({ row, role, user: req.user, body: text }));
  });
  comments.delete('/:commentId', async (req, res) => {
    const { row, role } = await load(req);
    res.json(await commentService.remove({ row, role, user: req.user }));
  });
  comments.post('/:commentId/resolve', async (req, res) => {
    const { resolved } = parse(resolveSchema, req.body);
    const { row, role } = await load(req);
    res.json(await commentService.resolve({ row, role, user: req.user, resolved }));
  });
  return { board, comments };
}
