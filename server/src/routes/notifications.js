import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '@mirro/shared/errors';
import { isUuid, parse } from '../lib/http.js';

const listSchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(30), cursor: z.string().max(120).optional(), unread: z.enum(['1', 'true']).optional() });
const readSchema = z.union([z.object({ all: z.literal(true) }).strict(), z.object({ ids: z.array(z.string().uuid()).min(1).max(100) }).strict()]);

/**
 *   GET  /api/notifications?limit&cursor&unread=1   the caller's own notifications, newest first, with the unread count
 *   POST /api/notifications/read                    { ids:[...] } or { all:true }: only the caller's own rows can change
 */
export function createNotificationsRouter({ notificationService, requireAuth, limiters }) {
  const router = Router();
  router.use(limiters.api, requireAuth);
  router.get('/', async (req, res) => {
    const q = parse(listSchema, req.query);
    let before = null;
    if (q.cursor) {
      const [at, id] = q.cursor.split('|');
      if (!at || !isUuid(id) || Number.isNaN(Date.parse(at))) throw new AppError(400, 'validation_failed', 'cursor: not valid');
      before = { at: new Date(at), id };
    }
    res.json(await notificationService.list(req.user.id, { limit: q.limit, before, unreadOnly: Boolean(q.unread) }));
  });
  router.post('/read', async (req, res) => {
    res.json(await notificationService.markRead(req.user.id, parse(readSchema, req.body)));
  });
  return router;
}
