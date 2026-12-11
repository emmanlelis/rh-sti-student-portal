import { Router } from 'express';

import { requireActor } from '../../http/request-context.js';
import { parseBody, parseParams } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import { resolveStudentScope } from '../../middleware/resolve-student-scope.js';
import {
  openReplacementRequestSchema,
  rejectReplacementRequestSchema,
  replacementRequestIdParamSchema,
} from './schemas.js';
import type { ReplacementService } from './service.js';

/**
 * Stage A: the student's own route to ask for a replacement card.
 *
 * Like every other write surface here, the authorisation is stated per route rather than
 * inherited from an outer guard, so a route added later with a forgotten middleware fails closed
 * instead of failing open. `requireRole` answers before the service is reached, and
 * `resolveStudentScope` is what gives the service an `actor.studentId` at all - without it,
 * `requireActor` refuses a student whose account is not linked to a record.
 *
 * There is no `:studentId` in the path and none in the body. Which student is asking comes from
 * the verified token, and which card is being replaced is checked against it, so the route
 * cannot be used to file a request for somebody else.
 *
 * The success status is 200, not 201, because this is a get-or-create: a second POST returns the
 * request that already exists rather than making another one. `createdAt` on the response says
 * which of the two happened, the same way the application draft endpoint does.
 */
export type ReplacementsRouterDependencies = {
  readonly service: ReplacementService;
  readonly resolveStudentIdOfUser: (userId: string) => Promise<string | null>;
};

export function createReplacementsRouter(deps: ReplacementsRouterDependencies): Router {
  const { service, resolveStudentIdOfUser } = deps;
  const router = Router();

  router.post(
    '/replacement-requests',
    authenticate,
    requireRole('student'),
    resolveStudentScope(resolveStudentIdOfUser),
    async (request, response) => {
      const result = await service.open(
        requireActor(request),
        parseBody(request, openReplacementRequestSchema),
      );
      response.json(result);
    },
  );

  // An administrator's refusal. `requireRole('admin')` is the whole authorisation: a refusal is a
  // decision about a student's request rather than a read of the student's own record, so the
  // queue's rule applies - there is nothing a per-row ownership check could add, and the ledger
  // records who said no in `reviewed_by` and `reviewed_by_role`.
  router.post(
    '/replacement-requests/:requestId/reject',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { requestId } = parseParams(request, replacementRequestIdParamSchema);
      const body = parseBody(request, rejectReplacementRequestSchema);

      response.json(await service.reject(requireActor(request), requestId, body.reason));
    },
  );

  // Stage C: the administrator turns an approved replacement into a card. The authorisation is the
  // same shape as the refusal's - `requireRole('admin')` answers before the service is reached, and
  // nothing a per-row ownership check could add exists here, because a card belongs to the office,
  // not to the student who asked. The service re-checks the role anyway.
  //
  // There is no body. Which card, which applications and which student are all already recorded in
  // the ledger, so the request id is the only input; re-deriving any of them from the caller would
  // be a way to disagree with the ledger.
  //
  // 200 rather than 201, and the same answer a second time: issuance is get-or-settle. An
  // administrator who POSTs again after a concurrent request already won gets the card that exists
  // instead of a second one - see `ReplacementService.issue`.
  router.post(
    '/replacement-requests/:requestId/issue',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { requestId } = parseParams(request, replacementRequestIdParamSchema);

      response.json(await service.issue(requireActor(request), requestId));
    },
  );

  // The student's own ending of a request they opened. `resolveStudentScope` is what lets the
  // service compare the acting student with the ledger's, which is the only ownership check here -
  // the request id in the URL is not evidence that it is theirs.
  router.post(
    '/replacement-requests/:requestId/withdraw',
    authenticate,
    requireRole('student'),
    resolveStudentScope(resolveStudentIdOfUser),
    async (request, response) => {
      const { requestId } = parseParams(request, replacementRequestIdParamSchema);

      response.json(await service.withdraw(requireActor(request), requestId));
    },
  );

  return router;
}
