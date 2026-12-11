import { Router } from 'express';

import { requireActor } from '../../http/request-context.js';
import { parseBody, parseParams, parseQuery } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import { issueVisitorPassSchema, visitorIdParamSchema, visitorListQuerySchema } from './schemas.js';
import type { VisitorsService } from './service.js';

/**
 * The visitor book, in six routes, every one of them the office's.
 *
 * `authenticate` and `requireRole` are written on each route rather than once on the router, for the same
 * reason every other module states them: a route added here later that forgets its middleware must fail
 * closed rather than quietly become public. The service repeats the role check anyway.
 *
 * There is no student route, and none is planned. A visitor's name, the staff member they came to see and
 * the reason they came are the receptionist's record, and a learner with a token has no question here that
 * `/me` answers. A student calling any of these gets 403, never 404 - the book exists, it simply is not
 * theirs - which is the same call the RFID register and the campus feed make.
 *
 * Issuing is 201 and only 201. Booking the same card twice is a refusal rather than a replay, because the fix
 * is to close the visit already in the book, not to write a second row beside it - the opposite of the
 * register's get-or-settle registration, where a repeated call really is the same registration restated.
 *
 * The two endings carry no body: what the office is claiming is about a pass, and who claims it comes from the
 * token. A replay of the ending already recorded answers 200 as a restatement, because the desk pressed the
 * button because the screen had not answered.
 */

export type VisitorsRouterDependencies = {
  readonly service: VisitorsService;
};

export function createVisitorsRouter(deps: VisitorsRouterDependencies): Router {
  const { service } = deps;
  const router = Router();

  router.post('/visitors', authenticate, requireRole('admin'), async (request, response) => {
    const pass = await service.issue(
      requireActor(request),
      parseBody(request, issueVisitorPassSchema),
    );
    response.status(201).json({ pass });
  });

  router.get('/visitors', authenticate, requireRole('admin'), async (request, response) => {
    response.json(
      await service.list(requireActor(request), parseQuery(request, visitorListQuerySchema)),
    );
  });

  // Declared after the list so that a mistyped page cannot arrive here as a visitor id; the uuid check in
  // `visitorIdParamSchema` answers that either way with a 422 rather than a 404 about nothing.
  router.get(
    '/visitors/:visitorId',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { visitorId } = parseParams(request, visitorIdParamSchema);
      response.json({ pass: await service.detail(requireActor(request), visitorId) });
    },
  );

  router.post(
    '/visitors/:visitorId/return',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { visitorId } = parseParams(request, visitorIdParamSchema);
      response.json({ pass: await service.markReturned(requireActor(request), visitorId) });
    },
  );

  router.post(
    '/visitors/:visitorId/revoke',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { visitorId } = parseParams(request, visitorIdParamSchema);
      response.json({ pass: await service.revoke(requireActor(request), visitorId) });
    },
  );

  // The fifth route, and the only one that writes to a visit that has ended. No body for the same reason the
  // endings have none: what is being claimed is about a pass, and who claims it comes from the token. A
  // replay answers 200 like an ending does; the two states with nothing to record answer 409.
  router.post(
    '/visitors/:visitorId/id-returned',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { visitorId } = parseParams(request, visitorIdParamSchema);
      response.json({ pass: await service.recordIdReturn(requireActor(request), visitorId) });
    },
  );

  return router;
}
