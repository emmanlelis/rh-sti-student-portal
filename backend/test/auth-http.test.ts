import express, { type Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { DATE_OF_BIRTH_MESSAGE } from '@rh-sti/shared';

import { createApp } from '../src/app.js';
import { errorHandler } from '../src/http/errors.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { REFRESH_COOKIE_NAME } from '../src/modules/auth/refresh-token.js';
import { createAuthRouter } from '../src/modules/auth/routes.js';
import { createAuthService } from '../src/modules/auth/service.js';
import { totpCodeAt } from '../src/modules/auth/totp.js';
import { FakeAuthRepository, studentRow, userRow } from './support/fake-auth-repository.js';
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

/**
 * The auth router alone, with a window small enough to exhaust.
 *
 * The shipped windows are wide, and every failed password costs a real argon2 verification, so a test that
 * proved the twenty-first is refused by the shipped number would be slow for no extra truth. What matters
 * is which doors share a counter, and the router's own options prove that in a handful of requests. The
 * second factor's budget defaults high here so that a test about the password door never trips it, and the
 * other way round.
 */
function makeThrottledApp(limit: number, totpLimit = 1_000): Express {
  const auth = new FakeAuthRepository();
  auth.addUser(
    userRow({
      id: people.admin.id,
      email: people.admin.email,
      passwordHash: storedHash,
      role: 'admin',
      fullName: 'R. Registrar',
    }),
  );
  auth.addUser(userRow({ id: people.juan.id, email: people.juan.email, passwordHash: storedHash }));
  const student = studentRow({
    id: people.juan.studentId,
    studentNumber: people.juan.number,
    firstName: 'Juan',
    lastName: 'Dela Cruz',
  });
  auth.students.push(student);
  auth.linkAccount(people.juan.id, student);

  const throttled = express();
  throttled.use(express.json());
  throttled.use(
    '/api/v1/auth',
    createAuthRouter({
      service: createAuthService({ repository: auth }),
      loginAttemptsPerWindow: limit,
      totpVerifyAttemptsPerWindow: totpLimit,
      // This app is only ever asked about throttling, so it says the portal does not demand a device.
      adminTotpRequired: false,
    }),
  );
  throttled.use(errorHandler);
  return throttled;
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
      dateOfBirth: '2006-05-05',
      address: 'Alubijid, Bacolod City',
      contactNumber: '+63 917 555 0142',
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
      dateOfBirth: '2006-02-30',
      contactNumber: 'not a number',
      email: 'not-an-email',
      password: 'short',
    });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    const paths = response.body.error.details.map((issue: { path: string }) => issue.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'studentNumber',
        'firstName',
        'contactNumber',
        'email',
        'password',
        // Nothing that this form asks is optional: a body that never mentions a field is refused by
        // name, rather than storing a student the office cannot reach.
        'address',
        'dateOfBirth',
      ]),
    );
    // The birthday is named for a date the calendar does not have, not for being absent, and the
    // sentence is `@rh-sti/shared`'s own - the same one the sign-up box prints under itself.
    const birthday = response.body.error.details.find(
      (issue: { path: string }) => issue.path === 'dateOfBirth',
    );
    expect(birthday.message).toBe(DATE_OF_BIRTH_MESSAGE);
    // Whom to call, the course and the year level are absent from that list because this schema no
    // longer has those keys - a body is not refused for omitting a question it was never asked. The
    // application is what supplies them, and PATCH /students/:id/emergency-contact corrects the first.
    expect(paths).not.toContain('emergencyContactName');
    expect(paths).not.toContain('course');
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

