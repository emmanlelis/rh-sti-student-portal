import type { Express } from 'express';
import request from 'supertest';
import { PASSWORD_MIN_MESSAGE } from '@rh-sti/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword, verifyPassword } from '../src/modules/auth/password.js';
import {
  API,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  people,
  type TestApp,
} from './support/make-test-app.js';
import { studentRow, userRow } from './support/fake-auth-repository.js';

/**
 * What an administrator's password reset does, and what it refuses to touch.
 *
 * The reset is the one credential write in this API that does not ask for the secret it replaces,
 * so everything worth proving here is a boundary: the new secret opens the account and the old one
 * does not, the sessions the old one was holding are ended, and nothing else about the student
 * moves. That last part is the load-bearing one. ADM-3 made `users.is_active` a consequence of
 * `student_accounts.status`, so a reset that also "helpfully" reopened a disabled login would break
 * that rule with no request body ever asking it to - hence the tests that read the badge and the
 * lock after the reset rather than only the response.
 *
 * The fakes derive the lock the way the transaction does, so a reset that cleared it here would
 * fail; `password-reset-integration.test.ts` re-argues the same claims against real rows.
 */

const { juan, maria, admin } = people;

const NEW_PASSWORD = 'a completely new secret phrase';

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

async function reset(studentId: string, body: Record<string, unknown>, token?: string) {
  return request(app)
    .post(`${API}/students/${studentId}/reset-password`)
    .set('Authorization', `Bearer ${token ?? (await bearerToken(app, admin.email))}`)
    .send(body);
}

async function rosterRow(studentId: string) {
  const response = await request(app)
    .get(`${API}/students`)
    .set('Authorization', `Bearer ${await bearerToken(app, admin.email)}`);

  return (response.body.items as { id: string }[]).find((row) => row.id === studentId);
}

function hashOf(userId: string): string {
  const user = fixture.auth.users.find((row) => row.id === userId);
  if (!user) throw new Error(`No fixture login for ${userId}.`);
  return user.passwordHash;
}

function signIn(email: string, password: string) {
  return request(app).post(`${API}/auth/login`).send({ email, password });
}

