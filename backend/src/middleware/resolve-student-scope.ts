import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { forbidden } from '../http/errors.js';
import { requirePrincipal, requestContextOf } from '../http/request-context.js';

/**
 * Resolves the caller's own student row once, for every route that scopes by ownership.
 *
 * The application and document routes are addressed by their own ids (`/documents/…`), not
 * by a student id in the path, so `requireStudentRecordAccess` cannot help: there is
 * nothing in the URL to compare against. This middleware puts the comparison value on the
 * request context instead, and the services then check it against the row they loaded.
 *
 * A student whose login is not linked to a record is refused here rather than downstream,
 * because every later branch would otherwise have to re-ask "what should an unlinked
 * account be allowed to see?".
 */
export function resolveStudentScope(
  resolveStudentIdOfUser: (userId: string) => Promise<string | null>,
): RequestHandler {
  return async (request: Request, _response: Response, next: NextFunction) => {
    try {
      const principal = requirePrincipal(request);

      if (principal.role === 'admin') {
        next();
        return;
      }

      const studentId = await resolveStudentIdOfUser(principal.subject);
      if (!studentId) {
        next(forbidden('This login is not linked to a student record yet.'));
        return;
      }

      requestContextOf(request).studentId = studentId;
      next();
    } catch (error) {
      next(error);
    }
  };
}
