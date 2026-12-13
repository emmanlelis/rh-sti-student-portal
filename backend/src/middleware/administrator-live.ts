import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { AccessTokenError, verifyAccessToken } from '../modules/auth/access-token.js';
import { ERROR_CODES, unauthorized } from '../http/errors.js';
import { readBearerToken } from './authenticate.js';

/**
 * Refuses a request whose administrator account has been shut off since its token was signed.
 *
 * An access token is a self-contained claim, valid until it expires, and nothing in
 * `authenticate` consults the database - by design, since that is what lets any node answer a request
 * without a round trip. That is fine for a student and not fine for the office: an administrator who has
 * been disabled by a colleague keeps the run-key of the building for the rest of the token's lifetime,
 * which is fifteen minutes of approvals, password resets and card releases that the school has already
 * decided to stop. Revoking the refresh sessions cuts the *next* token, not this one.
 *
 * So this gate re-reads the account, and it does it for every administrator request rather than only for
 * the accounts surface, because the power being withdrawn is the role, not one screen. A student's
 * request never reaches a query: the role comes out of the verified token, and only `admin` continues.
 *
 * Three things follow from the way it is written:
 *
 * - It answers 401 with `ACCOUNT_DISABLED`, the same refusal sign-in and refresh give for the same fact,
 *   so one client branch covers all three. Not 403: the caller is not permission denied for one action,
 *   the credential itself has stopped meaning anything.
 * - A token it cannot read is not this gate's business. It passes, and the route's own `authenticate`
 *   produces the 401 with the code that describes *why* (expired, or not valid). Turning a bad signature
 *   into an account statement here would be a second, weaker version of a check that already exists.
 * - If the read fails, the request fails. A gate that lets an administrator through because the database
 *   could not be asked is a gate with a hole sized exactly like an outage.
 */
export type AdministratorLiveness = (userId: string) => Promise<boolean>;

export function requireLiveAdministrator(isLive: AdministratorLiveness): RequestHandler {
  return async (request: Request, _response: Response, next: NextFunction) => {
    const token = readBearerToken(request);
    if (!token) {
      next();
      return;
    }

    let administratorId: string;
    try {
      const principal = await verifyAccessToken(token);
      if (principal.role !== 'admin') {
        next();
        return;
      }
      administratorId = principal.subject;
    } catch (error) {
      if (error instanceof AccessTokenError) {
        next();
        return;
      }
      next(error);
      return;
    }

    try {
      if (await isLive(administratorId)) {
        next();
        return;
      }
      next(
        unauthorized(
          ERROR_CODES.accountDisabled,
          'This administrator account is no longer active.',
        ),
      );
    } catch (error) {
      next(error);
    }
  };
}
