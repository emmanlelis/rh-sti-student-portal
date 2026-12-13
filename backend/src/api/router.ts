import { Router } from 'express';

import { healthRouter } from './routes/health.js';
import { notReadyHandler } from '../http/errors.js';
import { adminManagementEnabled, adminTotpRequired, env } from '../config/env.js';
import { createAdminsRouter } from '../modules/admins/routes.js';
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
import { requireLiveAdministrator } from '../middleware/administrator-live.js';
import { requireTotpEnrollment } from '../middleware/require-totp-enrollment.js';
import type { AdminAccountsService } from '../modules/admins/service.js';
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
 *
 * One surface is the exception: `/admins` is mounted only when `ADMIN_MANAGEMENT_ENABLED` is on, so the
 * public student portal answers an ordinary 404 for it whether or not a database is configured. The
 * absence is a deployment fact rather than a degraded feature, and a 503 there would advertise a door
 * the school has no intention of opening on the public edge.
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
  readonly adminAccounts: AdminAccountsService;
};

export type ApiRouterOptions = {
  /** Defaults to `ADMIN_MANAGEMENT_ENABLED`; a test names it to prove both mount states without env edits. */
  readonly adminManagementEnabled?: boolean;
  /**
   * Defaults to `ADMIN_TOTP_REQUIRED`, and decides both halves of the rule at once: whether an unbound
   * administrator's requests are refused, and whether `/auth/me` tells the interface they will be.
   */
  readonly adminTotpRequired?: boolean;
};

export function createApiRouter(
  deps: ApiDependencies | null,
  options: ApiRouterOptions = {},
): Router {
  const router = Router();
  const adminsSurfaceMounted = options.adminManagementEnabled ?? adminManagementEnabled;
  const totpEnforced = options.adminTotpRequired ?? adminTotpRequired;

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
    // Only when the deployment says it manages office accounts at all; otherwise the prefix is not
    // mounted and the request meets the app's 404, which is the honest answer on the public portal.
    if (adminsSurfaceMounted) {
      router.use('/admins', notReadyHandler('Administrator accounts'));
    }
    return router;
  }

  /**
   * The administrator's access token is re-checked against the account on every request.
   *
   * Mounted here and not per-route because the power a shutdown withdraws is the role, which reaches
   * approvals and password resets and card releases as much as it reaches the accounts screen. A student's
   * request costs nothing: the role comes from the verified token, and only `admin` continues to the read.
   */
  router.use(requireLiveAdministrator(deps.auth.administratorIsLive));

  /**
   * On the enforced deployment, an administrator with no authenticator bound gets a refusal for everything
   * except the paths that could bind one.
   *
   * Mounted here, under the live-account gate and above every router, because the rule is about the deployment
   * rather than the feature: the review queue, the card register, the gate log and the visitor book are all
   * administrator surfaces, and a list of prefixes to protect is a list somebody has to remember to extend. The
   * cost is one read per administrator request - and only on the deployment that turns it on, only for a token
   * whose role is already `admin`, and only for a path that is not the enrollment flow.
   */
  router.use(
    requireTotpEnrollment({
      enabled: totpEnforced,
      enrolled: deps.auth.administratorHasAuthenticator,
    }),
  );

  // The refresh cookie is path-scoped to /api/v1/auth, so this mount point is part of
  // the cookie's definition - moving it must move REFRESH_COOKIE_PATH with it.
  router.use(
    '/auth',
    createAuthRouter({
      service: deps.auth,
      loginAttemptsPerWindow: env.LOGIN_ATTEMPTS_PER_WINDOW,
      totpVerifyAttemptsPerWindow: env.TOTP_VERIFY_ATTEMPTS_PER_WINDOW,
      adminTotpRequired: totpEnforced,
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

  if (adminsSurfaceMounted) {
    router.use(
      '/',
      createAdminsRouter({
        service: deps.adminAccounts,
        // The same fifteen-minute credential budget sign-in spends: both throttle what one address may
        // ask of the office's own accounts, and a second number to configure would be a second knob
        // nobody can say a different answer for.
        createAttemptsPerWindow: env.LOGIN_ATTEMPTS_PER_WINDOW,
      }),
    );
  }

  return router;
}
