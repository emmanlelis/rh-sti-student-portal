import type { Express } from 'express';
import request from 'supertest';

import { createApp } from '../../src/app.js';
import { createApplicationsService } from '../../src/modules/applications/service.js';
import { hashPassword } from '../../src/modules/auth/password.js';
import { createAuthService } from '../../src/modules/auth/service.js';
import { createCampusService } from '../../src/modules/campus/service.js';
import { createDashboardService } from '../../src/modules/dashboard/service.js';
import { createDocumentsService } from '../../src/modules/documents/service.js';
import { createIdRecordsService } from '../../src/modules/id-records/service.js';
import { createReplacementService } from '../../src/modules/replacements/service.js';
import { createReviewService } from '../../src/modules/review/service.js';
import { createRfidService } from '../../src/modules/rfid/service.js';
import { createStudentsService } from '../../src/modules/students/service.js';
import { createVisitorsService } from '../../src/modules/visitors/service.js';
import { FakeApplicationsRepository } from './fake-applications-repository.js';
import { FakeCampusRepository } from './fake-campus-repository.js';
import { FakeDashboardRepository } from './fake-dashboard-repository.js';
import { FakeDocumentsRepository } from './fake-documents-repository.js';
import { FakeIdRecordsRepository } from './fake-id-records-repository.js';
import { FakeReplacementsRepository } from './fake-replacements-repository.js';
import { FakeReviewRepository } from './fake-review-repository.js';
import { FakeRfidRepository } from './fake-rfid-repository.js';
import { FakeStorageProvider } from './fake-storage.js';
import { FakeVisitorsRepository } from './fake-visitors-repository.js';
import { FakeAuthRepository, studentRow, userRow } from './fake-auth-repository.js';

/**
 * The assembled API on in-memory fakes.
 *
 * Phase 2 added two services that every route needs, so no HTTP test can build a partial
 * app any more. This is the one place that knows how to stand the whole graph up without
 * a database; a test that needs a particular state sets it on the returned fakes.
 */

export const TEST_PASSWORD = 'correct horse battery staple';

export type TestPeople = {
  readonly juan: { id: string; email: string; studentId: string; number: string };
  readonly maria: { id: string; email: string; studentId: string; number: string };
  readonly admin: { id: string; email: string };
};

export const people: TestPeople = {
  juan: {
    id: '0f8fad5b-d9cb-469f-a165-70867728950e',
    email: 'juan@rh-sti.edu.ph',
    studentId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    number: '2026-00001',
  },
  maria: {
    id: '5d1f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13',
    email: 'maria@rh-sti.edu.ph',
    studentId: '3f7b8c9d-1e2a-4b5c-8d7e-6f0a1b2c3d4e',
    number: '2026-00002',
  },
  admin: { id: '9a8b7c6d-5e4f-4a3b-8c7d-6e5f4a3b2c1d', email: 'registrar@rh-sti.edu.ph' },
};

export type TestApp = {
  readonly app: Express;
  readonly auth: FakeAuthRepository;
  readonly applications: FakeApplicationsRepository;
  readonly documents: FakeDocumentsRepository;
  readonly reviewQueue: FakeReviewRepository;
  readonly replacements: FakeReplacementsRepository;
  readonly idRecords: FakeIdRecordsRepository;
  readonly dashboard: FakeDashboardRepository;
  readonly rfid: FakeRfidRepository;
  readonly campus: FakeCampusRepository;
  readonly visitors: FakeVisitorsRepository;
  readonly storage: FakeStorageProvider;
};

/**
 * `passwordHash` has to be a real argon2 digest for the log-in helpers, and hashing is
 * deliberately slow - so the caller hashes once and passes the result in.
 */
