import { Router } from 'express';

import { healthRouter } from './routes/health.js';
import { notReadyHandler } from '../http/errors.js';
import { env } from '../config/env.js';
import { createAuthRouter } from '../modules/auth/routes.js';
import { createApplicationsRouter } from '../modules/applications/routes.js';
import { createCampusRouter } from '../modules/campus/routes.js';
import { createDashboardRouter } from '../modules/dashboard/routes.js';
import { createDocumentsRouter } from '../modules/documents/routes.js';
import { createIdRecordsRouter } from '../modules/id-records/routes.js';
import { createReplacementsRouter } from '../modules/replacements/routes.js';
import { createReviewRouter } from '../modules/review/routes.js';
import { createRfidRouter } from '../modules/rfid/routes.js';
import { createStudentsRouter } from '../modules/students/routes.js';
import { createVisitorsRouter } from '../modules/visitors/routes.js';
import type { AuthService } from '../modules/auth/service.js';
import type { ApplicationsService } from '../modules/applications/service.js';
import type { CampusService } from '../modules/campus/service.js';
import type { DashboardService } from '../modules/dashboard/service.js';
import type { DocumentsService } from '../modules/documents/service.js';
import type { IdRecordsService } from '../modules/id-records/service.js';
import type { ReplacementService } from '../modules/replacements/service.js';
import type { ReviewService } from '../modules/review/service.js';
import type { RfidService } from '../modules/rfid/service.js';
import type { StudentsService } from '../modules/students/service.js';
import type { VisitorsService } from '../modules/visitors/service.js';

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
  readonly replacements: ReplacementService;
  readonly idRecords: IdRecordsService;
  readonly dashboard: DashboardService;
  readonly rfid: RfidService;
  readonly campus: CampusService;
  readonly visitors: VisitorsService;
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
    router.use('/replacement-requests', notReadyHandler('Replacement requests'));
    // The card surface spans two prefixes - the office's `/id-records` and the student's `/me` - and
    // neither is reached by the `/applications` handler above, so each answers for itself.
    router.use('/id-records', notReadyHandler('ID records'));
    router.use('/me', notReadyHandler('Your ID record'));
    router.use('/dashboard', notReadyHandler('Dashboard statistics'));
    // The RFID register spans two prefixes of its own, both office-only.
    router.use('/rfid-cards', notReadyHandler('RFID cards'));
    router.use('/rfid-assignments', notReadyHandler('RFID assignments'));
    // One prefix carries both halves of the gate: the door's `/campus/scans`, which answers to a
    // device credential rather than a token, and the office's `/campus/events`.
    router.use('/campus', notReadyHandler('Campus monitoring'));
    // The book is the other half of the gate's story: the desk writes the visit, the door reads it. One
    // prefix, and no student route on it.
    router.use('/visitors', notReadyHandler('The visitor book'));
    return router;
  }

  // The refresh cookie is path-scoped to /api/v1/auth, so this mount point is part of
  // the cookie's definition - moving it must move REFRESH_COOKIE_PATH with it.
  router.use(
    '/auth',
    createAuthRouter({
      service: deps.auth,
      loginAttemptsPerWindow: env.LOGIN_ATTEMPTS_PER_WINDOW,
      totpVerifyAttemptsPerWindow: env.TOTP_VERIFY_ATTEMPTS_PER_WINDOW,
    }),
  );
  router.use('/', createStudentsRouter(deps.students));

  const resolveStudentIdOfUser = deps.students.studentIdOfUser;
  router.use('/', createApplicationsRouter({ service: deps.applications, resolveStudentIdOfUser }));
  router.use('/', createDocumentsRouter({ service: deps.documents, resolveStudentIdOfUser }));
  router.use('/', createReviewRouter({ service: deps.review }));
  router.use('/', createReplacementsRouter({ service: deps.replacements, resolveStudentIdOfUser }));
  router.use('/', createIdRecordsRouter({ service: deps.idRecords, resolveStudentIdOfUser }));
  router.use('/', createDashboardRouter({ service: deps.dashboard }));
  router.use('/', createRfidRouter({ service: deps.rfid }));
  router.use(
    '/',
    createCampusRouter({
      service: deps.campus,
      scanAttemptsPerWindow: env.CAMPUS_SCAN_ATTEMPTS_PER_WINDOW,
      resolveStudentIdOfUser,
    }),
  );
  router.use('/', createVisitorsRouter({ service: deps.visitors }));

  return router;
}
