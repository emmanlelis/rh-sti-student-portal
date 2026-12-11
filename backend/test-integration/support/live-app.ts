import type { Express } from 'express';
import request from 'supertest';

import type { Cluster, Grade, Track } from '@rh-sti/shared';

import { createApp } from '../../src/app.js';
import { createDependencies } from '../../src/container.js';
import { hashPassword } from '../../src/modules/auth/password.js';
import { REFRESH_COOKIE_NAME } from '../../src/modules/auth/refresh-token.js';
import { testKnex, uniqueEmail, uniqueStudentNumber } from './db.js';

/**
 * The application as `src/server.ts` builds it - `createDependencies()` then `createApp()` -
 * against the migrated test schema and the local-disk provider.
 *
 * This is the point of the whole suite. The unit tests run the same routes on in-memory
 * fakes, which is what lets them prove rules on a machine with no database; the price is
 * that a fake only models the rules its author remembered. Here the constraints, the
 * triggers, the sequence, the `SELECT … FOR UPDATE` and the bytes on disk are the real ones.
 */

export const API = '/api/v1';

export const PASSWORD = 'correct horse battery staple';

export function makeLiveApp(): Express {
  const dependencies = createDependencies();
  if (!dependencies) {
    throw new Error(
      'createDependencies() returned null, so DATABASE_URL never reached the worker. Run the suite with `npm run test:integration`.',
    );
  }
  return createApp(dependencies);
}

function cookieOf(response: request.Response): string {
  const raw = response.headers['set-cookie'];
  const cookie = Array.isArray(raw) ? String(raw[0]) : String(raw ?? '');
  if (!cookie.includes(`${REFRESH_COOKIE_NAME}=`)) {
    throw new Error(`Expected a refresh cookie, got: ${JSON.stringify(raw)}`);
  }
  return cookie;
}

export type RegisteredStudent = {
  readonly token: string;
  readonly cookie: string;
  readonly email: string;
  readonly studentNumber: string;
  readonly userId: string;
  readonly studentId: string;
};

/**
 * Registers through the public route rather than inserting rows, because the three-table
 * transaction (user + student + account, pending) is one of the things under test.
 *
 * The profile fields default to plausible values so that the ~150 suites that only need
 * "a student" stay one line long, and every one of them is overridable for the tests that are
 * about the profile itself. The emergency contact is not among them: sign-up does not ask whom to
 * call, so a fixture that needs one says so with `setEmergencyContact`.
 */
export async function registerStudent(
  app: Express,
  options: {
    seed?: number;
    firstName?: string;
    lastName?: string;
    middleName?: string | null;
    email?: string;
    studentNumber?: string;
    password?: string;
    address?: string;
    contactNumber?: string;
    dateOfBirth?: string;
  } = {},
): Promise<RegisteredStudent> {
  const seed = options.seed ?? Math.floor(Math.random() * 100_000) + 1;
  const studentNumber = options.studentNumber ?? uniqueStudentNumber(seed);
  const email = options.email ?? uniqueEmail('student');
  const password = options.password ?? PASSWORD;

  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({
      studentNumber,
      firstName: options.firstName ?? 'Juan',
      lastName: options.lastName ?? 'Dela Cruz',
      ...(options.middleName === undefined ? {} : { middleName: options.middleName }),
      dateOfBirth: options.dateOfBirth ?? '2006-03-14',
      address: options.address ?? 'Purok 4, Brgy. San Roque, Bacolod City',
      contactNumber: options.contactNumber ?? '+63 917 555 0142',
      email,
      password,
      confirmPassword: password,
    });

  if (response.status !== 201) {
    throw new Error(`Registration failed: ${response.status} ${JSON.stringify(response.body)}`);
  }

  const userId = response.body.user.id as string;
  const student = await testKnex('student_accounts')
    .where({ user_id: userId })
    .select('student_id')
    .first<{ student_id: string }>();

  if (!student) throw new Error(`Registration left no student account for user ${userId}.`);

  return {
    token: response.body.accessToken as string,
    cookie: cookieOf(response),
    email,
    studentNumber,
    userId,
    studentId: student.student_id,
  };
}

/**
 * A contact, recorded the way a student records one.
 *
 * Sign-up stopped asking whom to call, so `registerStudent` cannot leave one behind, and a fixture
 * that needs the column filled has to say so. The route is the only writer the app has, which is
 * what keeps the CHECK satisfied and the row shaped like a real one.
 */
