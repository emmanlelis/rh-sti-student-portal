import { Router } from 'express';

import { requireActor } from '../../http/request-context.js';
import { parseBody, parseParams, parseQuery } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import { applicationIdParamSchema } from '../applications/schemas.js';
import { reviewDecisionSchema, reviewQueueQuerySchema } from './schemas.js';
import type { ReviewService } from './service.js';

/**
 * The administrator's review surface.
 *
 * `authenticate` and `requireRole('admin')` are written on every route rather than once on
 * the router, for the same reason the applications module does it: a route added here later
 * that forgets its middleware must fail closed, not quietly become public.
 *
 * A student asking for the queue gets 403, never 404 - the queue exists, it simply is not
 * theirs, and there is no secrecy in that. The queue itself only ever holds other people's
 * applications, so there is nothing here a per-row ownership check could add.
 */
export function createReviewRouter(deps: { service: ReviewService }): Router {
  const { service } = deps;
  const router = Router();

  router.get('/review/queue', authenticate, requireRole('admin'), async (request, response) => {
    response.json(await service.queue(parseQuery(request, reviewQueueQuerySchema)));
  });

  router.post(
    '/applications/:applicationId/decision',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { applicationId } = parseParams(request, applicationIdParamSchema);
      const body = parseBody(request, reviewDecisionSchema);

      response.json(await service.decide(requireActor(request), applicationId, body));
    },
  );

  return router;
}
