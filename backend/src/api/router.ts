import { Router } from 'express';

import { healthRouter } from './routes/health.js';
import { notReadyHandler } from '../http/errors.js';
import { env } from '../config/env.js';
import { createAuthRouter } from '../modules/auth/routes.js';
import { createApplicationsRouter } from '../modules/applications/routes.js';
import { createDocumentsRouter } from '../modules/documents/routes.js';
import { createReviewRouter } from '../modules/review/routes.js';
import { createStudentsRouter } from '../modules/students/routes.js';
import type { AuthService } from '../modules/auth/service.js';
import type { ApplicationsService } from '../modules/applications/service.js';
import type { DocumentsService } from '../modules/documents/service.js';
import type { ReviewService } from '../modules/review/service.js';
import type { StudentsService } from '../modules/students/service.js';

/**
 * Versioned API surface.
 *
 * Every later module registers here (applications, documents, id-records, rfid,
 * replacements, notifications, dashboard, audit) so the prefix, CORS and error handling
 * are configured exactly once.
 *
 * `null` dependencies mean no database is configured. The routes are still mounted, but
 * answer 503 instead of 404, because "this feature does not exist" and "this feature
 * cannot reach its data" are different facts and the operator needs the second one.
 */
export type ApiDependencies = {
  readonly auth: AuthService;
  readonly students: StudentsService;
  readonly applications: ApplicationsService;
  readonly documents: DocumentsService;
  readonly review: ReviewService;
};

export function createApiRouter(deps: ApiDependencies | null): Router {
  const router = Router();

  // Infrastructure probes are mounted with the API because the bare `/health` alias
  // exists for container supervisors that do not know the version prefix.
  router.use('/health', healthRouter);

  if (!deps) {
    router.use('/auth', notReadyHandler('Sign-in'));
    router.use('/students', notReadyHandler('Student records'));
    router.use('/applications', notReadyHandler('ID applications'));
    router.use('/documents', notReadyHandler('Uploaded photos and signatures'));
    // The decision route is mounted under /applications, which already answers 503 above;
    // /review is a separate prefix and needs its own.
    router.use('/review', notReadyHandler('Application review'));
    return router;
  }

  // The refresh cookie is path-scoped to /api/v1/auth, so this mount point is part of
  // the cookie's definition - moving it must move REFRESH_COOKIE_PATH with it.
  router.use(
    '/auth',
    createAuthRouter({ service: deps.auth, loginAttemptsPerWindow: env.LOGIN_ATTEMPTS_PER_WINDOW }),
  );
  router.use('/', createStudentsRouter(deps.students));

  const resolveStudentIdOfUser = deps.students.studentIdOfUser;
  router.use('/', createApplicationsRouter({ service: deps.applications, resolveStudentIdOfUser }));
  router.use('/', createDocumentsRouter({ service: deps.documents, resolveStudentIdOfUser }));
  router.use('/', createReviewRouter({ service: deps.review }));

  return router;
}
