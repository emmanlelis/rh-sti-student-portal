import { Router } from 'express';

import { requireActor } from '../../http/request-context.js';
import { parseBody, parseParams, parseQuery } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import {
  assignRfidSchema,
  registerRfidCardSchema,
  replaceRfidAssignmentSchema,
  rfidAssignmentIdParamSchema,
  rfidAssignmentListQuerySchema,
  rfidCardIdParamSchema,
  rfidCardListQuerySchema,
  rfidRetiredListQuerySchema,
} from './schemas.js';
import type { RfidService } from './service.js';

/**
 * The RFID surface, in fifteen routes, every one of them the office's.
 *
 * `authenticate` and `requireRole` are written on every route rather than once on the router, for
 * the same reason the other modules state them: a route added here later that forgets its
 * middleware must fail closed, not quietly become public. The service re-checks the role anyway.
 *
 * There is no student route here and none is planned: a student's own surface is `/me`, and RFID
 * stays out of it by ruling. A student calling any of these gets 403, never 404 - the register
 * exists, it simply is not theirs, the same call the card queue makes.
 *
 * Registration is the one route with two success codes: 201 for the card this call registered, 200
 * for the fresh-stock card that was already in the register. Every ending is a 200 restatement on
 * replay, because an ending dated twice is a card ended twice - and so is each of the writes that
 * move a card between the statuses the office can still change its mind about, for the same reason:
 * the office pressed the button because the screen had not answered, and the card it already moved is
 * the answer.
 */
export type RfidRouterDependencies = {
  readonly service: RfidService;
};

export function createRfidRouter(deps: RfidRouterDependencies): Router {
  const { service } = deps;
  const router = Router();

  router.post('/rfid-cards', authenticate, requireRole('admin'), async (request, response) => {
    const result = await service.register(
      requireActor(request),
      parseBody(request, registerRfidCardSchema),
    );
    response.status(result.created ? 201 : 200).json({ card: result.card });
  });

  router.get('/rfid-cards', authenticate, requireRole('admin'), async (request, response) => {
    response.json(
      await service.inventory(requireActor(request), parseQuery(request, rfidCardListQuerySchema)),
    );
  });

  // The retired cards, as their own read rather than `?stock-status=retired` on the inventory: the
  // register's shelf list is oldest-registered-first and says nothing about who ended a card, while
  // the office looking for a card it took out of service wants the most recent ending first.
  router.get(
    '/rfid-cards/retired',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      response.json(
        await service.retiredCards(
          requireActor(request),
          parseQuery(request, rfidRetiredListQuerySchema),
        ),
      );
    },
  );

  // The shelf's other half: read the retired cards, then erase one of them for good. `DELETE` with an
  // action segment rather than a bare `DELETE /rfid-cards/:cardId`, for the same reason the request
  // purge is shaped this way - a plain delete would read as the register's ordinary remove, and this
  // is not ordinary. It is the one statement `20261130000001_record_erasure` opens a door for, and it
  // answers 409 for a card a newer credential still chains back through.
  router.delete(
    '/rfid-cards/:cardId/purge',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { cardId } = parseParams(request, rfidCardIdParamSchema);
      response.json(await service.purgeCard(requireActor(request), cardId));
    },
  );

  // No body: what the office is claiming is about a card, and who claims it comes from the token.
  router.post(
    '/rfid-cards/:cardId/retire',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { cardId } = parseParams(request, rfidCardIdParamSchema);
      response.json(await service.retireCard(requireActor(request), cardId));
    },
  );

  router.post(
    '/rfid-cards/:cardId/void',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { cardId } = parseParams(request, rfidCardIdParamSchema);
      response.json(await service.voidCard(requireActor(request), cardId));
    },
  );

  // The rest of the inventory's buttons, in the same no-body shape as the two above: what the office
  // is claiming is about a card, and who claims it comes from the token. `disable` switches a card
  // with a future out of service; `lost` is the register's own way to report plastic missing; and
  // `reinstate` and `mark-found` are the two single doors back onto the shelf - from a write-off and
  // from a loss, which are the two endings the office is allowed to change its mind about.
  router.post(
    '/rfid-cards/:cardId/disable',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { cardId } = parseParams(request, rfidCardIdParamSchema);
      response.json(await service.disableCard(requireActor(request), cardId));
    },
  );

  router.post(
    '/rfid-cards/:cardId/lost',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { cardId } = parseParams(request, rfidCardIdParamSchema);
      response.json(await service.markLostCard(requireActor(request), cardId));
    },
  );

  router.post(
    '/rfid-cards/:cardId/reinstate',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { cardId } = parseParams(request, rfidCardIdParamSchema);
      response.json(await service.reinstateCard(requireActor(request), cardId));
    },
  );

  router.post(
    '/rfid-cards/:cardId/mark-found',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { cardId } = parseParams(request, rfidCardIdParamSchema);
      response.json(await service.markFoundCard(requireActor(request), cardId));
    },
  );

  // 201, and only 201: a second live assignment for the same student is a refusal, not a replay,
  // because the fix is a replacement - which keeps the predecessor - not a second row beside it.
  router.post(
    '/rfid-assignments',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      response
        .status(201)
        .json(await service.assign(requireActor(request), parseBody(request, assignRfidSchema)));
    },
  );

  router.get('/rfid-assignments', authenticate, requireRole('admin'), async (request, response) => {
    response.json(
      await service.assignments(
        requireActor(request),
        parseQuery(request, rfidAssignmentListQuerySchema),
      ),
    );
  });

  router.post(
    '/rfid-assignments/:assignmentId/replace',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { assignmentId } = parseParams(request, rfidAssignmentIdParamSchema);
      response.json(
        await service.replace(
          requireActor(request),
          assignmentId,
          parseBody(request, replaceRfidAssignmentSchema),
        ),
      );
    },
  );

  router.post(
    '/rfid-assignments/:assignmentId/retire',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { assignmentId } = parseParams(request, rfidAssignmentIdParamSchema);
      response.json(await service.retireAssignment(requireActor(request), assignmentId));
    },
  );

  router.post(
    '/rfid-assignments/:assignmentId/report-lost',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { assignmentId } = parseParams(request, rfidAssignmentIdParamSchema);
      response.json(await service.reportLost(requireActor(request), assignmentId));
    },
  );

  return router;
}