describe('the student-number door', () => {
  async function login(body: Record<string, unknown>) {
    return request(app).post(`${API}/auth/login`).send(body);
  }

  it('signs a student in with the roster number and the same password', async () => {
    const byNumber = await login({ identifier: juan.number, password: PASSWORD });

    expect(byNumber.status).toBe(200);
    expect(byNumber.body.user).toMatchObject({ id: juan.id, role: 'student' });

    // The same account, not a second one that happens to look alike: what the address door
    // reports from /me is what the number door reports.
    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${byNumber.body.accessToken}`);
    expect(me.body).toMatchObject({
      user: { id: juan.id, email: juan.email },
      student: { studentNumber: juan.number },
    });
    expect(JSON.stringify(byNumber.body)).not.toContain('password');
  });

  it('trims the number the way the form types it', async () => {
    const response = await login({ identifier: `  ${juan.number}  `, password: PASSWORD });
    expect(response.status).toBe(200);
    expect(response.body.user.id).toBe(juan.id);
  });

  it('answers an unknown number, an unknown address and a wrong password identically', async () => {
    const unknownNumber = await login({ identifier: '2026-99999', password: PASSWORD });
    const unknownEmail = await login({ identifier: 'nobody@rh-sti.edu.ph', password: PASSWORD });
    const wrongPassword = await login({ identifier: juan.number, password: 'not-the-password' });

    expect(unknownNumber.status).toBe(401);
    expect(unknownNumber.body).toEqual(unknownEmail.body);
    expect(unknownNumber.body).toEqual(wrongPassword.body);
    expect(unknownNumber.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('refuses a roster number nobody has registered, as it refuses an unknown address', async () => {
    // An administrator put the student on the roster; nobody has claimed the login yet.
    repository.students.push(
      studentRow({
        id: '9b0f6f2a-1c3d-4e5f-8a7b-2c3d4e5f6a7b',
        studentNumber: '2026-00007',
        firstName: 'Aling',
        lastName: 'Naku',
      }),
    );

    const response = await login({ identifier: '2026-00007', password: PASSWORD });

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(repository.sessions).toHaveLength(0);
  });

  it('is a validation failure, not an authentication one, when the value is neither form', async () => {
    const cases = [
      ['a number with no dash', '202600001'],
      ['a number with the wrong width', '26-00001'],
      ['an address missing its @', 'juan.rh-sti.edu.ph'],
    ] as const;

    for (const [label, identifier] of cases) {
      const response = await login({ identifier, password: PASSWORD });

      expect(response.status, label).toBe(422);
      expect(response.body.error.code, label).toBe('VALIDATION_FAILED');
    }
    // Nothing was looked up or written on the way, so no door was opened by a bad shape.
    expect(repository.sessions).toHaveLength(0);
  });

  it('still accepts the email key the clients written before this change send', async () => {
    const response = await login({ email: juan.email, password: PASSWORD });

    expect(response.status).toBe(200);
    expect(response.body.user.id).toBe(juan.id);
  });

  it('takes `identifier` when a caller sends both keys, so the answer is never a coin toss', async () => {
    const response = await login({
      identifier: juan.number,
      email: maria.email,
      password: PASSWORD,
    });

    expect(response.status).toBe(200);
    expect(response.body.user.id).toBe(juan.id);
  });

  it('asks for a credential when neither key is present', async () => {
    const response = await login({ password: PASSWORD });

    expect(response.status).toBe(422);
    expect(response.body.error.details.map((issue: { path: string }) => issue.path)).toContain(
      'identifier',
    );
  });

  it('gives an administrator no number door and no hint that they have none', async () => {
    const response = await login({ identifier: '2026-00001', password: 'not-the-password' });
    const adminByNumber = await login({ identifier: admin.email, password: PASSWORD });

    expect(response.status).toBe(401);
    expect(adminByNumber.status).toBe(200);
    expect(adminByNumber.body.user.role).toBe('admin');
  });
});

describe('rate limiting at the credential doors', () => {
  it('throttles the address and the number against one shared window', async () => {
    // The two password doors share one counter: a limiter per door would let a guessing run double its
    // budget by alternating keys, and the client address is the only other key. The second factor is the
    // exception, and the two cases below are why - it is a different secret with its own allowance.
    const fixture = makeThrottledApp(3);

    const attempts = [
      { email: people.admin.email, password: 'not-the-password' },
      { identifier: people.juan.number, password: 'not-the-password' },
      { identifier: people.admin.email, password: 'not-the-password' },
    ];

    for (const attempt of attempts) {
      const response = await request(fixture).post(`${API}/auth/login`).send(attempt);
      expect(response.status).toBe(401);
    }

    // The right credentials, presented after the window's budget is gone, are still refused.
    const locked = await request(fixture)
      .post(`${API}/auth/login`)
      .send({ identifier: people.admin.email, password: PASSWORD });

    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('TOO_MANY_REQUESTS');
  });

  it('leaves the code door open after the password door is spent', async () => {
    // An administrator's sign-in is two calls, and one counter shared between them charged the second
    // factor against the password's allowance, so the account holding a device - the more secure one - was
    // the first locked out of the building. The digits get their own budget now.
    const fixture = makeThrottledApp(2);

    for (const password of ['not-the-password', 'also-not-the-password']) {
      const response = await request(fixture)
        .post(`${API}/auth/login`)
        .send({ email: admin.email, password });
      expect(response.status).toBe(401);
    }

    const locked = await request(fixture)
      .post(`${API}/auth/login`)
      .send({ email: admin.email, password: PASSWORD });
    expect(locked.status).toBe(429);

    const refused = await request(fixture)
      .post(`${API}/auth/totp/verify`)
      .send({ challenge: 'a'.repeat(40), code: '123456' });

    expect(refused.status).toBe(401);
    expect(refused.body.error.code).toBe('MFA_CHALLENGE_EXPIRED');
  });

  it('bounds the code door on its own counter and leaves the password door standing', async () => {
    // Separating the budgets is only security if neither door is left open: this spends the code allowance
    // and then signs in on the password, in that order, with both answers required to be the throttled one
    // and the unhurried one.
    const fixture = makeThrottledApp(1_000, 3);

    for (const code of ['111111', '222222', '333333']) {
      const response = await request(fixture)
        .post(`${API}/auth/totp/verify`)
        .send({ challenge: 'a'.repeat(40), code });
      expect(response.status).toBe(401);
    }

    const spent = await request(fixture)
      .post(`${API}/auth/totp/verify`)
      .send({ challenge: 'a'.repeat(40), code: '654321' });
    expect(spent.status).toBe(429);
    expect(spent.body.error.code).toBe('TOO_MANY_REQUESTS');

    const opened = await request(fixture)
      .post(`${API}/auth/login`)
      .send({ email: admin.email, password: PASSWORD });
    expect(opened.status).toBe(200);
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
    // The count describes the filtered set, so a search that finds one student is not also a
    // claim that the school has two.
    expect(response.body.total).toBe(1);
    expect(response.body.totalPages).toBe(1);
  });

  it('lists each roster row with the login and the verification decision beside it', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);

    const byNumber = new Map(
      (response.body.items as { studentNumber: string }[]).map((row) => [row.studentNumber, row]),
    );

    // Both signed up, so both have an address to sign in with, an unlocked login, and a decision
    // nobody has made yet.
    expect(byNumber.get(juan.number)).toMatchObject({
      email: juan.email,
      isActive: true,
      accountStatus: 'pending',
    });
    expect(byNumber.get(maria.number)).toMatchObject({ accountStatus: 'pending' });
    expect(byNumber.get(juan.number)).toHaveProperty('createdAt');
  });

  it('answers "who is waiting for me" with only the accounts that are', async () => {
    const token = await bearerFor(admin.email);

    await request(app)
      .patch(`${API}/students/${maria.studentId}/account`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'verified' });

    const pending = await request(app)
      .get(`${API}/students?accountStatus=pending`)
      .set('Authorization', `Bearer ${token}`);
    const decided = await request(app)
      .get(`${API}/students?accountStatus=verified`)
      .set('Authorization', `Bearer ${token}`);

    expect(pending.body.items.map((row: { id: string }) => row.id)).toEqual([juan.studentId]);
    expect(pending.body.total).toBe(1);
    expect(decided.body.items.map((row: { id: string }) => row.id)).toEqual([maria.studentId]);
    expect(decided.body.total).toBe(1);
  });

  it('finds an account by the address its student signs in with', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students?search=${encodeURIComponent(maria.email)}`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.body.items.map((row: { id: string }) => row.id)).toEqual([maria.studentId]);
  });

  it('refuses an account status that is not one of the four', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students?accountStatus=approved`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('accountStatus');
  });

  /**
   * The card toggle beside the search box.
   *
   * The rule itself - only `status = 'assigned'` is a credential, so lost, replaced and retired
   * plastic leaves the student in the list - belongs to the SQL and is proven against PostgreSQL in
   * `students-list-integration.test.ts`. What is provable here is the contract above it: that the
   * parameter reaches the repository, that it narrows the count the paging is built from rather than
   * only the rows, and that it composes with the section the office is working through.
   */
  it('answers "no RFID assigned" with the students holding no live card', async () => {
    const token = await bearerFor(admin.email);
    repository.setLiveCard(juan.studentId);

    const response = await request(app)
      .get(`${API}/students?card=none`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.items.map((row: { id: string }) => row.id)).toEqual([maria.studentId]);
    expect(response.body.total).toBe(1);

    // Off again, the same request is the unfiltered roster: the toggle asks, it does not remember.
    const both = await request(app).get(`${API}/students`).set('Authorization', `Bearer ${token}`);
    expect(both.body.total).toBe(2);
  });

  it('narrows a section with the card question instead of replacing it', async () => {
    const token = await bearerFor(admin.email);
    repository.setLiveCard(juan.studentId);

    await request(app)
      .patch(`${API}/students/${maria.studentId}/account`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'verified' });

    const waiting = await request(app)
      .get(`${API}/students?accountStatus=pending&card=none&perPage=1`)
      .set('Authorization', `Bearer ${token}`);
    const decided = await request(app)
      .get(`${API}/students?accountStatus=verified&card=none`)
      .set('Authorization', `Bearer ${token}`);

    // Juan is pending and carded, Maria is verified and cardless: neither section has anything left
    // once the card question is asked, and `total` says so instead of the two dozen it would
    // otherwise count.
    expect(waiting.body).toMatchObject({ items: [], total: 0, totalPages: 1 });
    expect(decided.body.items.map((row: { id: string }) => row.id)).toEqual([maria.studentId]);
    expect(decided.body.total).toBe(1);
  });

  it('refuses a card filter that is not the one question', async () => {
    const token = await bearerFor(admin.email);

    const response = await request(app)
      .get(`${API}/students?card=some`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('card');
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

describe('what enrollment costs the browser', () => {
  /** The two calls the enrollment screen makes, in order, returning the confirmation's response. */
  async function enroll(accessToken: string) {
    const setup = await request(app)
      .post(`${API}/auth/totp/setup`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({});
    if (setup.status !== 200) throw new Error(`Enrollment could not start: ${setup.status}`);

    const secret = setup.body.secret as string;
    return request(app)
      .post(`${API}/auth/totp/enable`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ secret, code: totpCodeAt(secret)! });
  }

  it('clears the refresh cookie and says the browser has to sign in again', async () => {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: admin.email, password: PASSWORD });
    const cookie = cookieOf(login);

    const enable = await enroll(login.body.accessToken as string);

    expect(enable.status).toBe(200);
    expect(enable.body).toEqual({
      totpEnabled: true,
      revokedSessions: 1,
      reauthRequired: true,
    });
    // The same shape the sign-out route writes, so a client that only knows how to drop a cookie handles
    // this correctly without learning a new case.
    expect(cookieOf(enable)).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/);

    const renewed = await request(app).post(`${API}/auth/refresh`).set('Cookie', cookie);
    expect(renewed.status).toBe(401);
    expect(repository.liveSessionCount('u-admin')).toBe(0);
  });

  it('is answered by the token it is revoking, so the enrollment cannot cut itself off', async () => {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: admin.email, password: PASSWORD });

    const enable = await enroll(login.body.accessToken as string);
    expect(enable.status).toBe(200);

    // The access token is stateless, so the call that revoked the session is still served by it - and the
    // screen needs that to read its own answer. `admin-totp-enforcement-http.test.ts` pins how long it
    // lasts: the bearer outlives the revocation by `ACCESS_TOKEN_TTL_SECONDS` and no longer.
    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${String(login.body.accessToken)}`);
    expect(me.status).toBe(200);
    expect(me.body.user.role).toBe('admin');
  });

  it('leaves a student signed in on their own cookie', async () => {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });
    const studentCookie = cookieOf(login);

    const enable = await enroll(await bearerFor(admin.email));
    expect(enable.status).toBe(200);
    expect(enable.body.revokedSessions).toBe(1);

    const renewed = await request(app).post(`${API}/auth/refresh`).set('Cookie', studentCookie);
    expect(renewed.status).toBe(200);
    expect(renewed.body.user.id).toBe(juan.id);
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
