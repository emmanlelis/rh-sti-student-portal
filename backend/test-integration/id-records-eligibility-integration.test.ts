import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { sqlErrorCode, testKnex } from './support/db.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
  type RegisteredStudent,
} from './support/live-app.js';
import { submitApplication } from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * The issuance gate on PostgreSQL - the half of a card that is a judgement of the student.
 *
 * `backend/test/id-records.test.ts` proves the rule order, the two readings of each precondition and
 * the vocabulary of the refusals on the in-memory fakes. The questions only this database answers are
 * what the real schema makes of the same four states:
 *
 * - whether `student_accounts.status` is the authority it is documented as. The four values are the
 *   CHECK's, `pending` is what self-registration leaves, and only the route that writes `verified`
 *   also writes the `verified_by` and `verified_at` that `student_accounts_verification_coherent`
 *   demands - so an acceptance here is a card cut for an account the schema vouches for.
 * - whether `students.deleted_at` is the withdrawal it reads as. Nothing in this build has a route
 *   that withdraws a student, so {@link withdrawFromTheRoster} and the verdict {@link
 *   approvedButUnverified} takes back are the two supplied states in this file, each one written by
 *   SQL because no route reaches it, and the refusals under test are what a creation does when it
 *   finds them.
 * - whether the gate leaves the rest of the row alone. Every refusal below counts the cards, reads the
 *   application and reads the account, because a refusal that quietly advanced something is the bug a
 *   response code cannot show.
 * - whether the order the fakes assert is the order the database reaches. The application's verdict is
 *   asked before the student's, and both before the live-card question, so a student who is
 *   diseligible *and* holding a card is sent to the student record rather than to the card.
 *
 * Nothing here is a hand-written application row. The registration, the two uploads, the submit, the
 * approval and the verification all come from routes, and a card is cut by `POST /id-records` - which
 * is the point: the gate is the creation's own precondition, so a fixture that skipped it would be
 * describing a card the code refuses to make. The two exceptions are named where they are written, and
 * both supply a *judgement* the routes cannot take back, not a paperwork row.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  // This file writes the roster row and reads the account back, some of them wrong on purpose, so it
  // checks where it is before the first write rather than trusting the harness alone: `db.ts` refuses
  // to connect otherwise and `integration-env.ts` re-checks before the first TRUNCATE.
  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to gate an issuance on "${name}".`);
  }
});

type Row = Record<string, unknown>;

type Answer = {
  readonly status: number;
  readonly body: {
    readonly record?: { readonly id?: string; readonly status?: string };
    readonly error?: { readonly code?: string; readonly message?: string };
  };
};

async function rowOf(table: string, id: string): Promise<Row> {
  const row = await testKnex(table).where({ id }).first();
  if (!row) throw new Error(`No ${table} row ${id}.`);
  return row as Row;
}

async function countRows(table: string, where: Record<string, unknown> = {}): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

/** Refuse to be satisfied by a statement that failed for any other reason than the named SQLSTATE. */
async function expectSqlState(code: string, statement: Promise<unknown>): Promise<void> {
  try {
    await statement;
  } catch (error) {
    expect(sqlErrorCode(error)).toBe(code);
    return;
  }
  throw new Error(`Expected SQLSTATE ${code}; the statement succeeded.`);
}

function createRecord(token: string, applicationId: string): Promise<Answer> {
  return request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${token}`)
    .send({ applicationId })
    .then((response) => ({ status: response.status, body: response.body as Answer['body'] }));
}

/** The office's judgement of the student, by the route that is allowed to make it. */
function setAccountStatus(
  adminToken: string,
  studentId: string,
  status: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ status })
    .then((response) => ({ status: response.status, body: response.body as Row }));
}

/** Draft, two real uploads and the student's own submit, for a student whose account is verified. */
async function submittedApplicationOf(student: RegisteredStudent): Promise<string> {
  const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
  await submitApplication(app, student.token, draft.id);
  return draft.id;
}

/** {@link submittedApplicationOf} plus the administrator's approval, both by route. */
async function approvedApplicationOf(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  const applicationId = await submittedApplicationOf(student);
  const decided = await request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'approve' });

  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }
  return applicationId;
}

