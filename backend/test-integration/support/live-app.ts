import type { Express } from 'express';
import request from 'supertest';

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
 */
export async function registerStudent(
  app: Express,
  options: {
    seed?: number;
    firstName?: string;
    lastName?: string;
    email?: string;
    studentNumber?: string;
    password?: string;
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

export const COMPLETE_INFORMATION = {
  course: 'BSIT',
  yearLevel: '3',
  address: 'Purok 4, Brgy. San Isidro',
  contactNumber: '09171234567',
  schoolEmail: 'juan@rh-sti.edu.ph',
};

/** The five fields readiness looks for, filled in through the API. */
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
