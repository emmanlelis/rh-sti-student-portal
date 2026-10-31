import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { UserRole } from '@rh-sti/shared';

import { forbidden } from '../http/errors.js';
import { requirePrincipal } from '../http/request-context.js';

/**
 * Role gate. Run after `authenticate`.
 *
 * This is the only authorisation check the API trusts for role, because the role is
 * read from a verified token and never from a client-supplied field or route
 * parameter. Requirement 17 - "students must only be able to access their own
 * records" - is completed by the ownership check that sits beside this one.
 */
export function requireRole(...roles: readonly UserRole[]): RequestHandler {
  return (request: Request, _response: Response, next: NextFunction): void => {
    const principal = requirePrincipal(request);

    if (!roles.includes(principal.role)) {
      next(forbidden('Your role is not allowed to perform this action.'));
      return;
    }

    next();
  };
}
