import { Router } from 'express';
import { AppError } from '@mirro/shared/errors';

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,128}$/;

export function createShareRouter({ shareService, requireAuth, limiters }) {
  const router = Router();

  /** Redeeming needs a signed-in user: the browser sends anonymous visitors to /login and back. */
  router.post('/:token/redeem', limiters.redeem, requireAuth, async (req, res) => {
    if (!TOKEN_SHAPE.test(req.params.token)) throw new AppError(404, 'invalid_link', 'This invitation link is not valid');
    res.json(await shareService.redeem({ token: req.params.token, userId: req.user.id }));
  });

  return router;
}
