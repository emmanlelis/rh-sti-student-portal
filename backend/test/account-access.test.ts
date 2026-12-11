import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword } from '../src/modules/auth/password.js';
import {
  API,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  people,
  type TestApp,
} from './support/make-test-app.js';

/**
 * What an access decision does to a login.
 *
 * The decision route already had a badge to move; what ADM-3 adds is that the badge now carries a
 * lock, and a lock is a claim about a *different* request than the one that set it. So these tests
 * split deliberately: one sets the state through the decision route, the next asks the login route
 * whether the account is reachable. A test that only read the PATCH response would be proving that
 * a column was written, which is what the database tier proves better.
 *
 * The fakes derive `isActive` from the status the same way the transaction does, and the shape of
 * the claim - which sessions ended, whether an already-issued token still works - is what the
 * PostgreSQL tier in `account-access-integration.test.ts` re-argues against real rows.
 */

const { juan, maria, admin } = people;

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
});

async function decide(studentId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${await bearerToken(app, admin.email)}`)
    .send(body);
}

async function rosterRow(studentId: string) {
  const response = await request(app)
    .get(`${API}/students`)
    .set('Authorization', `Bearer ${await bearerToken(app, admin.email)}`);

  return (response.body.items as { id: string }[]).find((row) => row.id === studentId);
}

function signIn(form: Record<string, unknown>) {
  return request(app).post(`${API}/auth/login`).send(form);
}

describe('shutting a login with a decision', () => {
  it('disables the login as surely as it changes the badge', async () => {
    await bearerToken(app, juan.email);

    const response = await decide(juan.studentId, { status: 'disabled' });
    expect(response.status).toBe(200);
    expect(response.body.account).toMatchObject({ status: 'disabled' });

    expect(await rosterRow(juan.studentId)).toMatchObject({
      isActive: false,
      accountStatus: 'disabled',
    });

    const attempt = await signIn({ email: juan.email, password: TEST_PASSWORD });
    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('closes the disabled student’s sign-ins and nobody else’s', async () => {
    await bearerToken(app, juan.email);
    await bearerToken(app, maria.email);
    const adminSessions = fixture.auth.liveSessionCount(admin.id);

    expect(fixture.auth.liveSessionCount(juan.id)).toBe(1);
    await decide(juan.studentId, { status: 'disabled' });

    expect(fixture.auth.liveSessionCount(juan.id)).toBe(0);
    expect(fixture.auth.liveSessionCount(maria.id)).toBe(1);
    // The administrator who pressed the button is not signed out by their own decision.
    expect(fixture.auth.liveSessionCount(admin.id)).toBeGreaterThan(adminSessions);
  });

  it('leaves an access token it already issued working until it expires', async () => {
    // Deliberate, and worth stating as a test rather than a surprise: an access token is a signed
    // claim checked without a database read, so no decision can reach a tab that is already holding
    // one. What the decision does end is the refresh chain underneath it, so the token in hand is
    // the last one that student will ever have - see the TTL bound in `config/env.ts`.
    const held = await bearerToken(app, juan.email);
    await decide(juan.studentId, { status: 'disabled' });

    const stillOpen = await request(app).get(`${API}/me`).set('Authorization', `Bearer ${held}`);
    expect(stillOpen.status).toBe(200);

    const renewal = await request(app).post(`${API}/auth/refresh`).send();
    expect(renewal.status).toBe(401);
  });

  it('takes the lock from the status, never from the request body', async () => {
    // `isActive` is not a field an administrator can send. If it were, one request could state a
    // badge and a lock that disagree, which is the drift this phase exists to remove.
    const response = await decide(juan.studentId, { status: 'verified', isActive: false });
    expect(response.status).toBe(200);
    expect(await rosterRow(juan.studentId)).toMatchObject({ isActive: true });

    expect((await signIn({ email: juan.email, password: TEST_PASSWORD })).status).toBe(200);
  });

  it.each(['verified', 'rejected'])(
    'opens the login again on the next decision: %s',
    async (to) => {
      await decide(juan.studentId, { status: 'disabled' });
      expect((await signIn({ email: juan.email, password: TEST_PASSWORD })).status).toBe(401);

      expect((await decide(juan.studentId, { status: to })).status).toBe(200);

      expect(await rosterRow(juan.studentId)).toMatchObject({ isActive: true, accountStatus: to });
      expect((await signIn({ email: juan.email, password: TEST_PASSWORD })).status).toBe(200);
    },
  );
});

describe('who may not shut a login', () => {
  it('refuses the student their own decision, whichever way it goes', async () => {
    const studentToken = await bearerToken(app, juan.email);

    for (const status of ['disabled', 'verified']) {
      const refused = await request(app)
        .patch(`${API}/students/${juan.studentId}/account`)
        .set('Authorization', `Bearer ${studentToken}`)
        .send({ status });

      expect(refused.status).toBe(403);
    }

    expect(await rosterRow(juan.studentId)).toMatchObject({ isActive: true });
  });

  it('refuses to lock a login that does not exist, rather than inventing one', async () => {
    const response = await decide('00000000-0000-4000-8000-000000000000', { status: 'disabled' });

    expect(response.status).toBe(404);
    // Nothing was written on the way to the refusal: the roster still has exactly the two accounts
    // the fixture linked, and both logins are still open.
    expect(fixture.auth.accounts).toHaveLength(2);
    expect(fixture.auth.users.filter((user) => user.isActive)).toHaveLength(3);
  });
});