/**
 * An approved application beside an account the registry has never judged.
 *
 * The paperwork is earned - the submit, the approval, the ledger rows, the reviewer and both
 * timestamps are all written by routes - and then the verdict is taken back, because that is the
 * only half of this state a route cannot produce: a submit needs a verified account, and nothing in
 * this build moves an account from `verified` to `pending`. The UPDATE is what the row looked like
 * before the rule, and what a migrated row still looks like when the office approved a student they
 * had never verified: no verifier, no verification time.
 *
 * A second call for the same student is legal for the same reason the other fixtures rely on: an
 * approved application has left the editable slot.
 */
async function approvedButUnverified(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  await verifyStudent(app, adminToken, student.studentId);
  const applicationId = await approvedApplicationOf(student, adminToken);

  await testKnex('student_accounts')
    .where({ student_id: student.studentId })
    .update({ status: 'pending', verified_by: null, verified_at: null });

  const account = await accountOf(student.studentId);
  if (account.status !== 'pending') {
    throw new Error(
      `Refusing to test an unverified account: the row reads "${String(account.status)}".`,
    );
  }
  return applicationId;
}

/** The account a self-registration left pending, read back rather than assumed. */
async function accountOf(studentId: string): Promise<Row> {
  const row = await testKnex('student_accounts').where({ student_id: studentId }).first();
  if (!row) throw new Error(`No account row for student ${studentId}.`);
  return row as Row;
}

/** An approved application for a verified student: the pair a card is legitimately cut from. */
async function issuablePair(): Promise<{
  readonly student: RegisteredStudent;
  readonly adminToken: string;
  readonly applicationId: string;
}> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);
  await verifyStudent(app, admin.token, student.studentId);
  const applicationId = await approvedApplicationOf(student, admin.token);
  return { student, adminToken: admin.token, applicationId };
}

/**
 * Withdraw the roster row, which is what `students.deleted_at` holds.
 *
 * The one supplied state in this file, and supplied because no route reaches it: withdrawal from the
 * roster is not a workflow this build has. It is the column the soft delete is, not a status, so the
 * application, the account and the documents all stay exactly as they were - which is what the
 * refusal's own claim is.
 */
async function withdrawFromTheRoster(studentId: string): Promise<void> {
  await testKnex('students').where({ id: studentId }).update({ deleted_at: new Date() });
}

describe('a card for the pair the schema vouches for', () => {
  it('is cut for an approved application whose student holds a verified account', async () => {
    const { student, adminToken, applicationId } = await issuablePair();

    const response = await createRecord(adminToken, applicationId);

    expect(response.status).toBe(200);
    expect(response.body.record?.status).toBe('pending_print');
    const card = await rowOf('id_records', String(response.body.record?.id));
    expect(card).toMatchObject({
      application_id: applicationId,
      student_id: student.studentId,
      // The number on the card is the roster's, not the application's copy of anything.
      id_number: student.studentNumber,
    });
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'for_printing' });
    expect(await countRows('id_records')).toBe(1);
  });

  it('is cut as soon as the verification arrives, after being refused without it', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const applicationId = await approvedButUnverified(student, admin.token);

    const refused = await createRecord(admin.token, applicationId);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(await countRows('id_records')).toBe(0);

    // The same application, the same token, the same request - and the only difference is the
    // judgement the office has now made of the student. Nothing about the first refusal poisoned
    // anything the second call reads.
    await verifyStudent(app, admin.token, student.studentId);
    const created = await createRecord(admin.token, applicationId);

    expect(created.status).toBe(200);
    expect(await countRows('id_records')).toBe(1);
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'for_printing' });
  });
});

describe('the account status decides', () => {
  it('refuses a pending account, names it, and writes nothing', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const applicationId = await approvedButUnverified(student, admin.token);

    const response = await createRecord(admin.token, applicationId);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error?.message).toContain('"pending"');
    expect(response.body.error?.message).toContain('Verify the student record');

    expect(await countRows('id_records')).toBe(0);
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'approved' });
    expect(await accountOf(student.studentId)).toMatchObject({ status: 'pending' });
  });

  it('refuses a rejected and a disabled account with the same code and different words', async () => {
    const first = await registerStudent(app);
    const second = await registerStudent(app);
    const admin = await seedAdmin(app);

    for (const [student, status] of [
      [first, 'rejected'],
      [second, 'disabled'],
    ] as const) {
      const applicationId = await approvedButUnverified(student, admin.token);
      expect((await setAccountStatus(admin.token, student.studentId, status)).status).toBe(200);

      const response = await createRecord(admin.token, applicationId);

      expect(response.status).toBe(409);
      expect(response.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
      expect(response.body.error?.message).toContain(`"${status}"`);
      expect(await countRows('id_records', { application_id: applicationId })).toBe(0);
    }

    // An inactive login and a card are different questions, and this is the half that says so: the
    // account model has one `disabled` status, and the refusal reads it the way it reads `rejected`.
    expect(await accountOf(second.studentId)).toMatchObject({ status: 'disabled' });
  });

  it('refuses a student with no account at all, without calling the application missing', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const applicationId = await approvedButUnverified(student, admin.token);

    // Not a state a route produces - a registration writes all three rows together - and the reason
    // the sentence below says "no account" instead of printing a status that is `null`. The login is
    // kept, so the only way the office can be handed this row is by removing the account itself.
    await testKnex('student_accounts').where({ student_id: student.studentId }).del();
    expect(await countRows('student_accounts', { student_id: student.studentId })).toBe(0);

    const response = await createRecord(admin.token, applicationId);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error?.message).toContain('no account');
    expect(response.body.error?.message).not.toContain('null');
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'approved' });
    expect(await countRows('id_records')).toBe(0);
  });
});

