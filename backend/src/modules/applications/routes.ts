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
  deletedListQuerySchema,
  officeApplicationSchema,
  updateApplicationSchema,
} from './schemas.js';
import type { ApplicationsService } from './service.js';

/**
 * The student-facing application surface, with the administrator's read-only view of the
 * same rows - and the counter's way of filing one.
 *
 * Every route states its authorisation rather than relying on an outer guard, so a new
 * route added here fails closed if its middleware is forgotten. Writing follows the stamp
 * on the row, not the role on the token: an administrator may file and edit a request only
 * for a walk-in (`source = 'office'`), and never a student's own draft, which is what the
 * shared `PATCH`/`submit` pair and `writableRowOrThrow` in the service enforce together.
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

  // The walk-in. Its own path rather than a flag on `POST /applications` because the two doors
  // answer different questions: that one asks "whose draft am I continuing?" from the token, this
  // one asks the office to name the student. Literal segment, so it is registered with the other
  // unparameterised path above the `/applications/:applicationId` routes.
  router.post(
    '/applications/office',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const application = await service.fileForWalkIn(
        requireActor(request),
        parseBody(request, officeApplicationSchema),
      );
      response.json({ application });
    },
  );

  router.get('/applications', authenticate, scope, async (request, response) => {
    response.json(
      await service.list(requireActor(request), parseQuery(request, applicationListQuerySchema)),
    );
  });

  // Registered before `/applications/:applicationId`, which would otherwise answer this URL with a
  // path parameter whose only valid shape is a uuid and return 400 for the whole folder.
  router.get(
    '/applications/deleted',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      response.json(
        await service.listDeleted(
          requireActor(request),
          parseQuery(request, deletedListQuerySchema),
        ),
      );
    },
  );

  router.get('/applications/:applicationId', authenticate, scope, async (request, response) => {
    const { applicationId } = parseParams(request, applicationIdParamSchema);
    response.json({ application: await service.detail(requireActor(request), applicationId) });
  });

  // Both roles, and the row decides who may write it: `writableRowOrThrow` refuses an administrator
  // on a portal application, which is the only reason this door can open for the counter without
  // opening the office's paperwork to every login that reaches it.
  router.patch(
    '/applications/:applicationId',
    authenticate,
    requireRole('student', 'admin'),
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
    requireRole('student', 'admin'),
    scope,
    async (request, response) => {
      const { applicationId } = parseParams(request, applicationIdParamSchema);
      response.json({ application: await service.submit(requireActor(request), applicationId) });
    },
  );

  // The office's three ways of getting rid of a request. DELETE and POST /restore are one column on
  // one row and answer 409 when the request is already in the state asked for; DELETE /purge removes
  // rows and answers 409 when a card or a replacement was filed from them. All three are admin-only,
  // and none of them is a student route wearing a different hat - a student may not delete a request
  // they have already handed over, which is why `scope` is absent above as well as `requireRole('student')`.
  router.delete(
    '/applications/:applicationId',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { applicationId } = parseParams(request, applicationIdParamSchema);
      response.json(await service.remove(requireActor(request), applicationId));
    },
  );

  router.post(
    '/applications/:applicationId/restore',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { applicationId } = parseParams(request, applicationIdParamSchema);
      response.json(await service.restore(requireActor(request), applicationId));
    },
  );

  router.delete(
    '/applications/:applicationId/purge',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { applicationId } = parseParams(request, applicationIdParamSchema);
      response.json(await service.purge(requireActor(request), applicationId));
    },
  );

  return router;
}
