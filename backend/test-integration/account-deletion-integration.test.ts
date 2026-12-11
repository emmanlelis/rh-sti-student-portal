import type { Express } from 'express';
import type { Knex } from 'knex';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../src/http/errors.js';
import { down as dropDeletionsLedger } from '../src/db/migrations/20261114000002_account_deletions.js';
import { sqlErrorCode, testKnex } from './support/db.js';
import { assertTestDatabaseForLocks, gateRows, race } from './support/lock-gate.js';
import {
  API,
  PASSWORD,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  setEmergencyContact,
  upload,
  verifyStudent,
  type RegisteredStudent,
} from './support/live-app.js';
import {
  createEligibleReplacementFixture,
  createReleasedCardFixture,
} from './support/replacement-fixture.js';
import { jpegBuffer } from '../test/support/image-fixtures.js';

/**
 * ADM-5H - the withdrawal, and what a soft delete owes PostgreSQL.
 *
 * `backend/test/account-deletion.test.ts` proves the route's vocabulary, the order of the guards and
 * the shape of the ledger on an in-memory repository. What it cannot prove is anything about rows,
 * because the fake models the identity tables only: no application, no document, no card, and no
 * unique index to collide with. Five kinds of claim need the database, and they are the reason this
 * file exists.
 *
 * - **the rows survive.** Until 2026-11-30 this file proved the opposite - a student with a draft, a
 *   real photograph, a released card or an open replacement could not be deleted, and
 *   `ACCOUNT_HAS_PAPERWORK` named which table held the row. That guard is gone: a withdrawal destroys
 *   nothing, so nothing on file can hold the account in place. Here each of those states is reached
 *   through the routes that produce it and then withdrawn, and the proof is that the table still
 *   holds all of it - the card reads `released`, the document rows carry the keys they were written
 *   with, the filing is still `open`.
 * - **the hiding is a column, not a delete.** `students.deleted_at` is set and the row count is
 *   unchanged; every read in the module walks `WHERE deleted_at IS NULL`, which is why the roster, the
 *   account detail and even the withdrawn student's own record read answer as though the person were
 *   gone. A restore has one column to clear, and the student's own secret still opens the door - the
 *   thing the old hard delete could not offer.
 * - **the reservation is the schema's.** `users_email_unique` and `students_number_unique` are unique
 *   over the table rather than over its live rows, so a withdrawn account keeps both bound, and a
 *   sign-up that reaches either is answered with the same 409 the office gets for a student who is
 *   still on the roster. The number case runs past the filtered pre-read and dies on the index; that
 *   it arrives as a conflict rather than a 500 is a `registerStudent` catch, and this is the only tier
 *   where the index exists to be found.
 * - **one transaction really is one transaction, and the ledger is append-only in it.** The record, the
 *   two updates and the revocation commit together; the trigger refuses an UPDATE afterwards and lets
 *   the referential blanking of a departed administrator's name through `pg_trigger_depth() > 1`.
 * - **the shelf's `restorable` is SQL no fake answers.** The two `NOT EXISTS` clauses (a restored row
 *   leaves the list; only the newest entry per student is listed) and the `EXISTS` over `students` that
 *   distinguishes a withdrawal from an erasure all run here, across rows the deletion wrote.
 *
 * The lock is the other thing the fake cannot hold: two administrators pressing the same button queue
 * behind `FOR UPDATE` on the roster row, and the second one is answered with a conflict rather than a
 * second entry. Note the reversal - under the hard delete the loser got a 404 because the row was gone;
 * under the withdrawal the row is *there*, marked, and what the loser finds is `already_deleted`.
 *
 * The RFID source is proved in `backend/test-integration-rfid/`, which is the only project that can
 * commit an assignment without breaking this harness's own `TRUNCATE … CASCADE`. Its share of the
 * reversal is the same as this file's: the withdrawal no longer refuses a tagged student, and the
 * credential stays live behind a hidden roster row.
 *
 * `resetTestData` truncates the identity and workflow tables before every test, and empties the storage
 * volume, so an administrator cannot be shared between two of them and a document row's key is a fact
 * about this test's file.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to withdraw accounts against "${name}".`);
  }
});

type Row = Record<string, unknown>;

function remove(studentId: string, token: string) {
  return request(app)
    .delete(`${API}/students/${studentId}`)
    .set('Authorization', `Bearer ${token}`);
}

function restore(studentId: string, token: string) {
  return request(app)
    .post(`${API}/students/${studentId}/restore`)
    .set('Authorization', `Bearer ${token}`);
}

function erase(studentId: string, token: string) {
  return request(app)
    .delete(`${API}/students/${studentId}/purge`)
    .set('Authorization', `Bearer ${token}`);
}

function shelf(token: string, query = '') {
  return request(app)
    .get(`${API}/account-deletions${query}`)
    .set('Authorization', `Bearer ${token}`);
}

async function countOf(table: string, where: Row): Promise<number> {
  const rows = await testKnex(table).where(where).count('id as count');
  return Number((rows[0] as { count: string | number }).count);
}

async function countAll(table: string): Promise<number> {
  const rows = await testKnex(table).count('id as count');
  return Number((rows[0] as { count: string | number }).count);
}

/** Sign-ups that the test expects to be refused still need the raw response. */
function signUp(body: Row) {
  return request(app).post(`${API}/auth/register`).send(body);
}

