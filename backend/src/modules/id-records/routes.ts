import { Router } from 'express';

import { requireActor } from '../../http/request-context.js';
import { parseBody, parseParams, parseQuery } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import { resolveStudentScope } from '../../middleware/resolve-student-scope.js';
import {
  createIdRecordSchema,
  idRecordIdParamSchema,
  idRecordQueueQuerySchema,
  printIdRecordSchema,
  updateCardBackSchema,
  updateCardBackDefaultsSchema,
  updateCardFramingSchema,
  updateCardLrnSchema,
  waitingToPrintQuerySchema,
} from './schemas.js';
import type { IdRecordsService } from './service.js';

/**
 * The card surface, in thirteen routes.
 *
 * `authenticate` and `requireRole` are written on every route rather than once on the router, for
 * the same reason the other modules state them: a route added here later that forgets its
 * middleware must fail closed, not quietly become public. The services re-check the role anyway -
 * `id_records` is the row a later RFID assignment hangs off, so the write path should not depend on
 * one file's middleware list staying correct.
 *
 * Eight of these are administrative and answer 403 to a student, never 404. A student asking for the
 * queue is asking for other people's cards; the queue exists, it simply is not theirs, and there is
 * no secrecy in that - the same call the review queue makes. The print route is the one whose 404
 * says something true: it names a card, and a card that is not in the table has been looked for. The
 * readiness route, the release route, the deactivation route, the framing route, the back route and
 * the number route share that 404 for the same reason, and the first three can also answer 500,
 * because a pair of rows that disagrees about where the card is - or about whether the office still
 * has it - is a contradiction rather than a refusal. Framing, the back and the number cannot: each
 * reads one locked row and writes back into it.
 *
 * The student's own route is the one with no id in its path or its query, for exactly that
 * reason. Which student is asking comes from the verified token, `resolveStudentScope` turns it into
 * the roster row, and the service scopes every read by that value, so there is nothing in the
 * request that could name somebody else.
 */
export type IdRecordsRouterDependencies = {
  readonly service: IdRecordsService;
  readonly resolveStudentIdOfUser: (userId: string) => Promise<string | null>;
};

