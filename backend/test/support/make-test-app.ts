import type { Express } from 'express';
import request from 'supertest';

import { createApp } from '../../src/app.js';
import { createApplicationsService } from '../../src/modules/applications/service.js';
import { hashPassword } from '../../src/modules/auth/password.js';
import { createAuthService } from '../../src/modules/auth/service.js';
import { createDocumentsService } from '../../src/modules/documents/service.js';
import { createReviewService } from '../../src/modules/review/service.js';
import { createStudentsService } from '../../src/modules/students/service.js';
import { FakeApplicationsRepository } from './fake-applications-repository.js';
import { FakeDocumentsRepository } from './fake-documents-repository.js';
import { FakeReviewRepository } from './fake-review-repository.js';
import { FakeStorageProvider } from './fake-storage.js';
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
  readonly storage: FakeStorageProvider;
};

/**
 * `passwordHash` has to be a real argon2 digest for the log-in helpers, and hashing is
 * deliberately slow - so the caller hashes once and passes the result in.
 */
export function makeTestApp(passwordHash: string): TestApp {
  const auth = new FakeAuthRepository();
  const applications = new FakeApplicationsRepository();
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

  const studentsRepository = auth.asStudentsRepository();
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
  });

  const queue = new FakeReviewRepository(applications, studentsRepository);

  const app = createApp({
    auth: createAuthService({ repository: auth }),
    students: createStudentsService(studentsRepository),
    applications: applicationsService,
    documents: documentsService,
    review: createReviewService({ queue, applications, applicationsService }),
  });

  return { app, auth, applications, documents, reviewQueue: queue, storage };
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
 * The five fields readiness looks for. A draft without them is what a student sees when
 * they first open the form; a test that needs a submittable application starts from here.
 */
export const COMPLETE_INFORMATION = {
  course: 'BSIT',
  yearLevel: '3',
  address: 'Purok 4, Brgy. San Isidro',
  contactNumber: '09171234567',
  schoolEmail: 'juan@rh-sti.edu.ph',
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
