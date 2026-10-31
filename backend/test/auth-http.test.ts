import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { REFRESH_COOKIE_NAME } from '../src/modules/auth/refresh-token.js';
import {
  makeTestApp,
  people,
  TEST_PASSWORD as PASSWORD,
  type TestApp,
} from './support/make-test-app.js';

/**
 * The middleware chain, exercised over real HTTP with the services running on the
 * in-memory fake.
 *
 * Requirement 17's headline rule - a student must not reach another student's record -
 * is decided by the interaction of the bearer token, the role gate, the ownership gate
 * and the route table. Unit-testing any one of those in isolation would prove very
 * little, so this file drives the assembled app exactly as a browser would.
 */

const API = '/api/v1';

// Ids are real UUIDs because the routes validate the shape before they look anything
// up; a fixture with 's-juan' in it would silently test the 422 path instead.
const { juan, maria, admin } = people;

let repository: TestApp['auth'];
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(PASSWORD);
}, 60_000);

beforeEach(() => {
  const fixture: TestApp = makeTestApp(storedHash);
  repository = fixture.auth;
  app = fixture.app;
});

async function bearerFor(email: string): Promise<string> {
  const response = await request(app).post(`${API}/auth/login`).send({ email, password: PASSWORD });
  expect(response.status).toBe(200);
  return response.body.accessToken as string;
}

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const cookie = Array.isArray(raw) ? String(raw[0]) : String(raw ?? '');
  expect(cookie).toContain(`${REFRESH_COOKIE_NAME}=`);
  return cookie;
}

function tokenValue(cookie: string): string {
  const body = cookie.split(';')[0] ?? '';
  return body.slice(body.indexOf('=') + 1);
}

