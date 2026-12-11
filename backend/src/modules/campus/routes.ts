import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { ERROR_CODES } from '../../http/errors.js';
import { requireActor } from '../../http/request-context.js';
import { parseBody, parseQuery } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import { resolveStudentScope } from '../../middleware/resolve-student-scope.js';
import {
  campusEventListQuerySchema,
  campusOwnLogQuerySchema,
  campusScanSchema,
  campusTimelineQuerySchema,
} from './schemas.js';
import type { CampusService } from './service.js';

/**
 * Four routes, and they are not the same kind of route.
 *
 * `/campus/scans` is the door speaking. It takes no bearer token and no actor: the caller proves
 * itself with the pair of headers `npm run db:provision-device` printed once, and the service turns
 * those into a direction, a debounce window and a row. Everything it can say - accepted, rejected,
 * which of the six refusals - is a 200, because a gate that worked is not an error, and firmware
 * that has to distinguish five failure shapes is firmware that gets written wrong at 6pm on the
 * first day of school.
 *
 * `/campus/events` is the office looking at what the doors reported. It is a wall of student names
 * and faces, so it wears the same two middleware as every other admin surface, and the service
 * repeats the role check anyway.
 *
 * `/campus/timeline` is the office asking about one person, which is the question the wall was built
 * not to ask - and so a second read beside it rather than a search parameter on top of it, leaving the
 * monitor's four-second poll as cheap as the day it was ruled.
 *
 * `/campus/my-log` is the same question asked by the person it is about, and it is the route the search
 * box cannot exist on. Its subject comes from `resolveStudentScope`, which turns the verified token into a
 * roster row before the handler runs, so the only things a caller may say are the two days and how many
 * rows to bring back. It is a third read rather than `studentId` bolted onto the timeline for the same
 * reason the timeline is a second read beside the wall: each surface holds the parameters the others have
 * no business taking.
 */

export const DEVICE_ID_HEADER = 'X-Device-Id';
export const DEVICE_KEY_HEADER = 'X-Device-Key';

/** One minute, because a gate is judged by whether a queue keeps moving: 120 taps is two a second. */
const scanWindowMs = 60_000;

export type CampusRouterDependencies = {
  readonly service: CampusService;
  /** Set high in tests; the default throttles key guessing per reader without slowing a queue. */
  readonly scanAttemptsPerWindow?: number;
  /** The student's own roster row, which is the only subject `/campus/my-log` will answer for. */
  readonly resolveStudentIdOfUser: (userId: string) => Promise<string | null>;
};

export function createCampusRouter(deps: CampusRouterDependencies): Router {
  const { service, resolveStudentIdOfUser } = deps;
  const router = Router();

  /**
   * The door's own budget.
   *
   * Keyed on the device header rather than the client address, because the office's two readers sit
   * behind one switch and one NAT: an address-based counter would let a busy entrance spend the exit's
   * allowance, and then lock the whole building out of its own gates. A request with no usable header
   * still gets counted, on its address.
   *
   * The trade-off is stated rather than hidden: a caller that rotates made-up ids widens its own budget,
   * since every id is a bucket. That is acceptable here and not everywhere, because the request it buys
   * is one indexed read and a refusal - no write, no card resolved, no event kept. What the counter is
   * for is a real door whose key leaked being guessed at, and one door being flooded by its own queue.
   */
  const scanLimiter = rateLimit({
    windowMs: scanWindowMs,
    limit: deps.scanAttemptsPerWindow ?? 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (request) => {
      const claimed = request.header(DEVICE_ID_HEADER);
      const address = ipKeyGenerator(request.ip ?? 'unknown-address');
      return claimed ? `${address}|${claimed}` : address;
    },
    message: {
      error: {
        code: ERROR_CODES.tooManyRequests,
        message: 'Too many scans from this reader in the last minute. Slow down.',
      },
    },
  });

  router.post('/campus/scans', scanLimiter, async (request, response) => {
    const body = parseBody(request, campusScanSchema);
    const result = await service.scan(
      request.header(DEVICE_ID_HEADER),
      request.header(DEVICE_KEY_HEADER),
      body.uid,
    );

    response.json(result);
  });

  router.get('/campus/events', authenticate, requireRole('admin'), async (request, response) => {
    response.json(
      await service.feed(requireActor(request), parseQuery(request, campusEventListQuerySchema)),
    );
  });

  // The same two middleware as the wall, for the same reason: this is the wall's data with names on it,
  // and it is read to be printed. The service repeats the role check because a route list is a habit.
  router.get('/campus/timeline', authenticate, requireRole('admin'), async (request, response) => {
    response.json(
      await service.timeline(requireActor(request), parseQuery(request, campusTimelineQuerySchema)),
    );
  });

  // The third door shape: a student, their own rows, and no identifier in the query string at all.
  // `resolveStudentScope` fails a login that has no roster row before the handler runs, so the
  // `studentId` the service reads is one this middleware proved rather than one the caller offered.
  router.get(
    '/campus/my-log',
    authenticate,
    requireRole('student'),
    resolveStudentScope(resolveStudentIdOfUser),
    async (request, response) => {
      response.json(
        await service.myLog(requireActor(request), parseQuery(request, campusOwnLogQuerySchema)),
      );
    },
  );

  return router;
}