/** The sign-ins the withdrawal is supposed to end: rows that have not been revoked. */
async function liveSessions(userId: string): Promise<number> {
  const rows = await testKnex('refresh_tokens')
    .where({ user_id: userId })
    .whereNull('revoked_at')
    .count('id as count');
  return Number((rows[0] as { count: string | number }).count);
}

/** Everything the withdrawal touches, read back as row counts - all of which stay at one. */
async function footprint(student: RegisteredStudent): Promise<Row> {
  return {
    users: await countOf('users', { id: student.userId }),
    students: await countOf('students', { id: student.studentId }),
    accounts: await countOf('student_accounts', { user_id: student.userId }),
    sessions: await countOf('refresh_tokens', { user_id: student.userId }),
    ledger: await countOf('account_deletions', { student_id: student.studentId }),
  };
}

async function ledgerRow(studentId: string): Promise<Row | undefined> {
  return testKnex('account_deletions').where({ student_id: studentId }).first<Row>();
}

/** The mark itself, rather than the row's presence: a withdrawal is a column, not a delete. */
async function withdrawnAt(studentId: string): Promise<Date | null> {
  const row = await testKnex('students')
    .where({ id: studentId })
    .select('deleted_at')
    .first<{ deleted_at: Date | null }>();

  return row?.deleted_at ?? null;
}

/**
 * Run a statement the database is expected to answer to, inside a transaction this harness rolls back.
 *
 * The rollback is not housekeeping: the statements below include a probe that drops the ledger, and a
 * committed withdrawal this file has to undo in order to read the row back afterwards. Both have to be
 * unwound, or the test would end by destroying the rows the next assertion reads.
 *
 * The consequence is that whatever a probe proves has to be read from inside the transaction, before
 * the undo - which is why `run` hands back the row it wants seen, and why the assertions on `value`
 * below are statements about a moment that no longer exists.
 */
async function probe<T>(
  run: (trx: Knex.Transaction) => Promise<T>,
): Promise<{ error: unknown; value: T | undefined }> {
  const trx = await testKnex.transaction();
  let error: unknown = null;
  let value: T | undefined;

  try {
    value = await run(trx);
  } catch (cause) {
    error = cause;
  }

  await trx.rollback();
  return { error, value };
}

describe('the withdrawal, on a student the workflow left paperwork behind', () => {
  it('hides a student holding a draft and two documents, and destroys neither', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 71, firstName: 'Juan', lastName: 'Pasing' });
    const draft = await openDraft(app, juan.token);
    await upload(app, juan.token, draft.id, 'photo', jpegBuffer(220, 280));
    await upload(app, juan.token, draft.id, 'signature', jpegBuffer(260, 90));

    const response = await remove(juan.studentId, office.token);

    // 204, exactly as the hard delete answered, and the sentence that used to explain the refusal is
    // gone with the refusal. What the silence now covers is a file that still exists.
    expect(response.status).toBe(204);
    expect(response.text).toBe('');
    expect(JSON.stringify(response.body)).not.toContain('application');
    expect(JSON.stringify(response.body)).not.toContain('document');

    expect(await footprint(juan)).toEqual({
      users: 1,
      students: 1,
      accounts: 1,
      sessions: 1,
      ledger: 1,
    });
    expect(await countOf('id_applications', { student_id: juan.studentId })).toBe(1);
    expect(await countOf('student_documents', { student_id: juan.studentId })).toBe(2);
    expect(await withdrawnAt(juan.studentId)).toBeInstanceOf(Date);

    // Revoked, not removed: the session row is the audit of a sign-in, and the withdrawal's answer is
    // "the student was using the system", which needs the row to survive to be counted.
    expect(await liveSessions(juan.userId)).toBe(0);
  });

  it('hides a student whose card the office has already handed over, and leaves the card released', async () => {
    const held = await createReleasedCardFixture(app, { seed: 73 });

    const response = await remove(held.studentId, held.admin.token);

    expect(response.status).toBe(204);

    // The three rows the old guard counted, read back as what they were before the click. A card that
    // went to `returned`, or an application that fell back out of the stage the hand-over reached,
    // would mean the withdrawal reached into the workflow - and it is the shelf's Restore that has to
    // be able to undo it.
    const card = await testKnex('id_records')
      .where({ id: held.recordId })
      .first<Row>('status', 'student_id');
    expect(card).toMatchObject({ status: 'released', student_id: held.studentId });
    expect(
      await testKnex('id_applications').where({ id: held.oldApplicationId }).first<Row>('status'),
    ).toMatchObject({ status: 'released' });
    expect(await countOf('student_documents', { student_id: held.studentId })).toBe(2);
    expect(await footprint(held.student)).toMatchObject({ users: 1, students: 1, ledger: 1 });
  });

  it('hides a student with an open replacement request, and resolves nothing', async () => {
    const held = await createEligibleReplacementFixture(app, { seed: 74 });

    const response = await remove(held.studentId, held.admin.token);

    expect(response.status).toBe(204);

    // Stage A's whole state: the old approved application, the new draft, the copied documents, the
    // filing and the card it was filed against. The office that withdrew the account can put the
    // student back and the replacement is still waiting exactly where the student left it.
    const filing = await testKnex('replacement_requests')
      .where({ id: held.requestId })
      .first<Row>('status', 'student_id');
    expect(filing).toMatchObject({ status: 'open', student_id: held.studentId });
    expect(await countOf('id_applications', { student_id: held.studentId })).toBe(2);
    expect(await countOf('student_documents', { student_id: held.studentId })).toBe(4);
  });

  it('answers 404 for a roster row nobody has registered against, and marks nothing withdrawn', async () => {
    const office = await seedAdmin(app);
    const [orphan] = await testKnex('students')
      .insert({
        student_number: '2026-00799',
        first_name: 'Nobody',
        last_name: 'Registered',
      })
      .returning('id');
    const orphanId = String((orphan as { id: string }).id);

    const response = await remove(orphanId, office.token);

    expect(response.status).toBe(404);
    // A roster row is not an account. With the paperwork guard gone this is the only case that
    // separates "hidden, on the shelf" from "never registered", and the ledger is what separates them.
    expect(await countOf('students', { id: orphanId })).toBe(1);
    expect(await withdrawnAt(orphanId)).toBeNull();
    expect(await countOf('account_deletions', { student_id: orphanId })).toBe(0);
  });
});