describe('sessions over http', () => {
  it('registers and hands back a bearer token plus a locked-down refresh cookie', async () => {
    const response = await request(app).post(`${API}/auth/register`).send({
      studentNumber: '2026-00042',
      firstName: 'Pedro',
      lastName: 'Reyes',
      email: 'pedro@rh-sti.edu.ph',
      password: 'a-sufficiently-long-secret',
      confirmPassword: 'a-sufficiently-long-secret',
    });

    expect(response.status).toBe(201);
    expect(response.body.user.role).toBe('student');
    expect(JSON.stringify(response.body)).not.toContain('password');

    const cookie = cookieOf(response);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    // The path is what keeps the refresh token from being sent to every other endpoint.
    expect(cookie).toContain('Path=/api/v1/auth');
    expect(cookie).not.toContain('Secure');
  });

  it('answers a bad password with the same shape as an unknown email', async () => {
    const unknown = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: 'nobody@rh-sti.edu.ph', password: PASSWORD });
    const wrong = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: 'not-the-password' });

    expect(unknown.status).toBe(wrong.status);
    expect(unknown.body).toEqual(wrong.body);
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('rejects a malformed registration before anything is written', async () => {
    const response = await request(app).post(`${API}/auth/register`).send({
      studentNumber: '202600042',
      firstName: '',
      email: 'not-an-email',
      password: 'short',
    });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    const paths = response.body.error.details.map((issue: { path: string }) => issue.path);
    expect(paths).toEqual(
      expect.arrayContaining(['studentNumber', 'firstName', 'email', 'password']),
    );
    expect(repository.users).toHaveLength(3);
  });

  it('rotates the refresh cookie and refuses the value it just replaced', async () => {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });
    const firstCookie = cookieOf(login);

    const refreshed = await request(app).post(`${API}/auth/refresh`).set('Cookie', firstCookie);
    expect(refreshed.status).toBe(200);

    const replayed = await request(app).post(`${API}/auth/refresh`).set('Cookie', firstCookie);

    expect(replayed.status).toBe(401);
    // The browser is told to drop the value that just failed, so it cannot loop.
    expect(cookieOf(replayed)).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/);
    expect(repository.liveSessionCount()).toBe(0);
  });

  it('does not send the cookie to a path outside its scope', async () => {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });
    const token = tokenValue(cookieOf(login));

    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${token}`);

    // /me reads the bearer token, never the cookie, so a cookie alone is not a session.
    expect(me.status).toBe(401);
  });

  it('clears the cookie on logout and revokes that lineage', async () => {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });
    const cookie = cookieOf(login);

    const logout = await request(app).post(`${API}/auth/logout`).set('Cookie', cookie);
    expect(logout.status).toBe(204);
    expect(cookieOf(logout)).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/);
    expect(repository.liveSessionCount()).toBe(0);
  });
});

describe('role and ownership gates', () => {
  it('refuses every student route without a token', async () => {
    const response = await request(app).get(`${API}/students`);

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });

  it('refuses a token that is not a token', async () => {
    const response = await request(app)
      .get(`${API}/students`)
      .set('Authorization', 'Bearer not.a.real.jwt');

    expect(response.status).toBe(401);
  });

  it('stops a student from reading the roster at all', async () => {
    const token = await bearerFor(juan.email);

    const response = await request(app)
      .get(`${API}/students`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN');
  });

  it('gives an administrator the paginated roster', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students?page=1&perPage=1`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(2);
    expect(response.body.totalPages).toBe(2);
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).not.toHaveProperty('address');
  });

  it('filters the roster by student number for an administrator', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students?search=${maria.number}`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.body.items.map((row: { id: string }) => row.id)).toEqual([maria.studentId]);
  });

  it('lets a student read their own record and nobody else', async () => {
    const token = await bearerFor(juan.email);

    const own = await request(app)
      .get(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${token}`);
    const other = await request(app)
      .get(`${API}/students/${maria.studentId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(own.status).toBe(200);
    expect(own.body.studentNumber).toBe(juan.number);
    expect(own.body).toHaveProperty('address');

    expect(other.status).toBe(403);
    expect(JSON.stringify(other.body)).not.toContain(maria.number);
  });

  it('lets an administrator read any record', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students/${maria.studentId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.account.status).toBe('pending');
  });

  it('reports an unknown student id as missing, not as forbidden, for an administrator', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students/00000000-0000-4000-8000-000000000000`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(404);
  });

  it('refuses a student id that is not a uuid instead of querying for it', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students/1-or-evil`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('studentId');
  });

  it('verifies an account for an administrator and refuses a student doing the same', async () => {
    const adminToken = await bearerFor(admin.email);

    const verified = await request(app)
      .patch(`${API}/students/${maria.studentId}/account`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'verified' });

    expect(verified.status).toBe(200);
    expect(verified.body.account).toMatchObject({ status: 'verified' });
    expect(verified.body.account.verifiedAt).toBeTypeOf('string');
    // The verifier is the administrator from the token, never a field in the body.
    const account = repository.accounts.find((row) => row.studentId === maria.studentId);
    expect(account?.verifiedBy).toBe(admin.id);

    const studentToken = await bearerFor(juan.email);
    const refused = await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({ status: 'verified' });

    expect(refused.status).toBe(403);
  });

  it('refuses a status that would erase a verification decision', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .patch(`${API}/students/${maria.studentId}/account`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'pending' });

    expect(response.status).toBe(422);
  });
});

describe('who am i', () => {
  it('returns the caller and their linked student record', async () => {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });
    const response = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      user: { id: juan.id, role: 'student' },
      student: { studentNumber: juan.number, accountStatus: 'pending' },
    });
  });
});

describe('no database configured', () => {
  it('answers 503 rather than pretending the feature is absent', async () => {
    const bare = createApp(null);

    const response = await request(bare)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('still reports the real readiness state', async () => {
    const response = await request(createApp(null)).get(`${API}/health/ready`);

    // No DATABASE_URL in the test environment, so the honest answer is not_ready.
    expect(response.status).toBe(503);
    expect(response.body.database).toBe('not_configured');
    // Uploads have their own dependency, reported separately, whatever its state is.
    expect(response.body.storage).toEqual(expect.any(String));
    // Both problems are listed when both exist; the database hint must not be the one
    // that silently loses a key collision.
    expect(response.body.hint).toContain('DATABASE_URL');
  });
});