export function createIdRecordsRouter(deps: IdRecordsRouterDependencies): Router {
  const { service, resolveStudentIdOfUser } = deps;
  const router = Router();

  // 200 rather than 201, and the same answer a second time: creation is get-or-settle. An
  // administrator whose page was double-clicked, or whose colleague beat them to it, gets the card
  // that exists - see `IdRecordsService.create`.
  router.post('/id-records', authenticate, requireRole('admin'), async (request, response) => {
    response.json(
      await service.create(requireActor(request), parseBody(request, createIdRecordSchema)),
    );
  });

  router.get('/id-records', authenticate, requireRole('admin'), async (request, response) => {
    response.json(await service.queue(parseQuery(request, idRecordQueueQuerySchema)));
  });

  // The hand-off from the desk that approves to the desk that prints: approved requests with no card
  // cut from them. Literal segment like `/id-records/back-defaults`, and for the same reason - it names
  // a list rather than a record, and nothing here can be read as the `:recordId` the writes take.
  // `queue`'s role rule applies in full: these are other people's requests, and a student asking for
  // them is answered 403 because the list exists and simply is not theirs.
  router.get(
    '/id-records/waiting-to-print',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      response.json(await service.waitingToPrint(parseQuery(request, waitingToPrintQuerySchema)));
    },
  );

  // 200 again, and a new row every time: an accepted attempt is recorded, so two calls are two
  // passes at the printer rather than one pass reported twice. The attempt number in the response is
  // the proof of which - the server's count, never the caller's.
  router.post(
    '/id-records/:recordId/print',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { recordId } = parseParams(request, idRecordIdParamSchema);
      response.json(
        await service.print(
          requireActor(request),
          recordId,
          parseBody(request, printIdRecordSchema),
        ),
      );
    },
  );

  // 200, and the same 200 a second time - which is what makes this route unlike the print one above
  // it. A print call twice means two passes at the machine; this one states a fact about a card, and a
  // fact restated is not a second fact. There is no body to parse because there is nothing the office
  // could supply that the locked rows do not already say better.
  router.post(
    '/id-records/:recordId/ready-for-release',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { recordId } = parseParams(request, idRecordIdParamSchema);
      response.json(await service.markReady(requireActor(request), recordId));
    },
  );

  // The hand-over, and the same three answers as the route above it: 200 for the card that leaves,
  // 200 for the request that restates it, and no body to parse. The one thing this write records that
  // readiness does not is who made it, and that comes from the token - a caller that could name the
  // administrator in the body could hand a card over in somebody else's name, which is the whole
  // content of the three columns this route exists to write.
  router.post(
    '/id-records/:recordId/release',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { recordId } = parseParams(request, idRecordIdParamSchema);
      response.json(await service.release(requireActor(request), recordId));
    },
  );

  // The withdrawal, and the same no-body discipline as the two routes above it: what the office is
  // claiming is about a card, and everything the claim needs - where the card is, who is holding it,
  // who says it should stop working - is read from locked rows or from the token. One 200 for the card
  // that closes and one for the request that restates the closing, 404 for a card that is not in the
  // table, and 409 for the two situations the office can act on: a card that never left, and a card a
  // replacement request is already closing. It answers 500 for the same two contradictions release
  // answers them for, because the card it refuses to write is one it cannot prove it owns.
  router.post(
    '/id-records/:recordId/deactivate',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { recordId } = parseParams(request, idRecordIdParamSchema);
      response.json(await service.deactivate(requireActor(request), recordId));
    },
  );

  // The framing, and the one write on this surface that leaves the card exactly where it was. PATCH
  // rather than POST because the six numbers replace a state the card already has - including back to
  // "no framing", which is what a `null` in either half means - and 200 twice for the same body is the
  // honest answer. Both boxes travel together because the desk previews them together; sending one
  // alone would strand the other at whatever the last save left there.
  router.patch(
    '/id-records/:recordId/framing',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { recordId } = parseParams(request, idRecordIdParamSchema);
      response.json(
        await service.setFraming(
          requireActor(request),
          recordId,
          parseBody(request, updateCardFramingSchema),
        ),
      );
    },
  );

  // The back of the card, and the framing's discipline restated: PATCH because the three values
  // replace a state the card already has - including back to the school's standing answers, which is
  // what the three `null`s mean - and all three travel together because the desk previews the whole
  // back in one section. It cannot move a card either: one locked row, the same three statuses it
  // refuses, and nothing above the card consulted.
  router.patch(
    '/id-records/:recordId/back',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { recordId } = parseParams(request, idRecordIdParamSchema);
      response.json(
        await service.setBack(
          requireActor(request),
          recordId,
          parseBody(request, updateCardBackSchema),
        ),
      );
    },
  );

  // The number printed on the card, and the one write this surface takes on a card that has already
  // left the office. PATCH for the framing's reason (the value replaces a state the row has, `null`
  // included), and no status gate beside it: the framing and the back close at `released` because the
  // desk previews them, while this number is checked against plastic the student may already be
  // holding. It changes nothing else - not the card's status, not its print log - so a card keeps its
  // place in the queue while its LRN catches up. 200 twice for the same body, 404 for a card that is
  // not in the table.
  router.patch(
    '/id-records/:recordId/lrn',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { recordId } = parseParams(request, idRecordIdParamSchema);
      response.json(
        await service.setLrn(
          requireActor(request),
          recordId,
          parseBody(request, updateCardLrnSchema),
        ),
      );
    },
  );

  // The school's own back, and a third thing this surface is: not a card. Two path segments, so
  // neither of these can be read as an id, and one row that is not anybody's - which is why there is
  // no 404 and no 409 here. PATCH for the framing's reason (the three values replace a state that
  // already exists, `null`s included) and GET because the desk that renders a card has to know what
  // the card falls back to, or it previews ink that will never be printed.
  router.get(
    '/id-records/back-defaults',
    authenticate,
    requireRole('admin'),
    async (_request, response) => {
      response.json({ defaults: await service.standingBack() });
    },
  );

  router.patch(
    '/id-records/back-defaults',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      response.json(
        await service.setStandingBack(
          requireActor(request),
          parseBody(request, updateCardBackDefaultsSchema),
        ),
      );
    },
  );

  router.get(
    '/me',
    authenticate,
    requireRole('student'),
    resolveStudentScope(resolveStudentIdOfUser),
    async (request, response) => {
      response.json(await service.me(requireActor(request)));
    },
  );

  return router;
}
