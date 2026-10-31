import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { REFRESH_COOKIE_NAME } from '../src/modules/auth/refresh-token.js';
import { uniqueEmail, testKnex } from './support/db.js';
import { API, PASSWORD, makeLiveApp, registerStudent, tokenFor } from './support/live-app.js';

/**
 * Identity on a real server: argon2 digests that come back out of a column, refresh tokens
 * that rotate through a real table, and a registration that either writes three rows or
 * writes none.
 *
 * The in-memory auth fake in `backend/test` models uniqueness on email and student number,
 * but it cannot model a transaction rollback, a `timestamptz` default, or the CHECK that
 * refuses a `verified` account with nobody who verified it. Those are what this file checks.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

function cookieOf(response: request.Response): string {
  const raw = response.headers['set-cookie'];
  const cookie = Array.isArray(raw) ? String(raw[0]) : String(raw ?? '');
  expect(cookie).toContain(`${REFRESH_COOKIE_NAME}=`);
  return cookie;
}

function tokenValueOf(cookie: string): string {
  const pair = cookie.split(';')[0] ?? '';
  return pair.slice(pair.indexOf('=') + 1);
}

async function sessionsOf(userId: string) {
  return testKnex('refresh_tokens').where({ user_id: userId }).select('*');
}

describe('registration writes the identity graph or nothing', () => {
  it('creates the user, the student and a pending account, all consistent', async () => {
    const student = await registerStudent(app, { seed: 1, firstName: 'Maria', lastName: 'Santos' });

    const user = await testKnex('users').where({ id: student.userId }).first();
    expect(user).toMatchObject({ role: 'student', is_active: true, full_name: 'Maria Santos' });
    expect(String(user?.password_hash)).toMatch(/^\$argon2id\$/);
    // Registration opens a session but is not a successful login, so the column stays null
    // until someone actually proves the password.
    expect(user?.last_login_at).toBeNull();

    const account = await testKnex('student_accounts').where({ user_id: student.userId }).first();
    expect(account).toMatchObject({ status: 'pending', student_id: student.studentId });
    // The coherence CHECK would reject this row if a verified account had nobody who
    // verified it, so a pending account is the only shape registration can legally leave.
    expect(account?.verified_at).toBeNull();
    expect(account?.verified_by).toBeNull();

    const rosterRow = await testKnex('students').where({ id: student.studentId }).first();
    expect(rosterRow).toMatchObject({ student_number: student.studentNumber });
  });

  it('stores the email lowercased, because the column CHECK insists on it', async () => {
    const typed = `UpPer.MixedCase@rh-sti.edu.ph`;
    const student = await registerStudent(app, { seed: 2, email: typed });

    const stored = await testKnex('users').where({ id: student.userId }).select('email').first();
    // `users_email_normalized` rejects anything but the lowercase form, so a route that forgot
    // to normalise would fail the insert rather than store a second spelling of the address.
    expect(String(stored?.email)).toBe('upper.mixedcase@rh-sti.edu.ph');

    // The lookup normalises too, so the student who typed the capitals still gets in.
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: typed, password: PASSWORD });
    expect(login.status).toBe(200);
  });

  it('leaves no orphan student row when the email is already taken', async () => {
    const first = await registerStudent(app, { seed: 3, studentNumber: '2026-05001' });

    const attempt = await request(app).post(`${API}/auth/register`).send({
      studentNumber: '2026-05002',
      firstName: 'Colin',
      lastName: 'Reyes',
      email: first.email,
      password: PASSWORD,
      confirmPassword: PASSWORD,
    });

    expect(attempt.status).toBe(409);
    expect(attempt.body.error.code).toBe('EMAIL_IN_USE');

    // The transaction is the only thing that keeps this clean: 2026-05002 was inserted inside
    // it before the email collision, and the fake repository has no equivalent of a rollback.
    expect(await testKnex('students').where({ student_number: '2026-05002' })).toHaveLength(0);
    expect(await testKnex('users').where({ id: first.userId })).toHaveLength(1);
    expect(await testKnex('students')).toHaveLength(1);
    expect(await testKnex('student_accounts')).toHaveLength(1);
  });

  it('refuses a second account for the same student number, and keeps the first intact', async () => {
    const first = await registerStudent(app, { seed: 4, studentNumber: '2026-05003' });

    const attempt = await request(app)
      .post(`${API}/auth/register`)
      .send({
        studentNumber: '2026-05003',
        firstName: 'Colin',
        lastName: 'Reyes',
        email: uniqueEmail('colin'),
        password: PASSWORD,
        confirmPassword: PASSWORD,
      });

    expect(attempt.status).toBe(409);
    expect(attempt.body.error.code).toBe('STUDENT_NUMBER_IN_USE');

    const accounts = await testKnex('student_accounts')
      .where({ user_id: first.userId })
      .select('*');
    expect(accounts).toHaveLength(1);
    // Reusing an existing roster row is allowed; a second account for it is not, and the
    // failed insert must not have created a student either.
    expect(await testKnex('students')).toHaveLength(1);
    expect(await testKnex('users').where({ email: first.email })).toHaveLength(1);
  });
});

describe('logging in against the stored digest', () => {
  it('accepts the right password and rejects a near miss', async () => {
    const student = await registerStudent(app, { seed: 5 });

    const good = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: PASSWORD });
    expect(good.status).toBe(200);

    const bad = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: 'correct horse battery staplE' });
    expect(bad.status).toBe(401);
    expect(JSON.stringify(bad.body)).not.toContain('argon2');

    // Only a timestamp changes on the row: the digest is never rewritten by a login.
    const user = await testKnex('users').where({ id: student.userId }).first();
    expect(user?.last_login_at).toBeInstanceOf(Date);
  });

  it('keeps the raw refresh token out of the database', async () => {
    const student = await registerStudent(app, { seed: 6 });
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: PASSWORD });

    const raw = tokenValueOf(cookieOf(login));
    const rows = await sessionsOf(student.userId);
    // One session from registration and one from this login; neither stores the cookie value.
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((row) => /^[0-9a-f]{64}$/.test(String(row.token_hash)))).toBe(true);
    expect(rows.some((row) => row.token_hash === raw)).toBe(false);
    expect(JSON.stringify(rows)).not.toContain(raw);
  });
});

describe('refresh rotation and revocation on real rows', () => {
  it('rotates the family and revokes the whole lineage when the old token is replayed', async () => {
    const student = await registerStudent(app, { seed: 7 });
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: PASSWORD });
    const firstCookie = cookieOf(login);

    const refreshed = await request(app).post(`${API}/auth/refresh`).set('Cookie', firstCookie);
    expect(refreshed.status).toBe(200);

    const replayed = await request(app).post(`${API}/auth/refresh`).set('Cookie', firstCookie);
    expect(replayed.status).toBe(401);

    const rows = await sessionsOf(student.userId);
    const live = rows.filter((row) => row.revoked_at === null);

    // Reuse is the theft signal, so the whole lineage dies - including the successor the
    // replayed token had just produced. Registration opened a separate lineage for the same
    // user, and that one is untouched: revocation is scoped to the family, not the account.
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(live).toHaveLength(1);
    expect(rows.filter((row) => row.family_id === live[0]?.family_id)).toHaveLength(1);
  });

  it('revokes every other session when the password changes', async () => {
    const student = await registerStudent(app, { seed: 8 });

    const other = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: PASSWORD });
    expect(other.status).toBe(200);

    const change = await request(app)
      .post(`${API}/auth/change-password`)
      .set('Authorization', `Bearer ${other.body.accessToken}`)
      .send({
        currentPassword: PASSWORD,
        newPassword: 'a-replacement-secret-long-enough',
        confirmPassword: 'a-replacement-secret-long-enough',
      });
    expect(change.status).toBe(200);
    // Registration issued one session and this login another, so both are reported dead.
    expect(change.body).toMatchObject({ reauthRequired: true, revokedSessions: 2 });

    const rows = await sessionsOf(student.userId);
    expect(rows.filter((row) => row.revoked_at === null)).toHaveLength(0);

    // The new password is the only one that works afterwards, and it is a fresh digest.
    const stale = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: PASSWORD });
    expect(stale.status).toBe(401);

    const fresh = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: 'a-replacement-secret-long-enough' });
    expect(fresh.status).toBe(200);

    const digest = await testKnex('users')
      .where({ id: student.userId })
      .select('password_hash')
      .first();
    expect(String(digest?.password_hash)).toMatch(/^\$argon2id\$/);
  });
});

describe('authorisation reads the rows, not the fakes', () => {
  it('gives an administrator the roster and refuses the same to a student', async () => {
    const student = await registerStudent(app, { seed: 9 });
    const admin = await registerStudent(app, { seed: 10 });
    await testKnex('users').update({ role: 'admin' }).where({ id: admin.userId });

    const asStudent = await request(app)
      .get(`${API}/students`)
      .set('Authorization', `Bearer ${student.token}`);
    expect(asStudent.status).toBe(403);

    const adminToken = await tokenFor(app, admin.email);
    const asAdmin = await request(app)
      .get(`${API}/students?perPage=50`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.total).toBe(2);
    expect(asAdmin.body.items.map((item: { studentNumber: string }) => item.studentNumber)).toEqual(
      expect.arrayContaining([student.studentNumber, admin.studentNumber]),
    );
  });

  it('lets an administrator verify the account and records who did it', async () => {
    const student = await registerStudent(app, { seed: 11 });
    const admin = await registerStudent(app, { seed: 12 });
    await testKnex('users').update({ role: 'admin' }).where({ id: admin.userId });
    const adminToken = await tokenFor(app, admin.email);

    const verified = await request(app)
      .patch(`${API}/students/${student.studentId}/account`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'verified' });

    expect(verified.status).toBe(200);
    expect(verified.body.account).toMatchObject({ status: 'verified' });
    expect(verified.body.account.verifiedAt).toBeTypeOf('string');

    const account = await testKnex('student_accounts').where({ user_id: student.userId }).first();
    expect(account?.status).toBe('verified');
    // The CHECK on this table requires verified_by for a verified row, so a route that forgot
    // to write it would have failed the update instead of passing quietly.
    expect(account?.verified_by).toBe(admin.userId);
  });

  it('refuses a student who tries to verify their own account', async () => {
    const student = await registerStudent(app, { seed: 13 });

    const attempt = await request(app)
      .patch(`${API}/students/${student.studentId}/account`)
      .set('Authorization', `Bearer ${student.token}`)
      .send({ status: 'verified' });

    expect(attempt.status).toBe(403);
    const account = await testKnex('student_accounts').where({ user_id: student.userId }).first();
    expect(account?.status).toBe('pending');
  });
});