describe('what a reset writes', () => {
  it('opens the account with the new secret and shuts it with the old one', async () => {
    const response = await reset(juan.studentId, { password: NEW_PASSWORD });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ revokedSessions: 0 });

    expect((await signIn(juan.email, TEST_PASSWORD)).status).toBe(401);
    expect((await signIn(juan.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('stores what the server computed, never what the administrator typed', async () => {
    const updatesBefore = fixture.auth.passwordUpdates.length;

    await reset(juan.studentId, { password: NEW_PASSWORD });

    const stored = hashOf(juan.id);
    expect(stored).not.toContain(NEW_PASSWORD);
    expect(await verifyPassword(stored, NEW_PASSWORD)).toBe(true);
    expect(await verifyPassword(stored, TEST_PASSWORD)).toBe(false);

    // One write, and the record of it names the login it was written to.
    expect(fixture.auth.passwordUpdates).toHaveLength(updatesBefore + 1);
    expect(fixture.auth.passwordUpdates.at(-1)?.userId).toBe(juan.id);
  });

  it('ends the sessions the old secret was holding open, and nobody else’s', async () => {
    await bearerToken(app, juan.email);
    await bearerToken(app, juan.email);
    await bearerToken(app, maria.email);
    const adminSessions = fixture.auth.liveSessionCount(admin.id);

    expect(fixture.auth.liveSessionCount(juan.id)).toBe(2);

    const response = await reset(juan.studentId, { password: NEW_PASSWORD });

    expect(response.body).toEqual({ revokedSessions: 2 });
    expect(fixture.auth.liveSessionCount(juan.id)).toBe(0);
    expect(fixture.auth.liveSessionCount(maria.id)).toBe(1);
    // The administrator who typed the new password is not signed out by their own reset - and the
    // login that call needed is why this is a floor rather than an equality.
    expect(fixture.auth.liveSessionCount(admin.id)).toBeGreaterThanOrEqual(adminSessions);
  });

  it('leaves the badge and the login lock exactly where they were', async () => {
    await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${await bearerToken(app, admin.email)}`)
      .send({ status: 'verified' });

    expect((await reset(juan.studentId, { password: NEW_PASSWORD })).status).toBe(200);

    expect(await rosterRow(juan.studentId)).toMatchObject({
      accountStatus: 'verified',
      isActive: true,
    });
  });

  it('does not reopen a login the office shut', async () => {
    const token = await bearerToken(app, admin.email);
    await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'disabled' });

    expect((await reset(juan.studentId, { password: NEW_PASSWORD })).status).toBe(200);

    expect(await rosterRow(juan.studentId)).toMatchObject({
      accountStatus: 'disabled',
      isActive: false,
    });

    // The new secret is live and still not enough: the lock is a separate question, and only a
    // decision answers it.
    const attempt = await signIn(juan.email, NEW_PASSWORD);
    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('takes the access token it already issued at face value', async () => {
    // Same honest limit as a disable, and the reason the screen says it out loud: a bearer token is
    // checked without a database read, so a reset reaches the refresh chain and not the tab.
    const held = await bearerToken(app, juan.email);
    await reset(juan.studentId, { password: NEW_PASSWORD });

    expect(
      (await request(app).get(`${API}/me`).set('Authorization', `Bearer ${held}`)).status,
    ).toBe(200);
  });
});

describe('what a reset refuses', () => {
  it('refuses a secret the sign-up screen would refuse, and writes nothing', async () => {
    const sessionsBefore = fixture.auth.liveSessionCount(juan.id);
    const hashBefore = hashOf(juan.id);

    const response = await reset(juan.studentId, { password: 'shorty' });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details).toEqual([
      { path: 'password', message: PASSWORD_MIN_MESSAGE },
    ]);

    expect(hashOf(juan.id)).toBe(hashBefore);
    expect(fixture.auth.liveSessionCount(juan.id)).toBe(sessionsBefore);
    expect((await signIn(juan.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('refuses a roster row nobody has registered, rather than making a login for it', async () => {
    const orphan = studentRow({
      id: '11111111-2222-4333-8444-555555555555',
      studentNumber: '2026-00999',
      firstName: 'Ninong',
      lastName: 'Unregistered',
    });
    fixture.auth.students.push(orphan);

    const response = await reset(orphan.id, { password: NEW_PASSWORD });

    expect(response.status).toBe(404);
    expect(response.body.error.message).toBe('Student account was not found.');
    expect(fixture.auth.passwordUpdates).toHaveLength(0);
  });

  it('refuses an id that is not a student id', async () => {
    const response = await reset('2026-00001', { password: NEW_PASSWORD });

    // The number is how the office finds a student, but the path takes the roster id, and a
    // malformed id never reaches a query that could answer for somebody else.
    expect(response.status).toBe(422);
    expect(hashOf(juan.id)).toBe(storedHash);
  });

  it('refuses the student their own reset, and nobody else any reset', async () => {
    const studentToken = await bearerToken(app, juan.email);

    const own = await reset(juan.studentId, { password: NEW_PASSWORD }, studentToken);
    expect(own.status).toBe(403);

    const anonymous = await request(app)
      .post(`${API}/students/${juan.studentId}/reset-password`)
      .send({ password: NEW_PASSWORD });
    expect(anonymous.status).toBe(401);

    expect(hashOf(juan.id)).toBe(storedHash);
  });

  it('reaches the login the roster id names, and no other', async () => {
    // A second administrator, exactly like the first: no `student_accounts` row. That absence is the
    // whole protection - the route walks student id -> account -> login, so a login that is not any
    // student's account cannot be named by a path, and the body has no field that could try.
    const otherId = '88888888-7777-4666-8555-444444444444';
    fixture.auth.addUser(
      userRow({
        id: otherId,
        email: 'other.registrar@rh-sti.edu.ph',
        passwordHash: storedHash,
        role: 'admin',
        fullName: 'O. Registrar',
      }),
    );
    expect(fixture.auth.accountStatusFor(otherId)).toBeNull();

    const response = await reset(juan.studentId, {
      password: NEW_PASSWORD,
      userId: otherId,
    });

    expect(response.status).toBe(200);
    expect(await verifyPassword(hashOf(juan.id), NEW_PASSWORD)).toBe(true);
    expect(hashOf(otherId)).toBe(storedHash);
    expect(hashOf(admin.id)).toBe(storedHash);
  });
});
