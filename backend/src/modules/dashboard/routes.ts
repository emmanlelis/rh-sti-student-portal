import { Router } from 'express';

import { requireActor } from '../../http/request-context.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import type { DashboardService } from './service.js';

/**
 * The dashboard surface, in two routes.
 *
 * There is nothing to parse: no body, no query, no path parameter. Which office is asking comes
 * from the verified token, and the answer is the whole system's inventory - so the route's only
 * decisions are who may ask (an administrator, refused 403 to a student rather than 404, the same
 * call the review queue makes) and whether the data is reachable at all.
 *
 * `/badges` keeps both middleware for the same reason: the numbers it returns are counts of other
 * people's paperwork, and the only thing that makes asking for them legitimate is being the office.
 */
export type DashboardRouterDependencies = {
  readonly service: DashboardService;
};

export function createDashboardRouter(deps: DashboardRouterDependencies): Router {
  const { service } = deps;
  const router = Router();

  router.get(
    '/dashboard/statistics',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      response.json(await service.statistics(requireActor(request)));
    },
  );

  router.get('/dashboard/badges', authenticate, requireRole('admin'), async (request, response) => {
    response.json(await service.badges(requireActor(request)));
  });

  return router;
}
