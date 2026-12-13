import { Router } from 'express';
import rateLimit from 'express-rate-limit';

import { ERROR_CODES } from '../../http/errors.js';
import { requireActor } from '../../http/request-context.js';
import { parseBody, parseParams } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import {
  administratorCreateSchema,
  administratorIdParamSchema,
  administratorStatusUpdateSchema,
} from './schemas.js';
import type { AdminAccountsService } from './service.js';

/**
 * The office's own accounts, managed from inside the office.
 *
 * Three routes, all of them nameable only by somebody who is already an administrator: the list the
 * screen renders, the colleague it adds, and the switch that shuts a colleague off or puts them back.
 * What is deliberately absent is any way to reach a *student* row from here - the write path refuses a
 * target whose role is not `admin`, so this surface cannot be used to promote or punish anybody outside
 * the office - and any way to sign in as the new account. The password a creation carries is set for
 * somebody else to use, and a response that returned a session would be a token for an account the
 * caller has not proven they control.
 *
 * The whole router is mounted conditionally by `createApiRouter`, on `ADMIN_MANAGEMENT_ENABLED`. That
 * flag, not a check inside these handlers, is what keeps the public student portal from answering
 * `POST /admins` at all.
 */

export type AdminsRouterOptions = {
  readonly service: AdminAccountsService;
  /** Set high in tests; the default bounds how many accounts one address can seed per window. */
  readonly createAttemptsPerWindow?: number;
};

export function createAdminsRouter(options: AdminsRouterOptions): Router {
  const { service } = options;
  const router = Router();

  /**
   * A ceiling on account creation, on the same fifteen-minute clock sign-in keeps.
   *
   * Not because adding an administrator is a guess - it is not, it needs a valid token first - but
   * because a stolen administrator token should have to buy one account per window rather than a
   * roster of them. The route sits behind `authenticate`, so an attacker without a credential never
   * reaches the counter at all, and an honest office provisioning a term's worth of registrars is
   * nowhere near ten.
   */
  const creationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: options.createAttemptsPerWindow ?? 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      error: {
        code: ERROR_CODES.tooManyRequests,
        message: 'Too many attempts. Wait before trying again.',
      },
    },
  });

  router.get('/admins', authenticate, requireRole('admin'), async (request, response) => {
    response.json(await service.list(requireActor(request)));
  });

  /**
   * Add an administrator.
   *
   * 201 with the row that now exists and nothing else: no token, no cookie, no echo of the password.
   * The two refusals are both conflicts - the request was well-formed and the database is what said no -
   * and the client switches on the code, not the sentence, to tell "that address belongs to somebody"
   * apart from "this deployment has no administrator yet".
   */
  router.post(
    '/admins',
    authenticate,
    requireRole('admin'),
    creationLimiter,
    async (request, response) => {
      const form = parseBody(request, administratorCreateSchema);

      response.status(201).json({ admin: await service.create(requireActor(request), form) });
    },
  );

  /**
   * Deactivate or restore, in the one request that says which.
   *
   * `PATCH` on a `/status` segment, matching the shape the student account surface already uses for the
   * same act: the body carries a single status word rather than a boolean plus a lock, because the two
   * statements can disagree and the mechanism that sets one is the mechanism that must not be asked to
   * keep them in step. A restatement answers 200 with `changed: false` rather than 409, so the screen can
   * read the current row out of the answer it already has.
   *
   * Deactivation revokes the target's refresh sessions inside the same transaction that writes the flag
   * (`setAdministratorAccess`), and the access token is refused at the door by `requireLiveAdministrator`
   * - so this one call closes both halves of the target's access, not just the half that outlives the
   * token it already holds.
   */
  router.patch(
    '/admins/:adminId/status',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { adminId } = parseParams(request, administratorIdParamSchema);
      const body = parseBody(request, administratorStatusUpdateSchema);

      response.json(await service.setStatus(requireActor(request), adminId, body.status));
    },
  );

  return router;
}
