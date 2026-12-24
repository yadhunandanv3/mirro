import { Router } from 'express';
import { z } from 'zod';
import { VERSION_NAME_MAX } from '@mirro/shared';
import { notFound } from '@mirro/shared/errors';
import { isUuid, parse } from '../lib/http.js';

const createSchema = z.object({ name: z.string().trim().min(1, 'Give the version a name').max(VERSION_NAME_MAX) }).strict();

/**
 * Version history (architecture 8.4). Everybody who can open the board may list versions; editors and owners may save and restore.
 *   GET  /api/boards/:id/versions
 *   POST /api/boards/:id/versions                       { name }
 *   POST /api/boards/:id/versions/:versionId/restore    -> { restored, preRestoreVersionId, ... }
 * The state blobs never leave the server. The realtime service re-checks every permission at the write boundary.
 */
export function createVersionsRouter({ versionService, requireAuth, requireBoard, limiters }) {
  const router = Router({ mergeParams: true });
  router.use(limiters.api, requireAuth);
  router.get('/', requireBoard('version.read'), async (req, res) => res.json(await versionService.list(req.board.id)));
  router.post('/', limiters.aiCreate, requireBoard('version.save'), async (req, res) => {
    const { name } = parse(createSchema, req.body);
    res.status(201).json({ version: await versionService.create({ boardId: req.board.id, userId: req.user.id, name }) });
  });
  router.post('/:versionId/restore', limiters.aiCreate, requireBoard('version.restore'), async (req, res) => {
    if (!isUuid(req.params.versionId)) throw notFound('Version not found');
    res.json(await versionService.restore({ boardId: req.board.id, userId: req.user.id, versionId: req.params.versionId }));
  });
  return router;
}
