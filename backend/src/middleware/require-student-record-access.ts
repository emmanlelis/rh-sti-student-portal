import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { forbidden } from '../http/errors.js';
import { requirePrincipal, requestContextOf } from '../http/request-context.js';

/**
 * Ownership gate for `/students/:studentId`.
 *
 * Requirement 17 asks for two different things at once - an administrator may read any
 * record, a student may read only their own - and a route cannot tell which caller it
 * has from a path alone. So the check reads the role out of the verified token and, for
 * a student, resolves their own student row and compares ids.
 *
 * A student who asks for somebody else's record gets 403, not 404: "that id does not
 * exist" is a fact about the roster, and the roster is what this check protects.
 */
export function requireStudentRecordAccess(
  resolveStudentIdOfUser: (userId: string) => Promise<string | null>,
): RequestHandler {
  return async (request: Request, _response: Response, next: NextFunction) => {
    try {
      const principal = requirePrincipal(request);

      if (principal.role === 'admin') {
        next();
        return;
      }

      const requestedId = request.params.studentId;
      const ownId = await resolveStudentIdOfUser(principal.subject);

      if (!ownId || !requestedId || requestedId !== ownId) {
        next(forbidden('You may only access your own student record.'));
        return;
      }

      requestContextOf(request).studentId = ownId;
      next();
    } catch (error) {
      next(error);
    }
  };
}
