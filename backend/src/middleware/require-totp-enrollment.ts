import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { AccessTokenError, verifyAccessToken } from '../modules/auth/access-token.js';
import { ERROR_CODES, forbidden } from '../http/errors.js';
import { readBearerToken } from './authenticate.js';

/**
 * Refuses an administrator who has bound no authenticator, on the deployment that requires one.
 *
 * The hosted admin portal is reachable from the internet, and on that surface a password is a single factor
 * standing between anybody and the review queue, the card register and the office's own accounts. The
 * per-account rule already in force - a code is demanded at sign-in when a device is bound - protects the
 * office that enrolled; it says nothing about the one that did not. So a deployment can make the enrollment
 * a condition of the work rather than a choice: `ADMIN_TOTP_REQUIRED` installs this gate, and an account with
 * nothing bound gets its token refused for every administrator operation.
 *
 * It sits beside `requireLiveAdministrator` rather than inside it, because the two answer different questions
 * about different things. One asks whether the account still permits the access it already holds; this asks
 * whether the account is protected well enough for *this deployment*. A student's request reaches neither
 * query, and a deployment that leaves the flag off reaches neither line of this file.
 *
 * Four things follow from the way it is written:
 *
 * - It answers 403 with {@link ERROR_CODES.totpEnrollmentRequired}, not 401. The credential is good: the
 *   password was proven, the token is signed and the account is live. 401 tells a client to sign in again,
 *   which returns an account still missing its device, and the client's own recovery path would burn a
 *   session that is working. 403 names a missing permission the caller can go and get.
 * - The paths that survive the refusal are exempt. Enrollment is the one piece of administrator work a
 *   locked-out office has to be able to do, so a gate that blocked `/auth/totp/setup` would be a door with the
 *   key inside the room. `/auth/me` is exempt because that is where the interface learns the rule applies to
 *   it, and signing out is exempt for the obvious reason: a refusal should never cost a caller the ability to
 *   end their own session. The two password writes that stay open are `change-password`, which is not an
 *   administrator operation at all - every role has it, and it demands the current secret, so it is how an
 *   owner who suspects a leak settles it before binding a device. `/admin/reset-password` is deliberately
 *   *not* on this list: it rewrites an administrator credential without the old one and revokes every session
 *   in the deployment, which is the most destructive write on the surface and squarely an administrator
 *   operation. On an enforced portal it is reachable only from a bound account.
 * - A request with no bearer token is not this gate's business, and costs it nothing: the gate kiosks, the
 *   door's device-key taps, the refresh cookie and the credential endpoints arrive untokenised.
 * - A token it cannot read passes, and the route's own `authenticate` produces the 401 that says why - the
 *   same division `requireLiveAdministrator` draws. If the read fails, the request fails: a gate that admits
 *   an administrator because the database could not be asked has a hole exactly the size of an outage.
 */
export type AdministratorEnrollment = (userId: string) => Promise<boolean>;

/** The requests an unbound administrator is allowed to make, relative to the API root. */
const ENROLLMENT_AND_SELF_SERVICE_PATHS: ReadonlySet<string> = new Set([
  '/auth/me',
  '/auth/logout',
  '/auth/change-password',
  '/auth/totp/setup',
  '/auth/totp/enable',
  '/auth/totp/disable',
]);

export function isTotpEnrollmentPath(path: string): boolean {
  const withoutTrailingSlash = path.length > 1 ? path.replace(/\/+$/u, '') : path;

  return ENROLLMENT_AND_SELF_SERVICE_PATHS.has(withoutTrailingSlash);
}

export type TotpEnforcementRules = {
  /** `false` is the development and student-portal answer, and asks nothing of any request. */
  readonly enabled: boolean;
  readonly enrolled: AdministratorEnrollment;
};

export function requireTotpEnrollment(rules: TotpEnforcementRules): RequestHandler {
  return async (request: Request, _response: Response, next: NextFunction) => {
    if (!rules.enabled) {
      next();
      return;
    }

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

    if (isTotpEnrollmentPath(request.path)) {
      next();
      return;
    }

    try {
      if (await rules.enrolled(administratorId)) {
        next();
        return;
      }
      next(
        forbidden(
          'Bind an authenticator to this administrator account before using it here.',
          ERROR_CODES.totpEnrollmentRequired,
        ),
      );
    } catch (error) {
      next(error);
    }
  };
}
