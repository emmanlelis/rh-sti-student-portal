import type { ApiDependencies } from './api/router.js';
import { getKnex, isDatabaseConfigured } from './db/connection.js';
import { createApplicationsRepository } from './modules/applications/repository.js';
import { createApplicationsService } from './modules/applications/service.js';
import { createAuthRepository } from './modules/auth/repository.js';
import { createAuthService } from './modules/auth/service.js';
import { createDocumentsRepository } from './modules/documents/repository.js';
import { createDocumentsService } from './modules/documents/service.js';
import { createStatusHistoryRepository } from './modules/review/history.js';
import { createReviewRepository } from './modules/review/repository.js';
import { createReviewService } from './modules/review/service.js';
import { createStudentsRepository } from './modules/students/repository.js';
import { createStudentsService } from './modules/students/service.js';
import { createStorageProvider } from './services/storage/index.js';

/**
 * The single place that reads `DATABASE_URL` and decides whether the data-backed
 * routes can exist at all.
 *
 * `app.ts` and the tests build an app; this builds a running server. Keeping the
 * wiring in one function means a test can hand `createApp()` an in-memory fake and
 * never touch the pool, and the production graph has exactly one construction path.
 *
 * `getKnex()` opens no connection until its first query, so calling it here is safe
 * even on a machine where PostgreSQL is installed but not yet running - /health still
 * answers, and /health/ready reports the real state.
 *
 * The services are wired through the narrow ports each one declares (a documents
 * service gets `ApplicationLookup`, an applications service gets `CurrentDocuments`),
 * which is also what lets the applications and documents modules depend on each other
 * without a construction cycle: repositories are built first and satisfy both sides.
 */
export function createDependencies(): ApiDependencies | null {
  if (!isDatabaseConfigured()) return null;

  const db = getKnex();
  const studentsRepository = createStudentsRepository(db);

  const applicationsRepository = createApplicationsRepository(db);
  const documentsRepository = createDocumentsRepository(db);
  const statusHistory = createStatusHistoryRepository(db);

  const documents = createDocumentsService({
    repository: documentsRepository,
    applications: applicationsRepository,
    storage: createStorageProvider(),
  });

  const applications = createApplicationsService({
    repository: applicationsRepository,
    documents,
    students: studentsRepository,
    history: statusHistory,
  });

  const review = createReviewService({
    queue: createReviewRepository(db),
    applications: applicationsRepository,
    applicationsService: applications,
  });

  return {
    auth: createAuthService({ repository: createAuthRepository(db) }),
    students: createStudentsService(studentsRepository),
    applications,
    documents,
    review,
  };
}