describe('the roster row decides', () => {
  it('refuses a withdrawn student whose application and account are both in order', async () => {
    const { student, adminToken, applicationId } = await issuablePair();
    await withdrawFromTheRoster(student.studentId);

    const response = await createRecord(adminToken, applicationId);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error?.message).toContain('withdrawn');

    // The withdrawal is of the person, not of their paperwork: the verdict on the application and
    // the registry's verdict on the student are both still on the row, and the card is what is refused.
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'approved' });
    expect(await accountOf(student.studentId)).toMatchObject({ status: 'verified' });
    expect(await countRows('id_records')).toBe(0);
  });

  it('has no missing-student state to refuse, because an application holds its roster row', async () => {
    const { student, adminToken, applicationId } = await issuablePair();

    // The honest shape of "the student does not exist": unreachable through this API, because
    // `id_applications.student_id` is a foreign key with nothing that cascades from the roster. So
    // the only 404 a creation can give is about the application, which is what the row below is for.
    await expectSqlState('23503', testKnex('students').where({ id: student.studentId }).del());
    expect(await rowOf('students', student.studentId)).toMatchObject({
      student_number: student.studentNumber,
    });

    expect((await createRecord(adminToken, randomUUID())).status).toBe(404);
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'approved' });
    expect((await createRecord(adminToken, applicationId)).status).toBe(200);
  });
});

describe('the order the gate asks in', () => {
  it('answers the application before the student', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);

    // Both halves are wrong at once, and the caller is sent to the review queue rather than to the
    // registry: an unapproved application is not a card request whatever its student looks like.
    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
    const response = await createRecord(admin.token, draft.id);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('ID_RECORD_NOT_ELIGIBLE');
    expect(response.body.error?.message).toContain('draft');
    expect(await countRows('id_records')).toBe(0);
  });

  it('answers the student before the card they are already holding', async () => {
    const { student, adminToken, applicationId } = await issuablePair();
    expect((await createRecord(adminToken, applicationId)).status).toBe(200);

    // A second approved application, and an account the office has since turned off. The live card is
    // the more convenient answer - it names a card the office can act on - but the student is the
    // reason none of them can be cut, so that is the sentence the caller gets.
    const secondApplication = await approvedApplicationOf(student, adminToken);
    expect((await accountOf(student.studentId)).status).toBe('verified');
    expect((await setAccountStatus(adminToken, student.studentId, 'disabled')).status).toBe(200);

    const response = await createRecord(adminToken, secondApplication);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error?.message).toContain('"disabled"');
    expect(await countRows('id_records', { application_id: secondApplication })).toBe(0);
    expect(await countRows('id_records')).toBe(1);
  });

  it('answers a repeat with the card that exists, whatever the account says now', async () => {
    const { student, adminToken, applicationId } = await issuablePair();
    const first = await createRecord(adminToken, applicationId);
    expect(first.status).toBe(200);

    // The idempotent path is ahead of the gate on purpose: a re-POST of a request that already
    // succeeded is the office reading their own work back, not a second attempt to cut a card. It is
    // answered the same whether the student has since been withdrawn or merely asked twice.
    expect((await createRecord(adminToken, applicationId)).status).toBe(200);

    await withdrawFromTheRoster(student.studentId);
    const after = await createRecord(adminToken, applicationId);

    expect(after.status).toBe(200);
    expect(after.body.record?.id).toBe(first.body.record?.id);
    expect(await countRows('id_records', { application_id: applicationId })).toBe(1);
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'for_printing' });
  });
});
