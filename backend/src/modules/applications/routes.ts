import { Router } from 'express';

import { requireActor } from '../../http/request-context.js';
import { parseBody, parseParams, parseQuery } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import { resolveStudentScope } from '../../middleware/resolve-student-scope.js';
import {
  applicationIdParamSchema,
  applicationListQuerySchema,
  createApplicationSchema,
  updateApplicationSchema,
} from './schemas.js';
import type { ApplicationsService } from './service.js';

/**
 * The student-facing application surface, with the administrator's read-only view of the
 * same rows.
 *
 * Every route states its authorisation rather than relying on an outer guard, so a new
 * route added here fails closed if its middleware is forgotten. Writing is student-only:
 * an administrator may see and later review an application, but cannot file one on someone
 * else's behalf - that is the record-management phase, not this one.
 */
export type ApplicationsRouterDependencies = {
  readonly service: ApplicationsService;
  readonly resolveStudentIdOfUser: (userId: string) => Promise<string | null>;
};

export function createApplicationsRouter(deps: ApplicationsRouterDependencies): Router {
  const { service, resolveStudentIdOfUser } = deps;
  const router = Router();

  const scope = resolveStudentScope(resolveStudentIdOfUser);

  router.post(
    '/applications',
    authenticate,
    requireRole('student'),
    scope,
    async (request, response) => {
      // Get-or-create: submitting the form twice does not create two applications. The
      // status is 200 either way, and `createdAt` tells a client which one it got.
      const application = await service.createOrContinueDraft(
        requireActor(request),
        parseBody(request, createApplicationSchema),
      );
      response.json({ application });
    },
  );

  router.get('/applications', authenticate, scope, async (request, response) => {
    response.json(
      await service.list(requireActor(request), parseQuery(request, applicationListQuerySchema)),
    );
  });

  router.get('/applications/:applicationId', authenticate, scope, async (request, response) => {
    const { applicationId } = parseParams(request, applicationIdParamSchema);
    response.json({ application: await service.detail(requireActor(request), applicationId) });
  });

  router.patch(
    '/applications/:applicationId',
    authenticate,
    requireRole('student'),
    scope,
    async (request, response) => {
      const { applicationId } = parseParams(request, applicationIdParamSchema);
      const application = await service.updateInformation(
        requireActor(request),
        applicationId,
        parseBody(request, updateApplicationSchema),
      );
      response.json({ application });
    },
  );

  router.post(
    '/applications/:applicationId/submit',
    authenticate,
    requireRole('student'),
    scope,
    async (request, response) => {
      const { applicationId } = parseParams(request, applicationIdParamSchema);
      response.json({ application: await service.submit(requireActor(request), applicationId) });
    },
  );

  return router;
}
