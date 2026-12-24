import { Router } from 'express';
import { notFound } from '@mirro/shared/errors';
import { evalSessionResponseSchema } from '@mirro/shared/schemas';

/** Every evaluation hook answers 404, as if it did not exist, unless EVAL_ENABLED=true. */
export const requireEvalEnabled = (config) => (_req, _res, next) => (config.evalEnabled ? next() : next(notFound('Route not found')));

/** POST /api/eval/session: the company's session hook. No authentication; the response has exactly five keys. */
export function createEvalRouter({ evalService, config, limiters }) {
  const router = Router();
  router.post('/session', requireEvalEnabled(config), limiters.evalSession, async (_req, res) => {
    const session = await evalService.createSession();
    res.status(200).json(evalSessionResponseSchema.strict().parse(session));
  });
  return router;
}
