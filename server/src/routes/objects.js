import crypto from 'node:crypto';
import { Router } from 'express';
import { createObjectBodySchema, patchObjectBodySchema } from '@mirro/shared/schemas';
import { notFound } from '@mirro/shared/errors';
import { parse } from '../lib/http.js';
import { requireEvalEnabled } from './eval.js';

const OBJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The company's object hooks, mounted at /api/boards/:boardId/objects:
 *   GET    /                -> 200 { objects: [...] }
 *   POST   /                -> 200 { id }
 *   PATCH  /:objectId       -> 200 { the serialized object }
 * Order of checks: feature flag (404), bearer token (401), board and role from MySQL (404, 403), body (400), then the realtime
 * service, which re-checks the role. All content lives in the board's authoritative Yjs document in the realtime service.
 */
export function createObjectsRouter({ gateway, requireAuth, requireBoard, config, limiters }) {
  const router = Router({ mergeParams: true });
  router.use(requireEvalEnabled(config), limiters.evalApi, requireAuth);

  router.get('/', requireBoard('object.read'), async (req, res) => {
    const objects = await gateway.listObjects({ boardId: req.board.id, actorUserId: req.user.id });
    res.status(200).json({ objects });
  });

  router.post('/', requireBoard('object.write'), async (req, res) => {
    const body = parse(createObjectBodySchema, req.body);
    // The id is chosen HERE, never by the caller, and is the operation's stable identity.
    const id = crypto.randomUUID();
    const object = await gateway.createObject({ boardId: req.board.id, actorUserId: req.user.id, id, body });
    res.status(200).json({ id: object.id });
  });

  router.patch('/:objectId', requireBoard('object.write'), async (req, res) => {
    const { objectId } = req.params;
    if (!OBJECT_ID.test(objectId)) throw notFound('Object not found');
    const body = parse(patchObjectBodySchema, req.body);
    const object = await gateway.patchObject({ boardId: req.board.id, objectId, actorUserId: req.user.id, body });
    res.status(200).json(object);
  });

  return router;
}
