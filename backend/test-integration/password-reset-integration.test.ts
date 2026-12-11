import type { Express } from 'express';
import request from 'supertest';
import { PASSWORD_MIN_MESSAGE } from '@rh-sti/shared';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from './support/db.js';
import {
  assertTestDatabaseForLocks,
  gateRows,
  waitForBlockedBackends,
} from './support/lock-gate.js';
import { API, PASSWORD, makeLiveApp, registerStudent, seedAdmin } from './support/live-app.js';

/**
 * The administrator's password reset as the database sees it.
 *
 * Three claims can only be made against real rows, and they are the reason this file exists:
 * `users.password_hash` and the spending of `refresh_tokens` are one transaction, so no reader
 * ever sees a secret that has changed while the sessions it opened were still live; the digest
 * that lands in the column is argon2 and not anything derived from the typed text; and the two
 * columns ADM-3 made each other's consequence - `student_accounts.status` and `users.is_active` -
 * are not on this route's write list at all. The third is the one a fake would let slip: a fake
 * only derives the lock where its author told it to, and a reset that also "helpfully" reopened a
 * disabled login would satisfy a response-only test.
 *
 * `resetTestData` truncates the identity tables before every test, so each test registers the
 * student whose rows it asserts on.
 */

const NEW_PASSWORD = 'a completely new secret phrase';

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to rewrite passwords against "${name}".`);
  }
});

type LoginState = {
  status: string;
  is_active: boolean;
  password_hash: string;
  live_tokens: number;
  spent_tokens: number;
};

/** The four facts one reset touches, read straight off the tables. */
async function stateOf(userId: string): Promise<LoginState> {
  const probe = await testKnex.raw<{ rows: LoginState[] }>(
    `SELECT a.status,
            u.is_active,
            u.password_hash,
            (SELECT count(*)
               FROM refresh_tokens t
              WHERE t.user_id = u.id AND t.revoked_at IS NULL) AS live_tokens,
            (SELECT count(*)
               FROM refresh_tokens t
              WHERE t.user_id = u.id AND t.revoked_at IS NOT NULL) AS spent_tokens
       FROM student_accounts a
       JOIN users u ON u.id = a.user_id
      WHERE u.id = ?`,
    [userId],
  );

  const row = probe.rows[0];
  if (!row) throw new Error(`No student account for user ${userId}.`);
  return { ...row, live_tokens: Number(row.live_tokens), spent_tokens: Number(row.spent_tokens) };
}

function resetPassword(token: string, studentId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/students/${studentId}/reset-password`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function signIn(email: string, password: string) {
  return request(app).post(`${API}/auth/login`).send({ email, password });
}

describe('what a reset writes', () => {
  it('replaces the digest and spends the secret the student had', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 51, firstName: 'Juan', lastName: 'Baclayan' });
    const before = await stateOf(juan.userId);

    const response = await resetPassword(admin.token, juan.studentId, { password: NEW_PASSWORD });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ revokedSessions: 1 });

    const after = await stateOf(juan.userId);
    expect(after.password_hash).not.toBe(before.password_hash);
    expect(after.password_hash.startsWith('$argon2id$')).toBe(true);

    expect((await signIn(juan.email, PASSWORD)).status).toBe(401);
    expect((await signIn(juan.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('ends every live token in the same transaction that changed the digest', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 52, firstName: 'Pedro', lastName: 'Quimbo' });
    // A second sign-in, so the reset has more than the registration cookie to close.
    await signIn(juan.email, PASSWORD);

    expect((await stateOf(juan.userId)).live_tokens).toBe(2);

    expect(
      (await resetPassword(admin.token, juan.studentId, { password: NEW_PASSWORD })).status,
    ).toBe(200);

    const after = await stateOf(juan.userId);
    expect(after.live_tokens).toBe(0);
    expect(after.spent_tokens).toBe(2);

    // The cookie registration handed out is now worth nothing, which is the part a response count
    // alone cannot prove: the rows it would have rotated are revoked, not merely unlisted.
    const renewal = await request(app).post(`${API}/auth/refresh`).set('Cookie', juan.cookie);
    expect(renewal.status).toBe(401);
  });

  it('leaves the badge and the login lock off its write list', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 53, firstName: 'Liza', lastName: 'Batan' });

    await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ status: 'verified' });

    const before = await stateOf(juan.userId);
    expect(
      (await resetPassword(admin.token, juan.studentId, { password: NEW_PASSWORD })).status,
    ).toBe(200);

    const after = await stateOf(juan.userId);
    expect(after.status).toBe('verified');
    expect(after.is_active).toBe(true);
    // The predicate ADM-3 made true for every row in the database, re-checked on this one.
    expect(after.is_active).toBe(after.status !== 'disabled');
    expect(after.password_hash).not.toBe(before.password_hash);
  });

  it('does not reopen a login the office shut', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 54,
      firstName: 'Nonoy',
      lastName: 'Villanueva',
    });

    await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ status: 'disabled' });

    expect(
      (await resetPassword(admin.token, juan.studentId, { password: NEW_PASSWORD })).status,
    ).toBe(200);

    const state = await stateOf(juan.userId);
    expect(state).toMatchObject({ status: 'disabled', is_active: false });

    // The new secret is real - the login gets past the hash and is stopped by the lock, which is
    // the only ordering that could not be faked by a reset that refused to write anything.
    const attempt = await signIn(juan.email, NEW_PASSWORD);
    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('leaves every other login alone', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 55, firstName: 'Romy', lastName: 'Sarmiento' });
    const maria = await registerStudent(app, { seed: 56, firstName: 'Imelda', lastName: 'Marcos' });

    const mariaBefore = await stateOf(maria.userId);

    expect(
      (await resetPassword(admin.token, juan.studentId, { password: NEW_PASSWORD })).status,
    ).toBe(200);

    expect(await stateOf(maria.userId)).toEqual(mariaBefore);
    expect((await signIn(maria.email, PASSWORD)).status).toBe(200);
    // The office is still signed in to finish the job it just did.
    expect(
      (await request(app).get(`${API}/students`).set('Authorization', `Bearer ${admin.token}`))
        .status,
    ).toBe(200);
  });
});

