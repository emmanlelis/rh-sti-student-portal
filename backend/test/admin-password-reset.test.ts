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

/**
 * What the office's own credential reset does, and how narrowly it is aimed.
 *
 * This is the second credential write that does not ask for the secret it replaces, and the only one
 * where the account being rewritten is the one holding the pen. So the claims here come in two sets.
 * The first is what every reset owes: the new secret opens the login, the old one does not, and what
 * is stored is a digest rather than what somebody typed. The second is what is new here - the write
 * carries no target at all. It cannot name another account through the path or the body, and it signs
 * the caller out of the browser that pressed the button, which the student reset explicitly does not
 * do. Ruled on 2026-11-24, when the Admin accounts section was built on one administrator's account.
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

async function reset(body: Record<string, unknown>, token?: string) {
  return request(app)
    .post(`${API}/auth/admin/reset-password`)
    .set('Authorization', `Bearer ${token ?? (await bearerToken(app, admin.email))}`)
    .send(body);
}

function hashOf(userId: string): string {
  const user = fixture.auth.users.find((row) => row.id === userId);
  if (!user) throw new Error(`No fixture login for ${userId}.`);
  return user.passwordHash;
}

function signIn(email: string, password: string) {
  return request(app).post(`${API}/auth/login`).send({ email, password });
}

describe('what the administrator’s own reset writes', () => {
  it('opens the account with the new secret and shuts it with the old one', async () => {
    const response = await reset({ password: NEW_PASSWORD });

    expect(response.status).toBe(200);
    expect(response.body.reauthRequired).toBe(true);

    expect((await signIn(admin.email, TEST_PASSWORD)).status).toBe(401);
    expect((await signIn(admin.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('stores what the server computed, never what the office typed', async () => {
    const updatesBefore = fixture.auth.passwordUpdates.length;

    await reset({ password: NEW_PASSWORD });

    const stored = hashOf(admin.id);
    expect(stored).not.toContain(NEW_PASSWORD);
    expect(await verifyPassword(stored, NEW_PASSWORD)).toBe(true);
    expect(await verifyPassword(stored, TEST_PASSWORD)).toBe(false);

    // One write, and the record of it names the login that asked for it.
    expect(fixture.auth.passwordUpdates).toHaveLength(updatesBefore + 1);
    expect(fixture.auth.passwordUpdates.at(-1)?.userId).toBe(admin.id);
  });

  it('signs the caller out of every browser, including the one that asked', async () => {
    // The ruling, not a side effect: the account is closed everywhere the old secret was accepted,
    // and the tab that pressed Confirm is one of those places. The other logins in the fixture are
    // untouched, which is what makes the count below an answer rather than a reset of the world.
    const calling = await bearerToken(app, admin.email);
    await bearerToken(app, admin.email);
    await bearerToken(app, juan.email);
    await bearerToken(app, maria.email);

    expect(fixture.auth.liveSessionCount(admin.id)).toBe(2);

    const response = await reset({ password: NEW_PASSWORD }, calling);

    expect(response.body.revokedSessions).toBe(2);
    expect(fixture.auth.liveSessionCount(admin.id)).toBe(0);
    expect(fixture.auth.liveSessionCount(juan.id)).toBe(1);
    expect(fixture.auth.liveSessionCount(maria.id)).toBe(1);
  });
});

describe('what the administrator’s own reset refuses', () => {
  it('refuses a student, and refuses nobody at all', async () => {
    const studentToken = await bearerToken(app, juan.email);

    expect((await reset({ password: NEW_PASSWORD }, studentToken)).status).toBe(403);

    const anonymous = await request(app)
      .post(`${API}/auth/admin/reset-password`)
      .send({ password: NEW_PASSWORD });
    expect(anonymous.status).toBe(401);

    expect(hashOf(admin.id)).toBe(storedHash);
    expect(hashOf(juan.id)).toBe(storedHash);
    expect(fixture.auth.passwordUpdates).toHaveLength(0);
  });

  it('refuses a secret the sign-up screen would refuse, and writes nothing', async () => {
    const response = await reset({ password: 'shorty' });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details).toEqual([
      { path: 'password', message: PASSWORD_MIN_MESSAGE },
    ]);

    // Nothing is asked for, so nothing is checked against: an empty body is the same refusal, not a
    // blank secret.
    expect((await reset({})).status).toBe(422);

    expect(hashOf(admin.id)).toBe(storedHash);
    expect((await signIn(admin.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('settles the caller’s credential and nobody else’s, whatever the body names', async () => {
    // The target is the subject of a verified token. A body field is read by no line of this route,
    // so the request that tries to aim the write at a student lands on the administrator who sent it.
    const response = await reset({
      password: NEW_PASSWORD,
      userId: juan.id,
      studentId: juan.studentId,
      email: juan.email,
    });

    expect(response.status).toBe(200);
    expect(await verifyPassword(hashOf(admin.id), NEW_PASSWORD)).toBe(true);
    expect(hashOf(juan.id)).toBe(storedHash);
    expect(hashOf(maria.id)).toBe(storedHash);
  });

  it('refuses an account the token outlived, instead of rewriting a stranger’s secret', async () => {
    const held = await bearerToken(app, admin.email);
    fixture.auth.users.splice(
      fixture.auth.users.findIndex((row) => row.id === admin.id),
      1,
    );

    const response = await reset({ password: NEW_PASSWORD }, held);

    expect(response.status).toBe(401);
    expect(fixture.auth.passwordUpdates).toHaveLength(0);
  });
});