export async function setEmergencyContact(
  app: Express,
  student: RegisteredStudent,
  contact: { name: string; relation: string; number: string } = {
    name: 'Ana Dela Cruz',
    relation: 'Mother',
    number: '+63 917 555 0180',
  },
): Promise<void> {
  const response = await request(app)
    .patch(`${API}/students/${student.studentId}/emergency-contact`)
    .set('Authorization', `Bearer ${student.token}`)
    .send({
      emergencyContactName: contact.name,
      emergencyContactRelation: contact.relation,
      emergencyContactNumber: contact.number,
    });

  if (response.status !== 200) {
    throw new Error(
      `Emergency contact write failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
}

/** A real administrator: the register route only ever creates students, so this one is seeded. */
export async function seedAdmin(
  app: Express,
  email = uniqueEmail('registrar'),
): Promise<{ id: string; email: string; token: string }> {
  const [row] = await testKnex('users')
    .insert({
      email,
      // A genuine argon2 digest, so the login that follows verifies against the real thing.
      password_hash: await adminPasswordHash(),
      role: 'admin',
      full_name: 'R. Registrar',
    })
    .returning('id');

  const response = await request(app).post(`${API}/auth/login`).send({ email, password: PASSWORD });

  if (response.status !== 200) {
    throw new Error(`Admin login failed: ${response.status} ${JSON.stringify(response.body)}`);
  }

  return { id: String(row?.id), email, token: response.body.accessToken as string };
}

let cachedAdminHash: Promise<string> | null = null;

/** argon2 is slow by design, and every seeded administrator shares one password. */
function adminPasswordHash(): Promise<string> {
  cachedAdminHash ??= hashPassword(PASSWORD);
  return cachedAdminHash;
}

export async function tokenFor(app: Express, email: string): Promise<string> {
  const response = await request(app).post(`${API}/auth/login`).send({ email, password: PASSWORD });

  if (response.status !== 200) {
    throw new Error(
      `Login for ${email} failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body.accessToken as string;
}

/**
 * The programme an application states, as a legal answer.
 *
 * The three values are copied from the school's own lists in `shared/src/programmes.ts`, and the
 * object is annotated with their types so a rename there fails here at compile time rather than as a
 * 422 in thirty suites. The pairing matters as much as the words: a cluster belongs to exactly one
 * track, so `Maritime` travels with the TechPro Track and with nothing else.
 *
 * Not the roster's vocabulary, and not copied onto it. `students` holds its own `course`,
 * `year_level` and `grade_level` for the office's grouping and the profile surfaces to read, and an
 * application changes none of those columns: a track name is not a course. A test that needs a roster
 * row with a course writes one the way the registrar does.
 */
export const COMPLETE_INFORMATION: {
  grade: Grade;
  section: string;
  track: Track;
  cluster: Cluster;
  address: string;
  contactNumber: string;
} = {
  grade: '12',
  section: 'Mabini',
  track: 'TechPro Track',
  cluster: 'Maritime',
  address: 'Purok 4, Brgy. San Isidro',
  contactNumber: '09171234567',
};

/**
 * The fields readiness looks for, filled in through the API.
 *
 * A body that names a field the application does not carry is stripped by the request schema rather
 * than refused, so it files an empty draft; a fixture built on a stale vocabulary fails here with a
 * 200 and only trips later, at submit.
 */
export async function openDraft(
  app: Express,
  token: string,
  body: Record<string, unknown> = COMPLETE_INFORMATION,
): Promise<{ id: string; applicationNumber: string }> {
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

/**
 * Verify the account a self-registration left pending, through the route the office uses.
 *
 * The issuance gate reads `student_accounts.status`, and `student_accounts_verification_coherent`
 * ties a `verified` row to the administrator and the moment that made it so. Both of those are what
 * this route writes, so a fixture that reached the status by UPDATE would be testing a row the
 * schema would refuse, and a fixture that skipped it would be testing the refusal.
 */
export async function verifyStudent(
  app: Express,
  adminToken: string,
  studentId: string,
): Promise<void> {
  const response = await request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ status: 'verified' });

  if (response.status !== 200) {
    throw new Error(
      `Account verification failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
}

/**
 * The same verdict for a fixture that has no administrator of its own.
 *
 * Submitting an application now requires a verified account, so a fixture that wants a submitted
 * row first wants the office's judgement. The administrator is seeded rather than shared between
 * tests, which is what every other file in this suite already does, and the verification is written
 * by that administrator through the route.
 */
export async function verifyStudentAccount(
  app: Express,
  student: RegisteredStudent,
): Promise<void> {
  const office = await seedAdmin(app);
  await verifyStudent(app, office.token, student.studentId);
}

/** Uploads bytes as `type`, with a filename that must never be trusted. */
export async function upload(
  app: Express,
  token: string,
  applicationId: string,
  type: string,
  body: Buffer,
  options: { filename?: string; contentType?: string } = {},
) {
  return request(app)
    .post(`${API}/applications/${applicationId}/documents`)
    .set('Authorization', `Bearer ${token}`)
    .field('type', type)
    .attach('file', body, {
      filename: options.filename ?? '../../uploads/PHOTO final.jpg',
      contentType: options.contentType ?? 'image/jpeg',
    });
}

/** GETs a URL and hands back the raw bytes, whatever the content type claims. */
export async function fetchBytes(app: Express, url: string, token: string) {
  return request(app)
    .get(url)
    .set('Authorization', `Bearer ${token}`)
    .buffer()
    .parse((raw, callback) => {
      const chunks: Buffer[] = [];
      raw.on('data', (chunk: Buffer) => chunks.push(chunk));
      raw.on('end', () => callback(null, Buffer.concat(chunks)));
    });
}
