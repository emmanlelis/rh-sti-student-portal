import type { ApiDependencies } from './api/router.js';
import { getKnex, isDatabaseConfigured } from './db/connection.js';
import { createApplicationsRepository } from './modules/applications/repository.js';
import { createApplicationsService } from './modules/applications/service.js';
import { createAdminAccountsService } from './modules/admins/service.js';
import { createAuthRepository } from './modules/auth/repository.js';
import { createAuthService } from './modules/auth/service.js';
import { createCampusRepository } from './modules/campus/repository.js';
import { createCampusService } from './modules/campus/service.js';
import { createDashboardRepository } from './modules/dashboard/repository.js';
import { createDashboardService } from './modules/dashboard/service.js';
import { createDocumentsRepository } from './modules/documents/repository.js';
import { createDocumentsService } from './modules/documents/service.js';
import { createIdRecordsRepository } from './modules/id-records/repository.js';
import { createIdRecordsService } from './modules/id-records/service.js';
import { createReplacementsRepository } from './modules/replacements/repository.js';
import { createReplacementService } from './modules/replacements/service.js';
import { createRfidRepository } from './modules/rfid/repository.js';
import { createRfidService } from './modules/rfid/service.js';
import { createStatusHistoryRepository } from './modules/review/history.js';
import { createReviewRepository } from './modules/review/repository.js';
import { createReviewService } from './modules/review/service.js';
import { createStudentsRepository } from './modules/students/repository.js';
import { createStudentsService } from './modules/students/service.js';
import { createAdministratorAccountStore } from './modules/users/admin-accounts.js';
import { createVisitorsRepository } from './modules/visitors/repository.js';
import { createVisitorsService } from './modules/visitors/service.js';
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

  // One provider instance for every service that touches stored bytes. The local-disk provider
  // holds no state, but sharing it keeps the swap to a bucket in one place and makes the
  // replacement copies and the uploads read and write through the same object.
  const storage = createStorageProvider();

  const studentsService = createStudentsService({ repository: studentsRepository, storage });

  const documents = createDocumentsService({
    repository: documentsRepository,
    applications: applicationsRepository,
    storage,
  });

  const applications = createApplicationsService({
    repository: applicationsRepository,
    documents,
    students: studentsRepository,
    history: statusHistory,
    storage,
  });

  const review = createReviewService({
    queue: createReviewRepository(db),
    applications: applicationsRepository,
    applicationsService: applications,
  });

  const replacements = createReplacementService({
    repository: createReplacementsRepository(db),
    storage,
    applicationsService: applications,
  });

  // The card module reads three tables at once and writes one of them, so it takes only a
  // repository: the owner, the printed number and the eligibility are all re-read from the
  // application and the roster row inside its own transaction. Nothing here depends on the
  // applications *service*, which is what keeps the graph one-way.
  const idRecords = createIdRecordsService({ repository: createIdRecordsRepository(db) });

  // Statistics and badges are built differently on purpose. The tiles are grouped counts over four
  // tables, which no other module owns, so that read has a repository of its own. The badges are five
  // questions the workflow screens already answer, so this takes those screens' services and keeps only
  // their totals - a badge written as its own COUNT would be a second predicate free to drift from the
  // list it claims to count.
  const dashboard = createDashboardService({
    repository: createDashboardRepository(db),
    queues: { students: studentsService, review, idRecords },
  });

  // The RFID register is independent of the card module by ruling: it reads the roster and account
  // rows for eligibility inside its own transactions and never touches `id_records`, so like the
  // two modules above it takes only a repository.
  const rfid = createRfidService({ repository: createRfidRepository(db) });

  // The gate reads the register and appends to its own ledger; it never writes `rfid_cards` or
  // `rfid_assignments`, which is why it needs no service from another module to answer a tap.
  const campus = createCampusService({ repository: createCampusRepository(db) });

  // The visitor book is the other half of the same plastic: it locks a card to read its stock status and
  // writes only `visitors`, so like the gate it takes a repository rather than the register's service.
  const visitors = createVisitorsService({ repository: createVisitorsRepository(db) });

  return {
    auth: createAuthService({ repository: createAuthRepository(db) }),
    students: studentsService,
    applications,
    documents,
    review,
    replacements,
    idRecords,
    dashboard,
    rfid,
    campus,
    visitors,
    // The office's own accounts are written through the same module the provisioning commands use, so
    // the guards - not the caller - decide what an administrator is. Built here even for a deployment
    // that leaves `ADMIN_MANAGEMENT_ENABLED` off, because it is the router that declines to mount it,
    // and a service nobody can reach costs nothing.
    adminAccounts: createAdminAccountsService({
      store: createAdministratorAccountStore(db),
    }),
  };
}