describe('what a reset refuses, in the database too', () => {
  it('writes nothing for a secret the server will not accept', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 57, firstName: 'Cory', lastName: 'Dimagiba' });
    const before = await stateOf(juan.userId);

    const response = await resetPassword(admin.token, juan.studentId, { password: 'shorty' });

    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual([
      { path: 'password', message: PASSWORD_MIN_MESSAGE },
    ]);
    expect(await stateOf(juan.userId)).toEqual(before);
    expect((await signIn(juan.email, PASSWORD)).status).toBe(200);
  });

  it('refuses a student the reset, and answers 404 for a roster row with no login', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 58, firstName: 'Erwin', lastName: 'Gala' });
    const before = await stateOf(juan.userId);

    const own = await resetPassword(juan.token, juan.studentId, { password: NEW_PASSWORD });
    expect(own.status).toBe(403);

    const orphanStudent = await testKnex('students')
      .insert({
        student_number: '2026-00958',
        first_name: 'Nobody',
        last_name: 'Registered',
      })
      .returning('id');
    const orphanId = String((orphanStudent as { id: string }[])[0]?.id);

    const missing = await resetPassword(admin.token, orphanId, { password: NEW_PASSWORD });
    expect(missing.status).toBe(404);

    expect(await stateOf(juan.userId)).toEqual(before);
    expect((await signIn(juan.email, PASSWORD)).status).toBe(200);
  });
});

describe('when the reset has to wait', () => {
  it('waits for the login it is about to rewrite, and writes nothing while it waits', async () => {
    await assertTestDatabaseForLocks();

    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 59, firstName: 'Tony', lastName: 'Coronel' });
    const before = await stateOf(juan.userId);

    // The first lock the transaction takes is the login's own row, which is what this gate holds,
    // so the digest and the token rows below cannot have been reached yet.
    const gate = await gateRows('users', [juan.userId]);
    const inflight = Promise.resolve(
      resetPassword(admin.token, juan.studentId, { password: NEW_PASSWORD }),
    );

    try {
      await waitForBlockedBackends(gate.pid, 1, '%for update%');

      // No sign-in while the gate is up: a successful login writes `users.last_login_at`, which is
      // the very lock this gate holds, so it would queue behind the reset instead of proving
      // anything about it. An MVCC read blocks for nobody, and it is the proof.
      const waiting = await stateOf(juan.userId);
      expect(waiting.password_hash).toBe(before.password_hash);
      expect(waiting.live_tokens).toBe(1);
    } finally {
      await gate.release();
    }

    const response = await inflight;
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ revokedSessions: 1 });
    expect(await stateOf(juan.userId)).toMatchObject({ live_tokens: 0 });
  });
});
