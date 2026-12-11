import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { REFRESH_COOKIE_NAME } from '../src/modules/auth/refresh-token.js';
import { uniqueEmail, testKnex } from './support/db.js';
import {
  API,
  PASSWORD,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  tokenFor,
} from './support/live-app.js';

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
      dateOfBirth: '2006-01-09',
      address: 'Villaramon, Bacolod City',
      contactNumber: '+63 917 555 0199',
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
        dateOfBirth: '2006-01-09',
        address: 'Villaramon, Bacolod City',
        contactNumber: '+63 917 555 0199',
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

  it('writes every profile answer onto the roster row, in the columns the office reads', async () => {
    const student = await registerStudent(app, {
      seed: 5,
      middleName: 'Dimaandal',
      dateOfBirth: '2006-01-09',
      address: 'Rizal Street, La Carlota City',
      contactNumber: '+63 918 555 0177',
    });

    // The birthday is read back with `to_char`, because the driver hands a `date` column to
    // JavaScript as a Date at local midnight - the same calendar day, but not a string a test can
    // compare without deciding which timezone it believes it is in.
    const rosterRow = await testKnex('students')
      .where({ id: student.studentId })
      .select('*', testKnex.raw(`to_char(date_of_birth, 'YYYY-MM-DD') as birth_day`))
      .first();
    expect(rosterRow).toMatchObject({
      student_number: student.studentNumber,
      first_name: 'Juan',
      middle_name: 'Dimaandal',
      last_name: 'Dela Cruz',
      birth_day: '2006-01-09',
      address: 'Rizal Street, La Carlota City',
      contact_number: '+63 918 555 0177',
    });

    // What the roster does not hold, it holds as null rather than as a blank: `school_email` and
    // `sex` belong to the import, not to this form. Course and year level now
    // belong to neither: sign-up stopped asking, and the application the student fills in next is
    // what carries them - which is where the roster gets them, if it gets them at all. The emergency
    // contact left with them, for the same reason and in the same way: three NULLs, not three blanks.
    expect(rosterRow).toMatchObject({
      school_email: null,
      sex: null,
      course: null,
      year_level: null,
      emergency_contact_name: null,
      emergency_contact_relation: null,
      emergency_contact_number: null,
    });
  });

  it('leaves a middle name nobody typed absent rather than empty', async () => {
    const student = await registerStudent(app, { seed: 6 });

    const rosterRow = await testKnex('students')
      .where({ id: student.studentId })
      .select('middle_name')
      .first<{ middle_name: string | null }>();
    // An empty string in that column would read, years later, as though the registrar had
    // confirmed the student has no middle name.
    expect(rosterRow?.middle_name).toBeNull();
  });

  it('overwrites the names a student corrects at sign-up and keeps the rest of the row', async () => {
    // The state an import leaves behind, with no login attached to it yet. No route can produce
    // it - registration writes the student and the account together - so the row is inserted.
    const [recorded] = await testKnex('students')
      .insert({
        student_number: '2026-05010',
        first_name: 'Nena',
        middle_name: 'Villanueva',
        last_name: 'Bactol',
        course: 'BS Hospitality Management',
      })
      .returning('id');
    const rosterId = String(recorded?.id);

    const student = await registerStudent(app, {
      studentNumber: '2026-05010',
      firstName: 'Neena',
      lastName: 'Bactol-Reyes',
      dateOfBirth: '2005-11-02',
      address: 'Brgy. Alungon, Bacolod City',
      contactNumber: '+63 917 555 0188',
    });

    // The account landed on the row that already existed, instead of beside a new one.
    expect(student.studentId).toBe(rosterId);
    expect(await testKnex('students').where({ student_number: '2026-05010' })).toHaveLength(1);

    const after = await testKnex('students')
      .where({ id: rosterId })
      .select('*', testKnex.raw(`to_char(date_of_birth, 'YYYY-MM-DD') as birth_day`))
      .first();
    // The two names go in as the student typed them - the profile page shows that row, so a
    // correction that stopped at the blank-keeping rule would keep showing the registrar's
    // spelling. The birthday and the contact columns were blank and take the typed answer, and
    // `coalesce(?, col)` on a box the form leaves empty (here: the middle name) keeps the record.
    expect(after).toMatchObject({
      first_name: 'Neena',
      last_name: 'Bactol-Reyes',
      middle_name: 'Villanueva',
      birth_day: '2005-11-02',
      address: 'Brgy. Alungon, Bacolod City',
      contact_number: '+63 917 555 0188',
    });
    // ...and the one column the office had already recorded is still its own.
    expect(after?.course).toBe('BS Hospitality Management');
    // Year level is a blank sign-up no longer offers to fill: the application is what reaches it,
    // and an application has not been written on this row. So are the three contact columns - the
    // office may have recorded somebody to call, or may not, and signing up changes neither answer.
    expect(after?.year_level).toBeNull();
    expect(after).toMatchObject({
      emergency_contact_name: null,
      emergency_contact_relation: null,
      emergency_contact_number: null,
    });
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

describe('signing in with the student number', () => {
  /** The number door, exactly as the login form sends it. */
  function signIn(body: Record<string, unknown>) {
    return request(app)
      .post(`${API}/auth/login`)
      .send({ ...body, password: PASSWORD });
  }

  it('opens the same account the address opens, out of the real rows', async () => {
    const student = await registerStudent(app, { seed: 21 });

    const byNumber = await signIn({ identifier: student.studentNumber });
    expect(byNumber.status).toBe(200);
    expect(byNumber.body.user.id).toBe(student.userId);

    // One account, two doors: the session the number opened carries the address the
    // registration used, because the join landed on the same row the email lookup finds.
    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${byNumber.body.accessToken}`);
    expect(me.body).toMatchObject({
      user: { id: student.userId, email: student.email },
      student: { studentNumber: student.studentNumber, accountStatus: 'pending' },
    });

    // The roster number is what is stored, and the CHECK on `students.student_number` is
    // what makes the pattern the form validates the same pattern the lookup can rely on.
    const roster = await testKnex('students').where({ id: student.studentId }).first();
    expect(roster?.student_number).toBe(student.studentNumber);
  });

  it('answers an unknown number, an unknown address and a wrong password identically', async () => {
    const student = await registerStudent(app, { seed: 22 });

    const unknownNumber = await signIn({ identifier: '2026-98765' });
    const unknownEmail = await signIn({ identifier: 'nobody@rh-sti.edu.ph' });
    const wrongPassword = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: student.studentNumber, password: 'correct horse battery staplE' });

    expect(unknownNumber.status).toBe(401);
    expect(unknownNumber.body).toEqual(unknownEmail.body);
    expect(unknownNumber.body).toEqual(wrongPassword.body);
    expect(unknownNumber.body.error.code).toBe('INVALID_CREDENTIALS');
    // The refusal is about the credential pair, so a probe learns nothing about the roster.
    expect(JSON.stringify(unknownNumber.body)).not.toContain('2026-98765');
    expect(await sessionsOf(student.userId)).toHaveLength(1);
  });

  it('refuses a roster number that no login has claimed', async () => {
    const student = await registerStudent(app, { seed: 23 });

    // The state an office roster is in before the student signs up. No route can produce it -
    // registration writes the student and the account in one transaction - so the row is
    // inserted here, and the resolution chain is what the test is about.
    const unclaimed = await testKnex('students')
      .insert({ student_number: '2026-98765', first_name: 'Aling', last_name: 'Naku' })
      .returning('id');
    const links = await testKnex('student_accounts')
      .where({ student_id: String(unclaimed[0]?.id) })
      .select('*');
    expect(links).toEqual([]);

    const attempt = await signIn({ identifier: '2026-98765' });

    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe('INVALID_CREDENTIALS');
    // And it did not fall through to somebody else's account.
    expect(await sessionsOf(student.userId)).toHaveLength(1);
  });

  it('refuses the number door for a login that was soft-deleted, as it refuses the address door', async () => {
    const student = await registerStudent(app, { seed: 24 });

    // The login row is only hidden, never removed, so the account and the roster row are still
    // there and the resolution chain still finds them. `users.findById` filters `deleted_at`,
    // and that filter is the thing this test is about.
    await testKnex('users').where({ id: student.userId }).update({ deleted_at: testKnex.fn.now() });

    const byNumber = await signIn({ identifier: student.studentNumber });
    const byEmail = await signIn({ identifier: student.email });

    expect(byNumber.status).toBe(401);
    expect(byNumber.body).toEqual(byEmail.body);
  });

  it('refuses a withdrawn roster row even while its account and login are intact', async () => {
    const student = await registerStudent(app, { seed: 25 });

    // Requirement: a student who left keeps their ID history, so the row stays with
    // `deleted_at` set. `students.findByNumber` filters it, and the login must inherit that
    // filter rather than look the number up unfiltered.
    await testKnex('students')
      .where({ id: student.studentId })
      .update({ deleted_at: testKnex.fn.now() });

    const attempt = await signIn({ identifier: student.studentNumber });

    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe('INVALID_CREDENTIALS');
    // The address still works - withdrawal is an academic fact, not a security one, and login
    // is decided by `users`. This asserts the existing policy rather than inventing a new one.
    expect((await signIn({ identifier: student.email })).status).toBe(200);
  });

  it('applies the existing account policy to the number door', async () => {
    const student = await registerStudent(app, { seed: 26 });

    // Disabled is the one account state that stops a login today, and it stops it the same way
    // whichever door was used. `rejected` and `pending` are not login questions at all, which is
    // the existing policy this change deliberately does not alter.
    await testKnex('users').where({ id: student.userId }).update({ is_active: false });

    const byNumber = await signIn({ identifier: student.studentNumber });
    const byEmail = await signIn({ identifier: student.email });

    expect(byNumber.status).toBe(401);
    expect(byNumber.body.error.code).toBe('ACCOUNT_DISABLED');
    expect(byNumber.body).toEqual(byEmail.body);
  });

  it('cannot resolve one number to two accounts, because the schema refuses the second', async () => {
    const student = await registerStudent(app, { seed: 27 });

    // The ambiguity case, answered by PostgreSQL rather than by the repository: the two unique
    // constraints sit exactly on the columns the resolution walks, so the chain has one answer
    // or none. Anything else would be a login that picks a user at random.
    await expect(
      testKnex('students').insert({
        student_number: student.studentNumber,
        first_name: 'Twins',
        last_name: 'Terrible',
      }),
    ).rejects.toMatchObject({ code: '23505' });

    await expect(
      testKnex('student_accounts').insert({
        user_id: student.userId,
        student_id: student.studentId,
      }),
    ).rejects.toMatchObject({ code: '23505' });

    const resolved = await testKnex('student_accounts as links')
      .join('students as s', 's.id', 'links.student_id')
      .where('s.student_number', student.studentNumber)
      .select('links.user_id');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.user_id).toBe(student.userId);
  });

  it('leaves the administrator door on the address alone', async () => {
    const admin = await seedAdmin(app);

    // An administrator has no roster row, so the number door has nothing to say about them:
    // it must not become a second way in, and it must not hint that they are missing one.
    const byNumber = await signIn({ identifier: admin.email });
    expect(byNumber.status).toBe(200);
    expect(byNumber.body.user.role).toBe('admin');

    const missing = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: '2026-00001', password: PASSWORD });
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('INVALID_CREDENTIALS');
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