export function makeTestApp(passwordHash: string): TestApp {
  const auth = new FakeAuthRepository();
  // Built before the applications fake because a draft creation reads the roster for the name it
  // snapshots, and the fake needs the same view of `students` the app runs on.
  const studentsRepository = auth.asStudentsRepository();
  const applications = new FakeApplicationsRepository(studentsRepository);
  const documents = new FakeDocumentsRepository();
  const storage = new FakeStorageProvider();

  for (const person of [people.juan, people.maria]) {
    auth.addUser(
      userRow({
        id: person.id,
        email: person.email,
        passwordHash,
        fullName: person === people.juan ? 'Juan Dela Cruz' : 'Maria Santos',
      }),
    );
    const student = studentRow({
      id: person.studentId,
      studentNumber: person.number,
      firstName: person === people.juan ? 'Juan' : 'Maria',
      lastName: person === people.juan ? 'Dela Cruz' : 'Santos',
      course: 'BSIT',
    });
    auth.students.push(student);
    // Left pending, as a real self-registration is: the account-status routes are what
    // move it, and a test that needs a verified account says so.
    auth.linkAccount(person.id, student);
  }

  auth.addUser(
    userRow({
      id: people.admin.id,
      email: people.admin.email,
      passwordHash,
      role: 'admin',
      fullName: 'R. Registrar',
    }),
  );

  const documentsService = createDocumentsService({
    repository: documents,
    applications,
    storage,
  });

  const applicationsService = createApplicationsService({
    repository: applications,
    documents: documentsService,
    students: studentsRepository,
    history: applications.history,
    storage,
  });

  const queue = new FakeReviewRepository(applications, studentsRepository);
  const replacements = new FakeReplacementsRepository(applications, documents, auth);
  const idRecords = new FakeIdRecordsRepository(applications, studentsRepository, auth);
  const dashboard = new FakeDashboardRepository(auth, applications, idRecords);
  const rfid = new FakeRfidRepository(auth);

  // The gate reads the same card register the office writes, so a test that tags a student through
  // `/rfid-assignments` has already handed that card to the door - no second fixture to keep in step.
  const campus = new FakeCampusRepository(rfid, auth);

  // One register of passes, written by the book and read by the door: a visitor booked through `/visitors`
  // is standing at the gate in the same test, and one closed there is refused there.
  const visitors = new FakeVisitorsRepository(rfid, campus, auth);

  // The register erases a retired card's dependants rather than a copy of them, so it asks the gate - the
  // only fake that owns the visitor book and the tap log - to remove its rows first. With no hook the
  // register still erases, and counts zero, which is the same thing the SQL does for a card nobody booked.
  rfid.dependants = campus;

  // The card queue asks the register who is wearing a credential instead of storing the answer, so the
  // two fakes share one ledger: a test that tags a student through the route sees the tag in the queue.
  idRecords.liveCredentialOf = (studentId) => rfid.findLiveAssignmentByStudent(studentId);

  const studentsService = createStudentsService({ repository: studentsRepository, storage });
  const reviewService = createReviewService({ queue, applications, applicationsService });
  const idRecordsService = createIdRecordsService({ repository: idRecords });

  // Built after the three queue owners it borrows, exactly as the container wires it: the badges a
  // menu wears are those screens' totals, so a test that puts a row in front of a list has already
  // put it in front of the badge.
  const dashboardService = createDashboardService({
    repository: dashboard,
    queues: { students: studentsService, review: reviewService, idRecords: idRecordsService },
  });

  const app = createApp({
    auth: createAuthService({ repository: auth }),
    students: studentsService,
    applications: applicationsService,
    documents: documentsService,
    review: reviewService,
    replacements: createReplacementService({
      repository: replacements,
      storage,
      applicationsService,
    }),
    idRecords: idRecordsService,
    dashboard: dashboardService,
    rfid: createRfidService({ repository: rfid }),
    campus: createCampusService({ repository: campus }),
    visitors: createVisitorsService({ repository: visitors }),
  });

  return {
    app,
    auth,
    applications,
    documents,
    reviewQueue: queue,
    replacements,
    idRecords,
    dashboard,
    rfid,
    campus,
    visitors,
    storage,
  };
}

/** Exposed so a test suite can pay for the hash once in `beforeAll`. */
export async function testPasswordHash(): Promise<string> {
  return hashPassword(TEST_PASSWORD);
}

export const API = '/api/v1';

/** Logs in and returns the bearer token, failing the calling test if the fixture is wrong. */
export async function bearerToken(app: Express, email: string): Promise<string> {
  const response = await request(app)
    .post(`${API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });

  if (response.status !== 200) {
    throw new Error(
      `Login for ${email} failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body.accessToken as string;
}

export type Draft = { readonly id: string; readonly applicationNumber: string };

/**
 * The information fields readiness looks for. A draft without them is what a student sees when
 * they first open the form; a test that needs a submittable application starts from here.
 */
export const COMPLETE_INFORMATION = {
  grade: '12',
  section: 'Mabini',
  track: 'TechPro Track',
  cluster: 'Maritime',
  address: 'Purok 4, Brgy. San Isidro',
  contactNumber: '09171234567',
};

/** Starts (or continues) the caller's draft application and returns its identifiers. */
export async function openDraft(
  app: Express,
  email: string,
  body: Record<string, unknown> = {},
): Promise<Draft> {
  const token = await bearerToken(app, email);
  const response = await request(app)
    .post(`${API}/applications`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

  if (response.status !== 200) {
    throw new Error(`Draft creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return {
    id: response.body.application.id as string,
    applicationNumber: response.body.application.applicationNumber as string,
  };
}

/** The roster id of one of the two fixture students, by the email they log in with. */
export function studentIdOf(email: string): string {
  const person = [people.juan, people.maria].find((row) => row.email === email);
  if (!person) throw new Error(`No fixture student answers to ${email}.`);
  return person.studentId;
}

/**
 * Verify a student's own account, through the route the office uses for it.
 *
 * Phase 5B makes this part of what "an approved application" means on the issuance surface: the
 * verdict and the verification are two different facts written by two different routes, and a
 * fixture that only earns the first gets the refusal. So a card-creating fixture calls this rather
 * than setting `accounts[i].status` on the fake, which would be the fixture asserting its own
 * shorthand instead of the coherence CHECK's who-and-when.
 */
export async function verifyAccount(app: Express, studentId: string): Promise<void> {
  const response = await request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${await bearerToken(app, people.admin.email)}`)
    .send({ status: 'verified' });

  if (response.status !== 200) {
    throw new Error(
      `Account verification failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
}
