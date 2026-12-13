import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { AccessTokenError, verifyAccessToken } from '../modules/auth/access-token.js';
import { ERROR_CODES, unauthorized } from '../http/errors.js';
import { setPrincipal } from '../http/request-context.js';

/** Exported for `administrator-live.ts`, which has to read the same header before any route runs. */
export function readBearerToken(request: Request): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;

  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token.trim() || null;
}

/**
 * Verifies the access token and stores the principal on the request context.
 *
 * The token is a bearer value in a header rather than a cookie, which is what makes
 * the rest of the API immune to CSRF: a cross-site form or fetch cannot attach an
 * `Authorization` header, so nothing is sent on the user's behalf by accident. Only
 * the refresh cookie is ambient, and it is `SameSite=Strict` and path-scoped to
 * `/api/v1/auth`.
 */
export const authenticate: RequestHandler = async (
  request: Request,
  _response: Response,
  next: NextFunction,
) => {
  const token = readBearerToken(request);
  if (!token) {
    next(unauthorized(ERROR_CODES.unauthorized, 'A bearer token is required.'));
    return;
  }

  try {
    setPrincipal(request, await verifyAccessToken(token));
    next();
  } catch (error) {
    if (error instanceof AccessTokenError && error.reason === 'expired') {
      next(unauthorized(ERROR_CODES.tokenExpired, error.message));
      return;
    }
    next(unauthorized(ERROR_CODES.unauthorized, 'Access token is not valid.'));
  }
};