describe('what the withdrawal writes, and what it leaves alone', () => {
  it('changes two columns, revokes one session, and no row', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 75,
      firstName: 'Marcelo',
      lastName: 'Del Pilar',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
    });
    const draft = await openDraft(app, juan.token);
    await upload(app, juan.token, draft.id, 'photo', jpegBuffer(220, 280));

    const before = await testKnex('users')
      .where({ id: juan.userId })
      .first<Row>('password_hash', 'is_active', 'deleted_at', 'last_login_at');
    const documentBefore = await testKnex('student_documents')
      .where({ student_id: juan.studentId })
      .first<Row>('id', 'storage_key', 'application_id');

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const login = await testKnex('users').where({ id: juan.userId }).first<Row>();
    expect(login).toMatchObject({ is_active: false });

    // The deliberate half: `users.deleted_at` stays NULL. That id is the join target of nine columns
    // the school keeps forever - who reviewed an application, who issued a card, who signed this very
    // ledger - and every one of those tables rejects an UPDATE. Setting the column would make the
    // referential action a refused write and the office's click a 500.
    expect(login?.deleted_at).toBeNull();
    expect(login?.password_hash).toBe(before?.password_hash);

    // Only the mark moved, and the roster row kept everything the office never asked it to forget.
    expect(await withdrawnAt(juan.studentId)).toBeInstanceOf(Date);
    expect(
      await testKnex('students').where({ id: juan.studentId }).first<Row>('address'),
    ).toMatchObject({ address: 'Purok 4, Brgy. San Roque, Bacolod City' });

    const document = await testKnex('student_documents')
      .where({ id: String(documentBefore?.id) })
      .first<Row>();
    expect(document?.storage_key).toBe(documentBefore?.storage_key);
  });

  it('writes one record beside the two updates, with the status the account had reached', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 79,
      firstName: 'Gabriela',
      lastName: 'Silang',
    });
    await verifyStudent(app, office.token, juan.studentId);
    expect(await ledgerRow(juan.studentId)).toBeUndefined();

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const record = await ledgerRow(juan.studentId);
    expect(record).toMatchObject({
      user_id: juan.userId,
      student_id: juan.studentId,
      email: juan.email,
      full_name: 'Gabriela Silang',
      student_number: juan.studentNumber,
      account_status: 'verified',
      deleted_by: office.id,
      deleted_by_role: 'admin',
    });
    expect(record?.deleted_at).toBeInstanceOf(Date);
    expect(await countOf('account_deletions', { student_id: juan.studentId })).toBe(1);
  });

  it('takes the student out of the roster read and out of their own record read', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 84, firstName: 'Eva', lastName: 'Rabat' });
    const maria = await registerStudent(app, { seed: 85, firstName: 'Imelda', lastName: 'Marcos' });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    // The list and the detail both walk `students()`, so the withdrawal needs no change in any read:
    // one column and the whole module stops answering for the person.
    const list = await request(app)
      .get(`${API}/students?page=1&perPage=20`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(list.status).toBe(200);
    expect(list.body.items.map((item: Row) => item.studentNumber)).toEqual([maria.studentNumber]);
    expect(list.body.total).toBe(1);

    const asOffice = await request(app)
      .get(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(asOffice.status).toBe(404);

    // And the student's own: their access token still authenticates - it is signed, unexpired and
    // checked against nobody - so the 404 is the filtered roster read refusing to resolve a person,
    // not a session that ended. `users.is_active` closes the *door*; a token already issued walks to
    // the end of its life, and finds an empty room.
    const asStudent = await request(app)
      .get(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${juan.token}`);
    expect(asStudent.status).toBe(404);
    expect(asStudent.body.error.code).toBe(ERROR_CODES.notFound);

    expect(await countOf('students', { id: juan.studentId })).toBe(1);
  });

  it('keeps the number and the email bound, because the unique indexes are not partial', async () => {
    const office = await seedAdmin(app);
    const first = await registerStudent(app, {
      seed: 82,
      studentNumber: '2026-00820',
      email: 'bound@rh-sti.edu.ph',
      firstName: 'Maria',
      lastName: 'Reopening',
    });

    expect((await remove(first.studentId, office.token)).status).toBe(204);

    // The email door: the address is still a row in `users`, and the index says so.
    const sameEmail = await signUp({
      studentNumber: '2026-00821',
      firstName: 'Maria',
      lastName: 'Other',
      dateOfBirth: '2006-04-21',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
      contactNumber: '+63 917 555 0142',
      email: 'bound@rh-sti.edu.ph',
      password: PASSWORD,
      confirmPassword: PASSWORD,
    });
    expect(sameEmail.status).toBe(409);
    expect(sameEmail.body.error.code).toBe(ERROR_CODES.emailInUse);

    // The number door, and the reason it needs PostgreSQL: sign-up's pre-read goes through the
    // filtered roster, so it sees no row and inserts - and `students_number_unique`, which is unique
    // over the table rather than over its live rows, is what actually answers. Turning that 23505 into
    // this 409 is a catch in `registerStudent` that no other tier can be shown needing.
    const sameNumber = await signUp({
      studentNumber: '2026-00820',
      firstName: 'Maria',
      lastName: 'Other',
      dateOfBirth: '2006-04-21',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
      contactNumber: '+63 917 555 0142',
      email: 'fresh@rh-sti.edu.ph',
      password: PASSWORD,
      confirmPassword: PASSWORD,
    });
    expect(sameNumber.status).toBe(409);
    expect(sameNumber.body.error.code).toBe(ERROR_CODES.studentNumberInUse);

    // Neither refusal wrote anything: the transaction that failed was the whole three-table write, so
    // a withdrawn number does not collect a second roster row from each attempt.
    expect(await countOf('students', { student_number: '2026-00820' })).toBe(1);
    expect(await countOf('users', { email: 'fresh@rh-sti.edu.ph' })).toBe(0);
    expect(await countOf('account_deletions', { student_id: first.studentId })).toBe(1);
  });
});

describe('the sign-ins a withdrawal closes', () => {
  it('answers the email door with the reason and the number door with the ordinary refusal', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 81, firstName: 'Sultan', lastName: 'Kudarat' });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const byEmail = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });

    // `accountDisabled` and not `invalidCredentials`: the secret was right and the login was found.
    // That is only a possible answer because the withdrawal left the row and its hash in place, which
    // is the difference between this route and the one that used to delete them.
    expect(byEmail.status).toBe(401);
    expect(byEmail.body.error.code).toBe(ERROR_CODES.accountDisabled);

    // The two doors are not worded alike, and the asymmetry is the schema's. A student number is
    // walked through `students.findByNumber`, which hides the withdrawn row, so the number door finds
    // no account at all and gives the answer it gives to a number the roster never held.
    const byNumber = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: juan.studentNumber, password: PASSWORD });
    expect(byNumber.status).toBe(401);
    expect(byNumber.body.error.code).toBe(ERROR_CODES.invalidCredentials);
  });

  it('refuses the refresh cookie, and revokes rather than deletes the session', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 86, firstName: 'Ermita', lastName: 'Pete' });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const renewal = await request(app).post(`${API}/auth/refresh`).set('Cookie', juan.cookie);
    expect(renewal.status).toBe(401);

    // The row is the evidence that a sign-in was ended, and `sessionsEnded` in the service's result is
    // counted from rows like this one. A delete would have left the number unanswerable.
    const session = await testKnex('refresh_tokens')
      .where({ user_id: juan.userId })
      .first<Row>('revoked_at');
    expect(session).toBeDefined();
    expect(session?.revoked_at).toBeInstanceOf(Date);
    expect(await liveSessions(juan.userId)).toBe(0);
  });
});

describe('the restoration: the shelf has a way back, in the database', () => {
  it('clears the two columns and hands the student their own secret back', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 87,
      firstName: 'Ricarte',
      lastName: 'Aguinaldo',
    });
    await openDraft(app, juan.token);

    expect((await remove(juan.studentId, office.token)).status).toBe(204);
    const response = await restore(juan.studentId, office.token);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ restored: true });
    expect(await withdrawnAt(juan.studentId)).toBeNull();

    const login = await testKnex('users').where({ id: juan.userId }).first<Row>();
    expect(login).toMatchObject({ is_active: true });

    // The student signs in with the password they set, which the old route could not offer anybody.
    const signedIn = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });
    expect(signedIn.status).toBe(200);

    // ... and the roster read answers again, with the draft still filed behind it: the restore uncovers
    // a student rather than re-creating one.
    const detail = await request(app)
      .get(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(detail.status).toBe(200);
    expect(await countOf('id_applications', { student_id: juan.studentId })).toBe(1);
    expect(await countOf('account_deletions', { student_id: juan.studentId })).toBe(1);
  });

  it('restores the hiding and not the verdict: a disabled account comes back closed', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 88,
      firstName: 'Gregoria',
      lastName: 'de Jesus',
    });

    const disabled = await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${office.token}`)
      .send({ status: 'disabled' });
    expect(disabled.status).toBe(200);

    expect((await remove(juan.studentId, office.token)).status).toBe(204);
    expect((await restore(juan.studentId, office.token)).status).toBe(200);

    // `is_active` is re-derived from `student_accounts.status` inside the transaction rather than
    // remembered from the deletion, so a restore cannot be used to overrule the office's judgement.
    // The column this proves is the one the CHECK on the account row guards.
    const login = await testKnex('users').where({ id: juan.userId }).first<Row>('is_active');
    expect(login).toMatchObject({ is_active: false });

    const attempt = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: PASSWORD });
    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe(ERROR_CODES.accountDisabled);
  });

  it('refuses a restore nobody had to make, and an id the ledger never held', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 89, firstName: 'Antonio', lastName: 'Luna' });

    const never = await restore(juan.studentId, office.token);
    expect(never.status).toBe(409);
    expect(never.body.error.message).toContain('nothing to restore');
    expect(await withdrawnAt(juan.studentId)).toBeNull();

    expect((await remove(juan.studentId, office.token)).status).toBe(204);
    expect((await restore(juan.studentId, office.token)).status).toBe(200);

    // 409 again rather than 200: the second operator's click did not return anybody, and a success
    // would have said it did. The ledger keeps one entry for the one withdrawal.
    expect((await restore(juan.studentId, office.token)).status).toBe(409);
    expect(await countOf('account_deletions', { student_id: juan.studentId })).toBe(1);

    const unknown = await restore('00000000-0000-4000-8000-000000000000', office.token);
    expect(unknown.status).toBe(404);
  });

  it('refuses a verdict on the hidden student and leaves the login shut', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 90,
      firstName: 'Melchora',
      lastName: 'Aquino',
    });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const decision = await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${office.token}`)
      .send({ status: 'verified' });

    // The account row is untouched by the withdrawal - `student_accounts` has no soft-delete column,
    // because the roster row is what hides - so this refusal is made inside the decision transaction,
    // on the locked `students` row. Without it a verify would write `is_active = true` and hand a
    // withdrawn person their login back while the roster still said the student did not exist.
    expect(decision.status).toBe(404);

    const account = await testKnex('student_accounts')
      .where({ student_id: juan.studentId })
      .first<Row>('status', 'verified_by');
    expect(account).toMatchObject({ status: 'pending', verified_by: null });
    expect(
      await testKnex('users').where({ id: juan.userId }).first<Row>('is_active'),
    ).toMatchObject({ is_active: false });
    expect(await withdrawnAt(juan.studentId)).toBeInstanceOf(Date);
  });

  it('hides the shelf row on a restore, and shows only the newest of two withdrawals', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 91,
      firstName: 'Teresa',
      lastName: 'Magbanua',
    });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);
    await pause();

    const first = await shelf(office.token);
    expect(first.body.total).toBe(1);
    expect(first.body.items[0]).toMatchObject({ restorable: true });

    expect((await restore(juan.studentId, office.token)).status).toBe(200);

    // The first `NOT EXISTS`: the ledger still holds the entry - a restoration destroys nothing - and
    // the shelf stops listing it, because the row it describes came back.
    expect(await countOf('account_deletions', { student_id: juan.studentId })).toBe(1);
    expect((await shelf(office.token)).body).toMatchObject({ items: [], total: 0 });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    // The second `NOT EXISTS`, over the row-value comparison `(deleted_at, id) >`: two entries, one
    // shelf row, and it is the act the office can still undo rather than the history of the first.
    const again = await shelf(office.token);
    expect(await countOf('account_deletions', { student_id: juan.studentId })).toBe(2);
    expect(again.body.total).toBe(1);
    expect(again.body.items).toHaveLength(1);
    expect(again.body.items[0]).toMatchObject({
      studentId: juan.studentId,
      restorable: true,
      deletedAt: expect.any(String),
    });
    expect(new Date(String(again.body.items[0].deletedAt)).getTime()).toBeGreaterThan(
      new Date(String(first.body.items[0].deletedAt)).getTime(),
    );
  });
});

describe('the ledger the database holds', () => {
  it('refuses an UPDATE and a DELETE of a committed record, and keeps both', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 92,
      firstName: 'Andres',
      lastName: 'Bonifacio',
    });
    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const update = await probe((trx) =>
      trx('account_deletions')
        .where({ student_id: juan.studentId })
        .update({ full_name: 'Erased' }),
    );
    expect(sqlErrorCode(update.error)).toBe('23514');
    expect(String((update.error as Error).message)).toContain('account_deletions is append-only');

    const removal = await probe((trx) =>
      trx('account_deletions').where({ student_id: juan.studentId }).delete(),
    );
    expect(sqlErrorCode(removal.error)).toBe('23514');

    expect(await ledgerRow(juan.studentId)).toMatchObject({ full_name: 'Andres Bonifacio' });
  });

  it('records the act and none of the file, while the file stays where it was', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 80,
      firstName: 'Francisco',
      lastName: 'Dagohoy',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
    });
    await setEmergencyContact(app, juan, {
      name: 'Ana Dagohoy',
      relation: 'Mother',
      number: '+63 917 555 0180',
    });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const record = await ledgerRow(juan.studentId);
    expect(Object.keys(record ?? {}).sort()).toEqual([
      'account_status',
      'deleted_at',
      'deleted_by',
      'deleted_by_role',
      'email',
      'full_name',
      'id',
      'student_id',
      'student_number',
      'user_id',
    ]);

    // The ledger says the account existed and who ended it, and nothing of what was in it: no address,
    // no contact number, no password hash. Under the withdrawal that is a choice rather than a
    // consequence - the roster row still holds all three, which is the next assertion.
    const json = JSON.stringify(record);
    expect(json).not.toContain('San Roque');
    expect(json).not.toContain('Ana Dagohoy');

    const roster = await testKnex('students')
      .where({ id: juan.studentId })
      .first<Row>('address', 'emergency_contact_name');
    expect(roster).toMatchObject({
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
      emergency_contact_name: 'Ana Dagohoy',
    });
  });

  it('says a row whose account was erased for good has nothing to bring back', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 93,
      studentNumber: '2026-00930',
      firstName: 'AP',
      lastName: 'Mabini',
    });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    // Erasing a student the roster no longer shows is the case the shelf exists for, and it works
    // because `purgeAccount` reads `students` without the filter every other read carries.
    const erased = await erase(juan.studentId, office.token);
    expect(erased.status).toBe(200);
    expect(erased.body).toMatchObject({ purged: true });
    expect(await footprint(juan)).toEqual({
      users: 0,
      students: 0,
      accounts: 0,
      sessions: 0,
      ledger: 2,
    });

    // Two entries, one shelf row - the newest, whose `restorable` is false because there is no roster
    // row for the `EXISTS` to find, hidden or otherwise. The withdrawal is still listed as history.
    const response = await shelf(office.token);
    expect(response.body.total).toBe(1);
    expect(response.body.items[0]).toMatchObject({
      studentNumber: '2026-00930',
      restorable: false,
    });

    // And the reservation the withdrawal leaves behind is what the erasure clears: the number is only
    // free once the row that held it is gone, which is the sentence the office's claim path gives.
    const reopened = await signUp({
      studentNumber: '2026-00930',
      firstName: 'Maria',
      lastName: 'Reopening',
      dateOfBirth: '2006-04-21',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
      contactNumber: '+63 917 555 0142',
      email: 'reopened@rh-sti.edu.ph',
      password: PASSWORD,
      confirmPassword: PASSWORD,
    });
    expect(reopened.status).toBe(201);

    const restore = await request(app)
      .post(`${API}/students/${juan.studentId}/restore`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(restore.status).toBe(404);
  });

  it('lets a departed administrator be deleted, and keeps what they did', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 94,
      firstName: 'Leonor',
      lastName: 'Rivera',
    });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    // The administrator's own row goes by SQL: nothing in this build deletes a login from the inside,
    // and this is the case the migration's header promises - an `ON DELETE SET NULL` is a nested
    // UPDATE on the ledger, which the append-only trigger would otherwise refuse.
    //
    // Read from inside the transaction, because the rollback is what keeps the administrator: the
    // blanked `deleted_by` is a moment this file causes and unwinds, and a probe that looked after
    // the undo would be asserting the undo rather than the exemption.
    const { error, value } = await probe(async (trx) => {
      const gone = await trx('users').where({ id: office.id }).delete();
      return {
        gone,
        record: await trx('account_deletions')
          .where({ student_id: juan.studentId })
          .first<Row>('deleted_by', 'deleted_by_role', 'full_name', 'deleted_at'),
      };
    });

    expect(error).toBeNull();
    expect(value?.gone).toBe(1);
    expect(value?.record).toMatchObject({
      deleted_by: null,
      deleted_by_role: 'admin',
      full_name: 'Leonor Rivera',
    });
    expect(value?.record?.deleted_at).toBeInstanceOf(Date);

    // And on the way back, the record is whole again: the depth exemption let PostgreSQL write the
    // NULL, not the ledger's owner.
    expect(await ledgerRow(juan.studentId)).toMatchObject({ deleted_by: office.id });
  });

  it('refuses the rollback of the ledger while it holds a record', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 95,
      firstName: 'Josefa',
      lastName: 'Llanos',
    });
    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const { error } = await probe((trx) => dropDeletionsLedger(trx as unknown as Knex));

    // The named condition rather than the number it resolves to: `rfid-rollback-refusal-integration`
    // proves PostgreSQL answers `object_not_in_prerequisite_state` with something other than 55P04,
    // which is the only way that name could be wrong, and this is the guard that reaches first when
    // the operator rolls back.
    expect(sqlErrorCode(error)).not.toBe('55P04');
    expect(String((error as Error).message)).toContain('deletion record(s)');
    // The probe rolled back, so the ledger is still there - which is what the guard above protects.
    expect(await countOf('account_deletions', { student_id: juan.studentId })).toBe(1);
  });

  it('answers the same rollback with nothing to protect, and the table is still there afterwards', async () => {
    const { error } = await probe((trx) => dropDeletionsLedger(trx as unknown as Knex));

    // An empty ledger is droppable - that is the whole design of the guard - and the harness's own
    // rollback is what puts the table back, so this proves the branch without costing the suite its
    // schema. The count that follows is the proof it came back: it would be a 42P01 otherwise.
    expect(error).toBeNull();
    expect(await countAll('account_deletions')).toBe(0);
  });
});

describe('two administrators, one account', () => {
  it('serialises on the roster row, and records the withdrawal once', async () => {
    await assertTestDatabaseForLocks();

    const first = await seedAdmin(app);
    const second = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 96, firstName: 'Antonio', lastName: 'Luna' });

    // `race` is what makes the claim non-vacuous - it fails unless both backends are measured in the
    // queue behind this gate before either is released, so the loser's 409 is read from a row the
    // winner had already marked rather than from a lucky ordering.
    const gate = await gateRows('students', [juan.studentId]);
    const responses = await race(
      gate,
      [() => remove(juan.studentId, first.token), () => remove(juan.studentId, second.token)],
      '%students%for update%',
    );

    // One withdrawal, one record. The second request found `deleted_at` already set and answered with
    // the shelf rather than the destruction: it is the lock, and not a unique index on the student id,
    // that makes two entries for one act impossible.
    expect(responses.map((response) => response.status).sort()).toEqual([204, 409]);
    expect(responses.find((response) => response.status === 409)?.body.error.message).toContain(
      'already in Recently Deleted',
    );
    expect(await countOf('account_deletions', { student_id: juan.studentId })).toBe(1);
    expect(await footprint(juan)).toMatchObject({ users: 1, students: 1 });
  });
});

/**
 * The ledger as a screen reads it - `GET /account-deletions`, the shelf the Recently Deleted section
 * answers with.
 *
 * `backend/test/account-deletion.test.ts` proves the read's vocabulary against a fake whose ledger is
 * an array of objects the test itself pushed. Three things only PostgreSQL answers here:
 *
 * - **the ordering is the SQL's.** `ORDER BY deleted_at DESC, id DESC` runs over rows whose
 *   `deleted_at` comes from the column's own `DEFAULT now()`, so the list the office scrolls is the
 *   list the database can sort - and the fake sorts a timestamp it was handed by a route it wrote.
 * - **the name arrives through a join.** `deleted_by_full_name` is a column of `users` reached by a
 *   LEFT JOIN, and the row it names is one the login route created, not an object property.
 * - **the blanking is committed, and the read still answers.** The case in the describe above proves
 *   the append-only trigger's referential exemption inside a transaction that is rolled back. Here the
 *   administrator's login is destroyed for real - a committed nested UPDATE through
 *   `pg_trigger_depth() > 1` - and the claim is what the *list* then says: the entry stays, counted,
 *   with no name.
 *
 * The `restorable` column, and the two `NOT EXISTS` clauses that decide which entries are listed at
 * all, are proved against real rows in `the restoration` above. What this block adds is that the
 * entry describes a person the roster is hiding rather than one it has lost: the shelf is the only
 * surface that still answers for a withdrawn student, and it carries the id the shelf's two buttons
 * act on.
 *
 * `resetTestData` empties `account_deletions` before every test, so these counts are of this test's
 * withdrawals alone, and the destroyed administrator below costs the next test nothing.
 */
describe('reading the ledger back', () => {
  it('answers with the identity no other surface can still show', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 97,
      firstName: 'Juan',
      lastName: 'Sumuroy',
    });

    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const response = await shelf(office.token);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ page: 1, perPage: 20, total: 1, totalPages: 1 });

    const [item] = response.body.items as Row[];
    expect(Object.keys(item ?? {}).sort()).toEqual([
      'accountStatus',
      'deletedAt',
      'deletedByFullName',
      'email',
      'fullName',
      'id',
      'restorable',
      'studentId',
      'studentNumber',
    ]);
    expect(item).toMatchObject({
      fullName: 'Juan Sumuroy',
      studentNumber: juan.studentNumber,
      email: juan.email,
      accountStatus: 'pending',
      deletedByFullName: 'R. Registrar',
      restorable: true,
    });

    // A timestamp the JSON layer carried whole, because the screen sorts on it and prints it.
    expect(new Date(String(item?.deletedAt)).toISOString()).toBe(item?.deletedAt);

    // Both ids are on the wire, and they mean different things: `id` is the ledger entry's, and
    // `studentId` is the row the shelf's Restore and Delete forever are addressed to. The first is not
    // the second, so a screen cannot mistake the record of an act for the account it describes.
    expect(String(item?.id)).not.toBe(juan.studentId);
    expect(String(item?.studentId)).toBe(juan.studentId);
    expect(await countOf('account_deletions', { id: String(item?.id) })).toBe(1);

    // And the account it names is not reachable from anywhere else: the row is in the table - that is
    // what Restore needs - but every roster read hides it, so this list is the only surface the office
    // has for finding the student again.
    expect(await countOf('students', { id: juan.studentId })).toBe(1);
    expect(await withdrawnAt(juan.studentId)).toBeInstanceOf(Date);
  });

  it('keeps a committed departure in the list and out of the name', async () => {
    const office = await seedAdmin(app);
    const witness = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 98,
      firstName: 'Sisa',
      lastName: 'de los Santos',
    });
    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    // Committed rather than probed, which is the difference between this case and the one above: the
    // read runs on its own connection, so only a real deletion can show what the list answers with.
    // The next test's reset is what forgives the hole this leaves in `users`.
    await testKnex('users').where({ id: office.id }).del();

    const response = await shelf(witness.token);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);
    expect(response.body.items[0]).toMatchObject({
      fullName: 'Sisa de los Santos',
      deletedByFullName: null,
      // The way back survives the person who closed the door: the student's roster row is untouched by
      // the administrator's departure, so the shelf still offers what it offered before.
      restorable: true,
    });

    // The trigger admitted a nested UPDATE it refuses any other way, and the record is still the
    // ledger's: the capacity the administrator held survives the person.
    const row = await testKnex('account_deletions')
      .where({ student_id: juan.studentId })
      .first<Row>('deleted_by', 'deleted_by_role');
    expect(row).toEqual({ deleted_by: null, deleted_by_role: 'admin' });
  });

  it('lists the withdrawals newest first and counts the ones a page did not send', async () => {
    const office = await seedAdmin(app);
    const earlier = await registerStudent(app, {
      seed: 99,
      firstName: 'Tandang',
      lastName: 'Sora',
    });
    const later = await registerStudent(app, {
      seed: 100,
      firstName: 'Melchora',
      lastName: 'Aquino',
    });

    expect((await remove(earlier.studentId, office.token)).status).toBe(204);
    await pause();
    expect((await remove(later.studentId, office.token)).status).toBe(204);

    const page1 = await shelf(office.token, '?page=1&perPage=1');

    // PostgreSQL sorted rows whose `deleted_at` it wrote itself; the fake this list stands beside only
    // ever ordered timestamps its own test handed it.
    expect(page1.body).toMatchObject({ page: 1, perPage: 1, total: 2, totalPages: 2 });
    expect((page1.body.items as Row[]).map((row) => row.studentNumber)).toEqual([
      later.studentNumber,
    ]);

    const page2 = await shelf(office.token, '?page=2&perPage=1');
    expect((page2.body.items as Row[]).map((row) => row.studentNumber)).toEqual([
      earlier.studentNumber,
    ]);

    // The order is the timestamp's, not the array's: the second page is the older act.
    expect(new Date(String((page2.body.items as Row[])[0]?.deletedAt)).getTime()).toBeLessThan(
      new Date(String((page1.body.items as Row[])[0]?.deletedAt)).getTime(),
    );
  });

  it('is the office read alone', async () => {
    const office = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 101,
      firstName: 'Isabel',
      lastName: 'Artache',
    });
    expect((await remove(juan.studentId, office.token)).status).toBe(204);

    const asStudent = await shelf(juan.token);
    const anonymous = await request(app).get(`${API}/account-deletions`);

    // The ledger answers who the school withdrew; a student has no standing to read it, and the route
    // is refused before the query runs rather than answered with an empty page. Note the 403 rather
    // than a 401 beside the withdrawal: the access token still authenticates, which is the half of the
    // soft delete the role gate is left to hold.
    expect(asStudent.status).toBe(403);
    expect(anonymous.status).toBe(401);
    expect(JSON.stringify(asStudent.body)).not.toContain(juan.email);
    expect(JSON.stringify(anonymous.body)).not.toContain(juan.email);
  });
});

/**
 * Space two withdrawals apart so an ordering assertion is a statement about the ORDER BY.
 *
 * `now()` is the transaction's start instant at microsecond resolution, so two requests in fast
 * succession are not guaranteed distinct moments; the pause is what lets a test say the list
 * *arranged* the rows rather than received them.
 */
function pause(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}
