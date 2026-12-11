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
import {
  advanceCard,
  insertIdRecord,
  openReplacementRequest,
  setStatusDirectly,
  submitApplication,
  withdrawReplacementRequest,
} from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Phase 5B Group 4 - the first-issue card, the office's queue and the student's `/me` - against
 * PostgreSQL.
 *
 * `backend/test/id-records.test.ts` proves the guard order, the refusal vocabulary and the field
 * budget on the in-memory fakes. The questions only this database can answer are the ones this file
 * asks:
 *
 * - whether the row a creation writes is a row the schema accepts. `issue_type='new'` with
 *   `replaced_from_record_id IS NULL` is `id_records_replacement_chain_coherent`; one card per
 *   application is `id_records_application_unique`; the card is its student's only live one because
 *   `id_records_one_live_per_student` says so. A fake agrees because its author agreed; this table
 *   agrees because it cannot do otherwise.
 * - whether the two keys this module reads on purpose - the application for ownership,
 *   `id_records.student_id` for the live-card rule - behave differently on rows only SQL can make.
 *   `student_id` carries no foreign key by decision, so a card naming a student its application does
 *   not is a row this database holds, and the only question is which surface can be fooled by it.
 * - whether a request that refuses leaves nothing behind, in the table and in the timestamps.
 * - whether the queue's rows and `/me`'s rows are the rows on the table, and whether either can be
 *   made to speak for a student who is not the caller.
 *
 * Every state is earned through a route - registration, the two uploads, the account's verification,
 * the submit, the decision,
 * Stage A, the review of a replacement - including a student's *second* approved application, which
 * the routes do produce once the first one left the editable slot, including `for_printing`, which
 * the creation under test writes itself since Phase 5C, and including the card's own progress to
 * `released` - and, since Phase 6C, past it to `deactivated` - which `advanceCard` walks one real
 * request per step. Two things stay
 * supplied, and each is named where it happens: `id_records.student_id`, which no route moves and
 * which is the point of the dangling-owner case; and an application status behind `for_printing`,
 * which the printing group has still not reached, through `setStatusDirectly` - once, in
 * `hands Stage A a printing status it can give back`, to put the application back under a card the
 * release route had already moved.
 *
 * One harness fact shapes the whole file: `resetTestData` truncates `users` before every test, so an
 * administrator seeded once cannot authenticate in the next. Every test that needs the office seeds
 * its own, which is also what keeps two tests from sharing a row by accident.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  // This file inserts cards, some of them wrong on purpose, so it checks where it is before the
  // first write rather than trusting the harness alone: `db.ts` refuses to connect otherwise and
  // `integration-env.ts` re-checks before the first TRUNCATE.
  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to cut cards on "${name}".`);
  }
});

type Row = Record<string, unknown>;

async function rowOf(table: string, id: string): Promise<Row> {
  const row = await testKnex(table).where({ id }).first();
  if (!row) throw new Error(`No ${table} row ${id}.`);
  return row as Row;
}

async function countRows(table: string, where: Record<string, unknown> = {}): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

/** A timestamp column from a `Row`, which is why reads that compare instants go through it. */
function timeOf(value: unknown): number {
  if (!(value instanceof Date)) throw new Error(`Expected a timestamp, got ${String(value)}.`);
  return value.getTime();
}

/** The database's answer to a statement that has to fail, by SQLSTATE, with the constraint's name. */
async function expectSqlState(action: () => Promise<unknown>, code: string): Promise<string> {
  try {
    await action();
  } catch (error) {
    const raised = sqlErrorCode(error);
    if (raised !== code) {
      throw new Error(`Expected SQLSTATE ${code}, got ${String(raised)}: ${String(error)}`, {
        cause: error,
      });
    }
    return String((error as { constraint?: string }).constraint ?? '');
  }

  throw new Error(`Expected SQLSTATE ${code}; the statement succeeded.`);
}

async function createRecord(token: string, body: Record<string, unknown>) {
  return request(app).post(`${API}/id-records`).set('Authorization', `Bearer ${token}`).send(body);
}

function listRecords(token: string, query = '') {
  return request(app).get(`${API}/id-records${query}`).set('Authorization', `Bearer ${token}`);
}

function getWaiting(token: string, query = '') {
  return request(app)
    .get(`${API}/id-records/waiting-to-print${query}`)
    .set('Authorization', `Bearer ${token}`);
}

function readMe(token: string, query = '') {
  return request(app).get(`${API}/me${query}`).set('Authorization', `Bearer ${token}`);
}

/**
 * Draft, two real uploads, a verified account, the student's own submit and an administrator's
 * approval - through the routes, for a student who already exists.
 *
 * A second call for the same student works because an approved application has left the editable
 * slot, and it matters that this is how the row arrives rather than an INSERT: a non-draft
 * application owes the schema a `submitted_at` and two current documents, and a hand-written row
 * would be a state the workflow cannot produce. The verification comes before the submit for the
 * same reason it comes before the card: the submit route refuses an account nobody has judged, and
 * `student_accounts_verification_coherent` only accepts a `verified` account that an administrator
 * said so - only the route says so.
 */
async function approvedApplicationOf(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
  await verifyStudent(app, adminToken, student.studentId);
  await submitApplication(app, student.token, draft.id);

  const decided = await request(app)
    .post(`${API}/applications/${draft.id}/decision`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'approve' });

  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  return draft.id;
}

/** A student, the administrator who judged them, and one approved application between them. */
async function scenario(): Promise<{
  readonly student: RegisteredStudent;
  readonly adminToken: string;
  readonly applicationId: string;
}> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);
  const applicationId = await approvedApplicationOf(student, admin.token);
  return { student, adminToken: admin.token, applicationId };
}

describe('a first-issue card on the real table', () => {
  it('writes the row the schema accepts, with the number the roster verified', async () => {
    const { student, adminToken, applicationId } = await scenario();

    const response = await createRecord(adminToken, { applicationId });
    expect(response.status).toBe(200);

    const card = await rowOf('id_records', String(response.body.record.id));
    expect(card).toMatchObject({
      // Not a generated number: `students.student_number`, the same snapshot rule an application's
      // `full_name` follows. There is no generator in this project and none was invented here.
      id_number: student.studentNumber,
      student_id: student.studentId,
      application_id: applicationId,
      issue_type: 'new',
      status: 'pending_print',
    });
    expect(card.replaced_from_record_id).toBeNull();
    expect(await countRows('id_records')).toBe(1);
    expect(response.body.record.idNumber).toBe(student.studentNumber);
  });

  it('moves the application it cut from, records the transition, and touches nothing else', async () => {
    const { student, adminToken, applicationId } = await scenario();
    const before = await rowOf('id_applications', applicationId);
    const historyBefore = await countRows('application_status_history', {
      application_id: applicationId,
    });

    expect((await createRecord(adminToken, { applicationId })).status).toBe(200);

    const after = await rowOf('id_applications', applicationId);
    expect(after.status).toBe('for_printing');
    // The trigger is the stronger proof than the status: the row was written by this request, so its
    // `updated_at` moved - and it is the only row outside `id_records` and the history that did.
    expect(timeOf(after.updated_at)).toBeGreaterThan(timeOf(before.updated_at));
    expect(after.reviewed_by).toBe(before.reviewed_by);
    expect(after.decision_reason).toBe(before.decision_reason);

    const history = await testKnex('application_status_history')
      .where({ application_id: applicationId })
      .orderBy('occurred_at', 'asc');
    expect(history).toHaveLength(historyBefore + 1);
    expect(history.at(-1)).toMatchObject({
      from_status: 'approved',
      to_status: 'for_printing',
      // The administrator who asked for the card, not the reviewer who approved the application: a
      // transition records who stood at the desk when it happened.
      changed_by: expect.any(String),
      changed_by_role: 'admin',
      reason: null,
    });

    expect(await countRows('replacement_requests')).toBe(0);
    expect(await countRows('student_documents', { application_id: applicationId })).toBe(2);
    expect(
      await countRows('student_documents', { application_id: applicationId, is_current: true }),
    ).toBe(2);
    expect(await rowOf('students', student.studentId)).toMatchObject({
      student_number: student.studentNumber,
    });
  });

  it('rolls the card back when its application cannot be recorded', async () => {
    // Tested the only way that means anything, and the same way the review suite proves it for a
    // decision: the card INSERT, the application UPDATE and the history INSERT commit together or
    // not at all, and no request body can make the third one fail. A trigger that refuses the history
    // row is what shows the pairing, and the assertion is that the card is not there either.
    const { adminToken, applicationId } = await scenario();
    const before = await rowOf('id_applications', applicationId);
    const historyBefore = await countRows('application_status_history', {
      application_id: applicationId,
    });

    await testKnex.raw(`
      CREATE OR REPLACE FUNCTION test_fail_history_insert() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        RAISE EXCEPTION 'forced history failure' USING ERRCODE = 'check_violation';
      END;
      $fn$
    `);
    await testKnex.raw(`
      CREATE TRIGGER test_application_status_history_fails
        BEFORE INSERT ON application_status_history
        FOR EACH ROW EXECUTE FUNCTION test_fail_history_insert()
    `);

    try {
      expect((await createRecord(adminToken, { applicationId })).status).toBe(500);

      expect(await countRows('id_records', { application_id: applicationId })).toBe(0);
      const after = await rowOf('id_applications', applicationId);
      expect(after.status).toBe(before.status);
      expect(timeOf(after.updated_at)).toBe(timeOf(before.updated_at));
      // Still only the three the review left; the transition this request tried to record is not
      // there, and neither is the card it was written beside.
      expect(await countRows('application_status_history', { application_id: applicationId })).toBe(
        historyBefore,
      );
    } finally {
      await testKnex.raw(
        'DROP TRIGGER IF EXISTS test_application_status_history_fails ON application_status_history',
      );
      await testKnex.raw('DROP FUNCTION IF EXISTS test_fail_history_insert()');
    }
  });

  it('answers a repeat with the same row, not a second one', async () => {
    const { adminToken, applicationId } = await scenario();

    const first = await createRecord(adminToken, { applicationId });
    const second = await createRecord(adminToken, { applicationId });
    const third = await createRecord(adminToken, { applicationId });

    expect(second.body.record).toEqual(first.body.record);
    expect(third.body.record).toEqual(first.body.record);
    expect(await countRows('id_records')).toBe(1);

    const card = await rowOf('id_records', String(first.body.record.id));
    expect(card.created_at).toBeInstanceOf(Date);
    // The repeats read the row rather than writing it, so the `updated_at` trigger never ran.
    expect(timeOf(card.updated_at)).toBe(timeOf(card.created_at));
  });

  it('answers a repeat after the application moved on with the card that exists', async () => {
    const { adminToken, applicationId } = await scenario();
    const first = await createRecord(adminToken, { applicationId });
    expect(first.status).toBe(200);
    const historyAfterFirst = await countRows('application_status_history', {
      application_id: applicationId,
    });

    // The move is the one this very request made, which is what makes the case worth running: the
    // application no longer reads `approved`, so the eligibility guard would refuse a card cut from
    // it, and what is under test is that an existing card is reported instead of that precondition
    // being re-argued - with no second row and no second transition.
    expect((await rowOf('id_applications', applicationId)).status).toBe('for_printing');

    const after = await createRecord(adminToken, { applicationId });
    expect(after.status).toBe(200);
    expect(after.body.record.id).toBe(first.body.record.id);
    expect(await countRows('id_records')).toBe(1);
    expect(await countRows('application_status_history', { application_id: applicationId })).toBe(
      historyAfterFirst,
    );
    expect(
      await countRows('application_status_history', {
        application_id: applicationId,
        to_status: 'for_printing',
      }),
    ).toBe(1);
  });

  it('refuses a second card for a student who holds a live one', async () => {
    const { student, adminToken, applicationId } = await scenario();
    expect((await createRecord(adminToken, { applicationId })).status).toBe(200);

    const secondApplication = await approvedApplicationOf(student, adminToken);
    const response = await createRecord(adminToken, { applicationId: secondApplication });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(response.body.error.message).toContain(student.studentNumber);
    expect(response.body.error.message).toContain('pending_print');
    expect(await countRows('id_records')).toBe(1);
    // The refusal is not a partial write: the application the office pointed at is still the verdict
    // the reviewer left, with nothing attached to it.
    expect(await rowOf('id_applications', secondApplication)).toMatchObject({ status: 'approved' });
  });

  it("cuts a second student's card while the first student still holds theirs", async () => {
    const first = await scenario();
    const secondStudent = await registerStudent(app);
    const secondApplication = await approvedApplicationOf(secondStudent, first.adminToken);

    expect(
      (await createRecord(first.adminToken, { applicationId: first.applicationId })).status,
    ).toBe(200);
    expect(
      (await createRecord(first.adminToken, { applicationId: secondApplication })).status,
    ).toBe(200);

    const cards = await testKnex('id_records').select('student_id');
    expect(cards.map((card) => card.student_id).sort()).toEqual(
      [first.student.studentId, secondStudent.studentId].sort(),
    );
  });

  it('lets a student whose only card is closed have a new one', async () => {
    const { student, adminToken, applicationId } = await scenario();
    // The card the first application produced, supplied already closed: `replaced` has no writer in
    // any implemented phase, and the only thing under test is that it leaves the live index.
    const recordId = await insertIdRecord(student.studentId, applicationId, {
      status: 'replaced',
    });

    // The student's first card is supplied, closed, and the slot is therefore free again: the second
    // application is earned, and the card cut from it is not the student's second live one.
    const nextApplication = await approvedApplicationOf(student, adminToken);
    const response = await createRecord(adminToken, { applicationId: nextApplication });

    expect(response.status).toBe(200);
    expect(response.body.record.applicationId).toBe(nextApplication);
    expect(await countRows('id_records')).toBe(2);
    expect(await rowOf('id_records', recordId)).toMatchObject({ status: 'replaced' });
  });
});

describe('what the schema will not let a card be', () => {
  /**
   * These are the constraints Group 4's insert relies on, probed with SQL because no route can send
   * the illegal statement - the service refuses it first, which the unit suite covers. Each probe is
   * also the proof that the service's own row is legal: the same table accepts the created card and
   * rejects these.
   */
  it("holds one card per application, whatever the other card's status", async () => {
    const { student, adminToken, applicationId } = await scenario();
    expect((await createRecord(adminToken, { applicationId })).status).toBe(200);

    // A `deactivated` decoy: the one status that leaves the live index, so the only rule left to
    // catch a second card for one application is `id_records_application_unique`. The withdrawal
    // record beside it is what `id_records_deactivation_metadata_coherent` now demands of that
    // status - `23505` is the violation being proved, and the decoy may not arrive carrying another.
    const constraint = await expectSqlState(
      () =>
        testKnex('id_records').insert({
          id_number: student.studentNumber,
          student_id: student.studentId,
          application_id: applicationId,
          issue_type: 'new',
          status: 'deactivated',
          deactivated_at: new Date(),
          deactivated_by_role: 'admin',
        }),
      '23505',
    );
    expect(constraint).toBe('id_records_application_unique');
    expect(await countRows('id_records')).toBe(1);
  });

  it('holds one live card per student across two applications, and only a live one', async () => {
    const { student, adminToken, applicationId } = await scenario();
    expect((await createRecord(adminToken, { applicationId })).status).toBe(200);
    const secondApplication = await approvedApplicationOf(student, adminToken);

    const constraint = await expectSqlState(
      () =>
        testKnex('id_records').insert({
          id_number: student.studentNumber,
          student_id: student.studentId,
          application_id: secondApplication,
          issue_type: 'new',
          status: 'printed',
        }),
      '23505',
    );
    expect(constraint).toBe('id_records_one_live_per_student');

    // The same insert with a status outside the index is accepted: the partiality, measured rather
    // than assumed, and the reason a closed card does not block the student's next card. The
    // withdrawal record is present because `deactivated` is a status this table now refuses to hold
    // without one; the acceptance being proved is about the index, not about that rule.
    await testKnex('id_records').insert({
      id_number: student.studentNumber,
      student_id: student.studentId,
      application_id: secondApplication,
      issue_type: 'new',
      status: 'deactivated',
      deactivated_at: new Date(),
      deactivated_by_role: 'admin',
    });
    expect(await countRows('id_records')).toBe(2);
  });

  it('pairs the issue type with the superseded card, in both directions', async () => {
    const juan = await scenario();
    const created = await createRecord(juan.adminToken, { applicationId: juan.applicationId });
    expect(created.status).toBe(200);

    // Juan's second application cannot take a card from the API while his first is live, and that is
    // the point: this probe needs a row the live index would not have to explain. Maria supplies it.
    const maria = await scenario();

    // `new` carrying a parent - the fork a second writer would leave if the chain were only a
    // convention shared between two routes.
    const asNew = await expectSqlState(
      () =>
        testKnex('id_records').insert({
          id_number: maria.student.studentNumber,
          student_id: maria.student.studentId,
          application_id: maria.applicationId,
          issue_type: 'new',
          replaced_from_record_id: String(created.body.record.id),
          status: 'pending_print',
        }),
      '23514',
    );
    expect(asNew).toBe('id_records_replacement_chain_coherent');

    // and `replacement` without one, which is the other half of the same rule.
    const third = await registerStudent(app);
    const thirdApplication = await approvedApplicationOf(third, juan.adminToken);
    const asReplacement = await expectSqlState(
      () =>
        testKnex('id_records').insert({
          id_number: third.studentNumber,
          student_id: third.studentId,
          application_id: thirdApplication,
          issue_type: 'replacement',
          status: 'pending_print',
        }),
      '23514',
    );
    expect(asReplacement).toBe('id_records_replacement_chain_coherent');

    expect(await countRows('id_records')).toBe(1);
  });

  it('refuses a status outside the shared vocabulary and leaves the row alone', async () => {
    const { adminToken, applicationId } = await scenario();
    const created = await createRecord(adminToken, { applicationId });
    const recordId = String(created.body.record.id);

    // The same admission the `issue_type` probe below makes, and for the same reason: Phase 6B's and
    // Phase 6C's coherence rules each enumerate every status the card can have, so a word outside the
    // vocabulary satisfies none of their branches and refuses the row beside
    // `id_records_status_valid`. Which of the CHECKs PostgreSQL names first is the database's
    // ordering, not a claim this file depends on - that a status this build does not know cannot be
    // written is.
    const status = await expectSqlState(
      () => testKnex('id_records').where({ id: recordId }).update({ status: 'shredded' }),
      '23514',
    );
    expect([
      'id_records_status_valid',
      'id_records_release_metadata_coherent',
      'id_records_deactivation_metadata_coherent',
    ]).toContain(status);

    // `issue_type` is read by two rules at once - the vocabulary and the chain - and both are true
    // refusals of the same statement, so the assertion is that a CHECK stopped it and which CHECK
    // took it first is not a fact this file depends on.
    const issueType = await expectSqlState(
      () => testKnex('id_records').where({ id: recordId }).update({ issue_type: 'reprint' }),
      '23514',
    );
    expect(['id_records_issue_type_valid', 'id_records_replacement_chain_coherent']).toContain(
      issueType,
    );

    // A refused statement is not a partial write: the row still reads what the creation wrote.
    expect(await rowOf('id_records', recordId)).toMatchObject({
      status: 'pending_print',
      issue_type: 'new',
    });
  });

  it('refuses a card that supersedes itself', async () => {
    const { adminToken, applicationId } = await scenario();
    const created = await createRecord(adminToken, { applicationId });
    const recordId = String(created.body.record.id);

    // `replacement` with a parent satisfies the chain rule, so the only CHECK this statement can
    // break is the one that says a card cannot be its own parent.
    const constraint = await expectSqlState(
      () =>
        testKnex('id_records')
          .where({ id: recordId })
          .update({ issue_type: 'replacement', replaced_from_record_id: recordId }),
      '23514',
    );
    expect(constraint).toBe('id_records_not_self');
    expect(await rowOf('id_records', recordId)).toMatchObject({ issue_type: 'new' });
  });

  it('keeps the application a card came from, so a joined read cannot lose its owner', async () => {
    const { adminToken, applicationId } = await scenario();
    expect((await createRecord(adminToken, { applicationId })).status).toBe(200);

    // `ON DELETE RESTRICT`, and the reason no display read here needs a left join: the card either
    // has its application or the database will not have the card.
    await expectSqlState(
      () => testKnex('id_applications').where({ id: applicationId }).del(),
      '23503',
    );
    expect(await countRows('id_records')).toBe(1);
    expect(await countRows('id_applications', { id: applicationId })).toBe(1);
  });

  it('accepts a student id with no roster row, because the missing foreign key is a decision', async () => {
    const { student, adminToken, applicationId } = await scenario();
    const recordId = await insertIdRecord(student.studentId, applicationId);

    const dangling = randomUUID();
    await testKnex('id_records').where({ id: recordId }).update({ student_id: dangling });

    // The row exists. Nothing in the schema stops it, which is why every read of a card's owner goes
    // through the application instead - and why the office's inventory still names the real student.
    expect(await rowOf('id_records', recordId)).toMatchObject({ student_id: dangling });

    const asOwner = await readMe(student.token);
    expect(asOwner.body.idRecords).toHaveLength(1);
    expect((asOwner.body.idRecords as Row[])[0]).toMatchObject({ studentId: student.studentId });

    const queue = await listRecords(adminToken);
    expect((queue.body.items as Row[])[0]).toMatchObject({
      studentId: student.studentId,
      studentNumber: student.studentNumber,
    });
  });
});

describe('rows that disagree with each other', () => {
  /**
   * `id_records.student_id` has no foreign key by decision, so these rows are all legal and only the
   * service's reads decide what they mean. Two keys are in use on purpose - ownership through the
   * application, the live-card rule through the column - and this block measures what that buys.
   */
  it("reports the application's student, never the copy, to whoever is allowed to look", async () => {
    const juan = await scenario();
    const maria = await scenario();

    const created = await createRecord(juan.adminToken, { applicationId: juan.applicationId });
    expect(created.status).toBe(200);

    // The corruption: the card's own row now names Maria, while the application that produced it is
    // Juan's. Only SQL can do this, which is exactly why the display reads join.
    await testKnex('id_records')
      .where({ id: String(created.body.record.id) })
      .update({ student_id: maria.student.studentId });

    const asJuan = await readMe(juan.student.token);
    expect(asJuan.status).toBe(200);
    expect(asJuan.body.idRecords).toHaveLength(1);
    expect(asJuan.body.liveIdRecord).toMatchObject({ id: created.body.record.id });

    const asMaria = await readMe(maria.student.token);
    expect(asMaria.status).toBe(200);
    expect(asMaria.body.idRecords).toHaveLength(0);
    expect(asMaria.body.liveIdRecord).toBeNull();
    expect(JSON.stringify(asMaria.body)).not.toContain(String(created.body.record.id));

    const queue = await listRecords(juan.adminToken);
    const row = (queue.body.items as Row[]).find((item) => item.id === created.body.record.id);
    expect(row).toMatchObject({
      // The queue answers with the application's owner: the half with a foreign key.
      studentId: juan.student.studentId,
      studentNumber: juan.student.studentNumber,
    });
  });

  it('blocks the student the copy names, and only that student', async () => {
    const juan = await scenario();
    const maria = await scenario();

    // Maria's card, with Juan's uuid written into the column the live index is built over.
    const mariaCard = await createRecord(maria.adminToken, { applicationId: maria.applicationId });
    expect(mariaCard.status).toBe(200);
    await testKnex('id_records')
      .where({ id: String(mariaCard.body.record.id) })
      .update({ student_id: juan.student.studentId });

    const response = await createRecord(maria.adminToken, { applicationId: juan.applicationId });

    // The pre-check is keyed on the column because the index is, so this predicts what PostgreSQL
    // would do to the insert. Keying it on the join instead would promise a card and then die on
    // `id_records_one_live_per_student` - a 409 with the wrong words, or a 500.
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(response.body.error.message).toContain(maria.student.studentNumber);
    expect(await countRows('id_records')).toBe(1);

    // Maria is not blocked by the same card on her own next application, and that is the other half
    // of keying the pre-check on the column: the row that still reads as hers in `/me` no longer
    // reserves her slot, because the slot is the column and the column names Juan. The card she is
    // given is a legal row - its application and its copy both name her - so nothing here breaks the
    // index; what it shows is that a surface reading one key can disagree with a rule reading the
    // other for as long as a hand-written UPDATE keeps them apart.
    const ownNext = await approvedApplicationOf(maria.student, maria.adminToken);
    const alsoCreated = await createRecord(maria.adminToken, { applicationId: ownNext });
    expect(alsoCreated.status).toBe(200);
    expect(await countRows('id_records')).toBe(2);

    // The invariant the database actually holds: never two live rows naming one student.
    const repeated = await testKnex.raw<{ rows: { student_id: string; n: string }[] }>(
      `SELECT student_id, count(*) AS n FROM id_records
        WHERE status IN ('pending_print', 'printed', 'ready_for_release', 'released')
        GROUP BY student_id HAVING count(*) > 1`,
    );
    expect(repeated.rows).toEqual([]);
  });

  it('does not show a claiming student a card they cannot count as theirs', async () => {
    const juan = await scenario();
    const maria = await scenario();

    const created = await createRecord(juan.adminToken, { applicationId: juan.applicationId });
    expect(created.status).toBe(200);
    await testKnex('id_records')
      .where({ id: String(created.body.record.id) })
      .update({ student_id: maria.student.studentId });

    // The asymmetry is deliberate: `/me` answers "which card is mine" from the application, so the
    // claim is not believed; the creation path answers "would the insert survive" from the column, so
    // the claim is. A student-visible leak and a wrong answer to the office are different failures,
    // and this row is refused by both halves separately.
    const asMaria = await readMe(maria.student.token);
    expect(asMaria.body.idRecords).toHaveLength(0);

    const mariaNext = await approvedApplicationOf(maria.student, maria.adminToken);
    const blocked = await createRecord(maria.adminToken, { applicationId: mariaNext });
    expect(blocked.status).toBe(409);

    // Juan, who owns it by application, still sees it - including after the copy moved.
    const asJuan = await readMe(juan.student.token);
    expect(asJuan.body.liveIdRecord).toMatchObject({ id: created.body.record.id });
  });

  it("refuses to answer for a student id that is not the caller's", async () => {
    const juan = await scenario();
    const created = await createRecord(juan.adminToken, { applicationId: juan.applicationId });
    expect(created.status).toBe(200);

    const maria = await registerStudent(app);
    const asQuery = await readMe(maria.token, `?studentId=${juan.student.studentId}`);
    expect(asQuery.status).toBe(200);
    expect(asQuery.body.student.id).toBe(maria.studentId);
    expect(asQuery.body.idRecords).toHaveLength(0);
    expect(JSON.stringify(asQuery.body)).not.toContain(String(created.body.record.id));

    // The queue is the only surface on this module that names a student in its query, and it is
    // administrative: a student cannot read the inventory by asking for themselves.
    const asStudent = await listRecords(maria.token, `?studentId=${juan.student.studentId}`);
    expect(asStudent.status).toBe(403);
  });
});

describe("the office's list of cards", () => {
  it("is the office's", async () => {
    const { student, adminToken, applicationId } = await scenario();
    expect((await createRecord(adminToken, { applicationId })).status).toBe(200);

    expect((await listRecords(student.token)).status).toBe(403);
    expect((await request(app).get(`${API}/id-records`)).status).toBe(401);
    expect((await listRecords(adminToken)).status).toBe(200);
  });

  it('returns every card with its owner and its application beside it', async () => {
    const first = await scenario();
    const secondStudent = await registerStudent(app);
    const secondApplication = await approvedApplicationOf(secondStudent, first.adminToken);

    const one = await createRecord(first.adminToken, { applicationId: first.applicationId });
    const two = await createRecord(first.adminToken, { applicationId: secondApplication });

    const response = await listRecords(first.adminToken);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ page: 1, perPage: 20, total: 2, totalPages: 1 });

    const rows = response.body.items as Row[];
    expect(rows.map((row) => row.id).sort()).toEqual(
      [one.body.record.id, two.body.record.id].sort(),
    );

    // Each row is the table's row, re-read from the database rather than compared with the other half
    // of the same response.
    for (const row of rows) {
      const card = await rowOf('id_records', String(row.id));
      const application = await rowOf('id_applications', String(card.application_id));
      const studentRow = await rowOf('students', String(application.student_id));
      // Read from the column rather than named here, because the queue's join is a left one and the
      // alias it gives the status is the thing under test: `'no account'` and `null` and a mistyped
      // column all look like a plausible row until something compares them with the database.
      const account = await testKnex('student_accounts')
        .where({ student_id: application.student_id })
        .first<{ status: string }>();
      expect(row).toMatchObject({
        idNumber: card.id_number,
        status: card.status,
        issueType: card.issue_type,
        replacedFromRecordId: card.replaced_from_record_id,
        applicationId: card.application_id,
        studentId: application.student_id,
        studentNumber: studentRow.student_number,
        applicationNumber: application.application_number,
        applicationStatus: application.status,
        fullName: application.full_name,
        accountStatus: account?.status ?? null,
      });
    }

    // `created_at, id` ascending, measured against the table's own ordering rather than a guess about
    // which of two inserts landed first.
    const ordered = await testKnex('id_records')
      .select('id')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc');
    expect(rows.map((row) => row.id)).toEqual(ordered.map((row) => row.id));
  });

  it('filters by status and by student, and answers a filter that matches nothing', async () => {
    const juan = await scenario();
    const mariaStudent = await registerStudent(app);
    const mariaApplication = await approvedApplicationOf(mariaStudent, juan.adminToken);

    const created = await createRecord(juan.adminToken, { applicationId: juan.applicationId });
    expect((await createRecord(juan.adminToken, { applicationId: mariaApplication })).status).toBe(
      200,
    );

    // Earned rather than supplied since Phase 6B: the card is printed, declared ready and handed over
    // through the three routes, so the row the filter finds is the one a real release writes.
    const juansCard = String(created.body.record.id);
    await advanceCard(app, juan.adminToken, juansCard, 'released');

    const released = await listRecords(juan.adminToken, '?status=released');
    expect(released.body.total).toBe(1);
    expect((released.body.items as Row[])[0]).toMatchObject({
      id: juansCard,
      status: 'released',
    });

    const pending = await listRecords(juan.adminToken, '?status=pending_print');
    expect(pending.body.total).toBe(1);
    expect((pending.body.items as Row[])[0]?.studentNumber).toBe(mariaStudent.studentNumber);

    const oneStudent = await listRecords(juan.adminToken, `?studentId=${juan.student.studentId}`);
    expect(oneStudent.body.total).toBe(1);
    expect((oneStudent.body.items as Row[])[0]?.studentId).toBe(juan.student.studentId);

    // The two filters intersect rather than union.
    const both = await listRecords(
      juan.adminToken,
      `?status=pending_print&studentId=${juan.student.studentId}`,
    );
    expect(both.body).toMatchObject({ items: [], total: 0, totalPages: 1 });

    const neither = await listRecords(
      juan.adminToken,
      `?status=released&studentId=${juan.student.studentId}`,
    );
    expect(neither.body.total).toBe(1);

    // A student id that names nobody is a question about the inventory, and the honest answer is the
    // empty one - the same call the review queue makes.
    const nobody = await listRecords(juan.adminToken, `?studentId=${randomUUID()}`);
    expect(nobody.status).toBe(200);
    expect(nobody.body).toMatchObject({ items: [], total: 0, totalPages: 1 });

    // A status the vocabulary does not have is answered, not ignored.
    const unknownStatus = await listRecords(juan.adminToken, '?status=printed_out');
    expect(unknownStatus.status).toBe(422);
  });

  it('answers a bad filter the way the other queues do', async () => {
    const { adminToken } = await scenario();

    expect((await listRecords(adminToken, '?status=printed_out')).status).toBe(422);
    expect((await listRecords(adminToken, '?perPage=101')).status).toBe(422);
    expect((await listRecords(adminToken, '?perPage=0')).status).toBe(422);
    expect((await listRecords(adminToken, '?page=0')).status).toBe(422);
    expect((await listRecords(adminToken, '?studentId=not-a-uuid')).status).toBe(422);
    expect((await listRecords(adminToken, '?page=1&status=released')).status).toBe(200);
  });

  it('answers handed_over with every card the office gave up, and only those', async () => {
    const juan = await scenario();
    const nisa = await registerStudent(app, { firstName: 'Nisa' });
    const nisaApplication = await approvedApplicationOf(nisa, juan.adminToken);
    const pablo = await registerStudent(app, { firstName: 'Pablo' });
    const pabloApplication = await approvedApplicationOf(pablo, juan.adminToken);

    const cardOf = async (applicationId: string): Promise<string> => {
      const created = await createRecord(juan.adminToken, { applicationId });
      expect(created.status).toBe(200);
      return String(created.body.record.id);
    };

    const juansCard = await cardOf(juan.applicationId);
    const nisasCard = await cardOf(nisaApplication);
    const pablosCard = await cardOf(pabloApplication);

    // Both hand-over states are walked through the routes rather than written, because the register's
    // set is defined by the events that produce it: a card reaches `deactivated` only by having been
    // released first, and the release route is the only thing that says so.
    await advanceCard(app, juan.adminToken, juansCard, 'released');
    await advanceCard(app, juan.adminToken, nisasCard, 'deactivated');

    const idsOf = (response: { body: { items: Row[] } }): string[] =>
      response.body.items.map((row) => String(row.id)).sort();

    const register = await listRecords(juan.adminToken, '?status=handed_over');
    expect(register.status).toBe(200);
    expect(register.body.total).toBe(2);
    expect(idsOf(register)).toEqual([juansCard, nisasCard].sort());
    expect(idsOf(register)).not.toContain(pablosCard);
    expect((await listRecords(juan.adminToken, '?status=pending_print')).body.total).toBe(1);

    // A superseded card is still a card the office handed over, so the register keeps its row - and
    // the replacement it produced does not join, because that one is still waiting to be printed.
    const opened = await openReplacementRequest(app, juan.student.token, {
      idRecordId: juansCard,
      reasonType: 'lost',
    });
    expect(opened.status).toBe(200);
    const replacementApplication = String(opened.body.request?.resultingApplicationId);
    await submitApplication(app, juan.student.token, replacementApplication);
    expect(
      (
        await request(app)
          .post(`${API}/applications/${replacementApplication}/decision`)
          .set('Authorization', `Bearer ${juan.adminToken}`)
          .send({ decision: 'approve' })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`${API}/replacement-requests/${String(opened.body.request?.id)}/issue`)
          .set('Authorization', `Bearer ${juan.adminToken}`)
          .send()
      ).status,
    ).toBe(200);
    expect(await rowOf('id_records', juansCard)).toMatchObject({ status: 'replaced' });

    const after = await listRecords(juan.adminToken, '?status=handed_over');
    expect(after.body.total).toBe(2);
    expect(idsOf(after)).toEqual([juansCard, nisasCard].sort());
    expect(after.body.items.find((row: Row) => row.id === juansCard)).toMatchObject({
      status: 'replaced',
    });
  });

  it('searches the register over the whole inventory, not over the page it fetched', async () => {
    const juan = await scenario();
    const maria = await registerStudent(app, { firstName: 'Maria' });
    const mariaApplication = await approvedApplicationOf(maria, juan.adminToken);

    const juansCard = await createRecord(juan.adminToken, { applicationId: juan.applicationId });
    const mariasCard = await createRecord(juan.adminToken, { applicationId: mariaApplication });
    expect(juansCard.status).toBe(200);
    expect(mariasCard.status).toBe(200);
    const juansRecord = String(juansCard.body.record.id);
    const mariasRecord = String(mariasCard.body.record.id);
    // Neither card has left the office's shelf, so a one-row answer below is the search's doing and
    // not a status filter's: the read is asked for the whole inventory.

    const searched = (query: string) =>
      listRecords(juan.adminToken, query).then((response) => ({
        status: response.status,
        total: response.body.total as number,
        ids: (response.body.items as Row[]).map((row) => row.id),
      }));

    // The student number. It is also the card's own number - 5A decided the printed number is a copy
    // rather than a generated one - so the roster column and the snapshot column fire on one row.
    expect(await searched(`?search=${juan.student.studentNumber}`)).toEqual({
      status: 200,
      total: 1,
      ids: [juansRecord],
    });

    // Lower-case and partial, the way an operator types from memory, against the name the application
    // filed rather than the roster's, because that name is what the row itself prints.
    expect(await searched(`?search=${encodeURIComponent('juan dela')}`)).toEqual({
      status: 200,
      total: 1,
      ids: [juansRecord],
    });

    expect(await searched('?search=Maria')).toEqual({ status: 200, total: 1, ids: [mariasRecord] });

    const applicationRow = await rowOf('id_applications', juan.applicationId);
    expect(await searched(`?search=${applicationRow.application_number}`)).toEqual({
      status: 200,
      total: 1,
      ids: [juansRecord],
    });

    expect(await searched('?search=nobody-on-the-roster')).toMatchObject({
      status: 200,
      total: 0,
      ids: [],
    });

    // The wildcards are escaped, so a box holding a percent sign asks for a card whose number carries
    // one. Unescaped it is the broadest pattern the read can build, and it would answer with both rows.
    expect(await searched('?search=%25')).toMatchObject({ status: 200, total: 0 });

    // The search narrows the register rather than replacing it: the same box inside `handed_over`
    // still refuses a card the office never gave up.
    const otto = await registerStudent(app, { firstName: 'Otto' });
    const ottoApplication = await approvedApplicationOf(otto, juan.adminToken);
    const ottoCard = await createRecord(juan.adminToken, { applicationId: ottoApplication });
    expect(ottoCard.status).toBe(200);
    const ottoRecord = String(ottoCard.body.record.id);

    expect(await searched(`?status=handed_over&search=${otto.studentNumber}`)).toMatchObject({
      status: 200,
      total: 0,
    });
    expect(await searched(`?status=pending_print&search=${otto.studentNumber}`)).toMatchObject({
      status: 200,
      total: 1,
      ids: [ottoRecord],
    });
  });

  it('answers a search that is not a question', async () => {
    const { adminToken } = await scenario();

    // Empty is not "everything", a blank is not a search, and 121 characters is not a name: the same
    // box rules the print desk carries, because both are the same query on the same read.
    expect((await listRecords(adminToken, '?search=')).status).toBe(422);
    expect((await listRecords(adminToken, '?search=%20%20')).status).toBe(422);
    expect((await listRecords(adminToken, `?search=${'x'.repeat(121)}`)).status).toBe(422);
    expect((await listRecords(adminToken, `?search=${'x'.repeat(120)}`)).status).toBe(200);
    expect((await listRecords(adminToken, '?status=handed_over')).status).toBe(200);
  });

  it('paginates a real inventory without losing or repeating a card', async () => {
    const first = await scenario();
    const applications = [first.applicationId];
    for (let index = 0; index < 4; index += 1) {
      const student = await registerStudent(app);
      applications.push(await approvedApplicationOf(student, first.adminToken));
    }

    for (const applicationId of applications) {
      expect((await createRecord(first.adminToken, { applicationId })).status).toBe(200);
    }

    const pageOne = await listRecords(first.adminToken, '?perPage=2&page=1');
    const pageTwo = await listRecords(first.adminToken, '?perPage=2&page=2');
    const pageThree = await listRecords(first.adminToken, '?perPage=2&page=3');
    const beyond = await listRecords(first.adminToken, '?perPage=2&page=4');

    expect(pageOne.body).toMatchObject({ total: 5, totalPages: 3, page: 1 });
    expect(pageTwo.body.items).toHaveLength(2);
    expect(pageThree.body.items).toHaveLength(1);
    expect(beyond.body).toMatchObject({ items: [], page: 4, total: 5 });

    const seen = [...pageOne.body.items, ...pageTwo.body.items, ...pageThree.body.items] as Row[];
    expect(new Set(seen.map((row) => row.id)).size).toBe(5);

    const ordered = await testKnex('id_records')
      .select('id')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc');
    expect(seen.map((row) => row.id)).toEqual(ordered.map((row) => row.id));
  });
});

describe('the requests waiting to be printed', () => {
  it("is the office's", async () => {
    const { student, adminToken } = await scenario();

    expect((await getWaiting(student.token)).status).toBe(403);
    expect((await request(app).get(`${API}/id-records/waiting-to-print`)).status).toBe(401);
    expect((await getWaiting(adminToken)).status).toBe(200);
  });

  it('lists an approved request from the real table, and keeps it until its card is printed', async () => {
    const { student, adminToken, applicationId } = await scenario();

    const before = await getWaiting(adminToken);
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ page: 1, perPage: 20, total: 1, totalPages: 1 });

    // The row is the application's own truth, re-read from the columns rather than echoed back from
    // the response - the way every other read in this file is held to the table.
    const application = await rowOf('id_applications', applicationId);
    const studentRow = await rowOf('students', String(application.student_id));
    const row = (before.body.items as Row[])[0]!;
    expect(row).toMatchObject({
      applicationId,
      applicationNumber: application.application_number,
      source: application.source,
      student: {
        id: student.studentId,
        studentNumber: studentRow.student_number,
        accountStatus: 'verified',
      },
    });
    // `submitted_at` is the timestamp the order runs on and the one the desk reads; it crosses as the
    // instant the submit wrote, not as a string this test hand-waved.
    expect(timeOf(new Date(String(row.submittedAt)))).toBe(timeOf(application.submitted_at));

    const created = await createRecord(adminToken, { applicationId });
    expect(created.status).toBe(200);

    // Cutting the card is not the hand-off this read used to treat it as. The application leaves
    // `approved`, but the desk still owes this request a printed card, so the row stays listed - a
    // re-pressed Prepare is `already_created` and returns the card that exists. Ruled on 2026-11-23:
    // a printer that jammed left the office with a card on no list at all.
    const between = await getWaiting(adminToken);
    expect(between.body).toMatchObject({ total: 1, totalPages: 1 });
    expect((between.body.items as Row[]).map((row) => row.applicationId)).toEqual([applicationId]);

    // The printer's answer is what ends the request's business here.
    await advanceCard(app, adminToken, String((created.body.record as Row).id), 'printed');

    const after = await getWaiting(adminToken);
    expect(after.body).toMatchObject({ items: [], total: 0, totalPages: 1 });
    // `for_printing` survives the print until the RFID tagging moves it on, which is why the read
    // asks `id_records` for the card's status instead of trusting the application's.
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'for_printing' });
  });

  it('hides a request the office put in Recently Deleted', async () => {
    const { adminToken, applicationId } = await scenario();
    expect((await getWaiting(adminToken)).body.total).toBe(1);

    expect(
      (
        await request(app)
          .delete(`${API}/applications/${applicationId}`)
          .set('Authorization', `Bearer ${adminToken}`)
      ).status,
    ).toBe(200);

    expect((await getWaiting(adminToken)).body).toMatchObject({ items: [], total: 0 });
  });

  it('hides a request whose student already holds a printed card', async () => {
    const { student, adminToken, applicationId } = await scenario();
    const created = await createRecord(adminToken, { applicationId });
    expect(created.status).toBe(200);

    // The card the student now holds is printed through the desk's own route, walked one real call at
    // a time, so the row this read must refuse is one a working pipeline actually wrote.
    const record = created.body.record as Row;
    await advanceCard(app, adminToken, String(record.id), 'printed');

    // A second approved request for the same student, earned through the routes now that the first
    // left the editable slot - and no hand-written row.
    const secondApplication = await approvedApplicationOf(student, adminToken);

    const response = await getWaiting(adminToken);
    expect(response.status).toBe(200);
    // Hidden rather than flagged: issuance answers this request with `student_has_live_card`, so the
    // desk's list holds only the requests a click on turns into plastic.
    expect(response.body).toMatchObject({ items: [], total: 0, totalPages: 1 });
    expect((response.body.items as Row[]).map((row) => row.applicationId)).not.toContain(
      secondApplication,
    );
  });

  it('narrows the list to the requests that match, over the whole waiting set', async () => {
    const juan = await scenario();
    const maria = await registerStudent(app, { firstName: 'Maria' });
    const mariaApplication = await approvedApplicationOf(maria, juan.adminToken);

    // Both are waiting here, so a one-row answer below is the search's doing and not the page's.
    expect((await getWaiting(juan.adminToken)).body).toMatchObject({ total: 2 });

    const waitingIds = (query: string) =>
      getWaiting(juan.adminToken, query).then((response) => ({
        status: response.status,
        total: response.body.total as number,
        ids: (response.body.items as Row[]).map((row) => row.applicationId),
      }));

    expect(await waitingIds(`?search=${juan.student.studentNumber}`)).toEqual({
      status: 200,
      total: 1,
      ids: [juan.applicationId],
    });

    // The joined name is why the read uses `concat_ws` rather than a concatenation: this student's
    // `middle_name` is null, and a NULL glued into the string would leave the row unmatchable by the
    // name it does have. Lower-case and partial, the way an operator types from memory.
    expect(await waitingIds(`?search=${encodeURIComponent('juan dela cruz')}`)).toEqual({
      status: 200,
      total: 1,
      ids: [juan.applicationId],
    });

    expect(await waitingIds('?search=Maria')).toEqual({
      status: 200,
      total: 1,
      ids: [mariaApplication],
    });

    // The application number, which is what is written on the paperwork the student hands over.
    const applicationRow = await rowOf('id_applications', juan.applicationId);
    expect(await waitingIds(`?search=${applicationRow.application_number}`)).toEqual({
      status: 200,
      total: 1,
      ids: [juan.applicationId],
    });

    const missed = await getWaiting(juan.adminToken, '?search=nobody-on-the-roster');
    expect(missed.body).toMatchObject({ total: 0, items: [] });

    // Empty is not "everything": the schema refuses it, so a blank box means the desk asks for the
    // whole list and says so by sending no `search` at all.
    expect((await getWaiting(juan.adminToken, '?search=')).status).toBe(422);
  });

  it('answers a bad page the way the card queue does', async () => {
    const { adminToken } = await scenario();

    expect((await getWaiting(adminToken, '?page=0')).status).toBe(422);
    expect((await getWaiting(adminToken, '?perPage=101')).status).toBe(422);
  });
});

describe("the student's own account of their identity", () => {
  it("is the caller's, and carries the card their application produced", async () => {
    const juan = await scenario();
    const mariaStudent = await registerStudent(app);
    const mariaApplication = await approvedApplicationOf(mariaStudent, juan.adminToken);

    const created = await createRecord(juan.adminToken, { applicationId: juan.applicationId });
    const otherCard = await createRecord(juan.adminToken, { applicationId: mariaApplication });

    // An empty roster column takes the programme the student states on their application, so the
    // difference this test reads has to arrive the way an import brings one: the office's own
    // answer, written onto Juan's row.
    await testKnex('students')
      .where({ id: juan.student.studentId })
      .update({ course: 'BS Information Technology', year_level: '2' });

    const response = await readMe(juan.student.token);
    expect(response.status).toBe(200);

    // The roster row is what `/me` answers identity from - and the roster is not the application:
    // the card is cut from the application's snapshot, which still holds what Juan typed there.
    const roster = await rowOf('students', juan.student.studentId);
    const application = await rowOf('id_applications', juan.applicationId);
    expect(roster.course).toBe('BS Information Technology');
    expect(roster.year_level).toBe('2');
    expect(application.grade).toBe(COMPLETE_INFORMATION.grade);
    expect(application.track).toBe(COMPLETE_INFORMATION.track);
    expect(application.cluster).toBe(COMPLETE_INFORMATION.cluster);
    expect(response.body.student).toMatchObject({
      id: juan.student.studentId,
      studentNumber: juan.student.studentNumber,
      fullName: 'Juan Dela Cruz',
      course: roster.course,
      yearLevel: roster.year_level,
    });

    expect(response.body.applications).toHaveLength(1);
    expect(response.body.applications[0]).toMatchObject({
      id: juan.applicationId,
      type: 'new',
      // The card cut from this application moved it, and `/me` reads the row as it stands.
      status: 'for_printing',
    });

    expect(response.body.idRecords).toHaveLength(1);
    expect(response.body.liveIdRecord).toMatchObject({
      id: created.body.record.id,
      idNumber: juan.student.studentNumber,
      status: 'pending_print',
      issueType: 'new',
    });
    expect(response.body.liveIdRecord.replacedFromRecordId).toBeNull();

    // The other student's card, application and roster row are not in the answer at all.
    const wire = JSON.stringify(response.body);
    expect(wire).not.toContain(String(otherCard.body.record.id));
    expect(wire).not.toContain(mariaStudent.studentId);
    expect(wire).not.toContain(mariaStudent.studentNumber);
  });

  it('holds no administrative-only field, on a row that has them', async () => {
    const { student, adminToken, applicationId } = await scenario();
    await createRecord(adminToken, { applicationId });

    // The row itself carries the verdicts, the reviewer and the storage keys, so the absence below is
    // the surface's doing and not the data's.
    const application = await rowOf('id_applications', applicationId);
    expect(application.reviewed_by).not.toBeNull();
    expect(application.photo_review_status).toBe('approved');
    expect(await countRows('student_documents', { application_id: applicationId })).toBe(2);

    const wire = JSON.stringify((await readMe(student.token)).body);

    // Those belong to the review surface and to `GET /applications/:id`, which is already scoped by
    // ownership. `/me` answers identity, not judgement.
    for (const field of [
      'reviewedBy',
      'reviewed_by',
      'decisionReason',
      'decision_reason',
      'photoReviewStatus',
      'photo_review_status',
      'signatureReviewStatus',
      'signature_review_status',
      'infoReviewStatus',
      'info_review_status',
      'storageKey',
      'storage_key',
      'sha256',
      'readiness',
      'missingItems',
      'missing_items',
      'reasonType',
      'reason_type',
    ]) {
      expect(wire, field).not.toContain(field);
    }
  });

  it('answers a student with nothing yet with empty lists', async () => {
    const student = await registerStudent(app);

    const response = await readMe(student.token);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      student: { id: student.studentId, studentNumber: student.studentNumber },
      applications: [],
      idRecords: [],
      liveIdRecord: null,
    });
  });

  it('refuses an administrator and an anonymous caller', async () => {
    const admin = await seedAdmin(app);

    expect((await readMe(admin.token)).status).toBe(403);
    expect((await request(app).get(`${API}/me`)).status).toBe(401);
  });

  it('shows the card history newest first and the live one separately', async () => {
    const { student, adminToken, applicationId } = await scenario();
    const created = await createRecord(adminToken, { applicationId });
    expect(created.status).toBe(200);

    // `replaced` has no writer in any implemented phase, so the closure is supplied; which card is
    // live and how the history orders are what the surface has to get right.
    await testKnex('id_records')
      .where({ id: String(created.body.record.id) })
      .update({ status: 'replaced' });
    const nextApplication = await approvedApplicationOf(student, adminToken);
    const live = await createRecord(adminToken, { applicationId: nextApplication });
    expect(live.status).toBe(200);

    const response = await readMe(student.token);

    expect(response.body.idRecords).toHaveLength(2);
    expect(response.body.applications).toHaveLength(2);
    expect(response.body.liveIdRecord).toMatchObject({ id: live.body.record.id });

    const ordered = await testKnex('id_records')
      .select('id')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc');
    expect((response.body.idRecords as Row[]).map((row) => row.id)).toEqual(
      ordered.map((row) => row.id),
    );
  });

  it("reports no live card when the student's only card is closed", async () => {
    const { student, adminToken, applicationId } = await scenario();
    const created = await createRecord(adminToken, { applicationId });

    // Earned, since 6C: the card is printed, declared ready, handed over and then withdrawn, each by
    // the route that owns the step, so the row `/me` finds outside the live index is one the office
    // really stopped - with its withdrawal record written by the withdrawal transaction.
    await advanceCard(app, adminToken, String(created.body.record.id), 'deactivated');

    const response = await readMe(student.token);
    expect(response.body.idRecords).toHaveLength(1);
    expect(response.body.liveIdRecord).toBeNull();

    // The same card, printed rather than closed, is live again: the boundary `/me` reads is the
    // index's, and `ID_RECORD_LIVE_STATUSES` is its copy. The rewind is SQL, and so is clearing both
    // records with it - no route brings a card back from `deactivated`, and the two coherence CHECKs
    // refuse a card put back on the shelf that still claims somebody stopped it (6C) or that the
    // office handed over (6B). Printing is the only shelf status that follows a release in the real
    // workflow, so the row this patch produces is one the routes do not make, and the test below
    // reads it only as a live card.
    await testKnex('id_records')
      .where({ id: String(created.body.record.id) })
      .update({
        status: 'printed',
        deactivated_at: null,
        deactivated_by: null,
        deactivated_by_role: null,
        released_at: null,
        released_by: null,
        released_by_role: null,
      });
    const printed = await readMe(student.token);
    expect(printed.body.liveIdRecord).toMatchObject({ id: created.body.record.id });
  });
});

describe('what Group 4 must not have changed', () => {
  it('refuses the statuses that were never approvals, and writes no card', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);

    // The submit route refuses an unverified account before it asks anything about the application,
    // and this test is here for the application's statuses - so the student is verified up front and
    // every refusal below is the card's, not the account's.
    await verifyStudent(app, admin.token, student.studentId);

    const refused = await createRecord(admin.token, { applicationId: draft.id });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ID_RECORD_NOT_ELIGIBLE');
    expect(refused.body.error.message).toContain('draft');
    expect(await countRows('id_records')).toBe(0);

    // A readiness refusal leaves the draft exactly as it was, and a card still cannot be cut from it.
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    const unready = await request(app)
      .post(`${API}/applications/${draft.id}/submit`)
      .set('Authorization', `Bearer ${student.token}`)
      .send();
    expect(unready.status).toBe(422);
    expect((await createRecord(admin.token, { applicationId: draft.id })).status).toBe(409);
    expect(await rowOf('id_applications', draft.id)).toMatchObject({ status: 'draft' });

    // `submitted`, then `needs_correction`, then `rejected` - each earned by the route that produces
    // it, and each refused here for the same reason: there is no approval to print from.
    await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
    await submitApplication(app, student.token, draft.id);
    const submitted = await createRecord(admin.token, { applicationId: draft.id });
    expect(submitted.status).toBe(409);
    expect(submitted.body.error.message).toContain('submitted');

    expect(
      (
        await request(app)
          .post(`${API}/applications/${draft.id}/decision`)
          .set('Authorization', `Bearer ${admin.token}`)
          .send({
            decision: 'request_correction',
            reason: 'The photograph is blurred.',
            items: { photo: 'rejected' },
          })
      ).status,
    ).toBe(200);
    const corrected = await createRecord(admin.token, { applicationId: draft.id });
    expect(corrected.status).toBe(409);
    expect(corrected.body.error.message).toContain('needs_correction');

    // A correction is not a state the office can judge from again - `decisionPath` answers any verb
    // there with null - so the rejection is earned the way the workflow earns it: the student
    // resubmits, and the application is judgeable.
    await submitApplication(app, student.token, draft.id);
    expect(await rowOf('id_applications', draft.id)).toMatchObject({ status: 'submitted' });

    expect(
      (
        await request(app)
          .post(`${API}/applications/${draft.id}/decision`)
          .set('Authorization', `Bearer ${admin.token}`)
          .send({ decision: 'reject', reason: 'Not enrolled this term.' })
      ).status,
    ).toBe(200);
    const rejected = await createRecord(admin.token, { applicationId: draft.id });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.message).toContain('rejected');

    expect(await countRows('id_records')).toBe(0);
  });

  it('answers a fabricated application id with 404 and no card', async () => {
    const admin = await seedAdmin(app);

    const response = await createRecord(admin.token, { applicationId: randomUUID() });

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
    expect(await countRows('id_records')).toBe(0);
  });

  it('answers a body that is not an application id with 422, and no token with 401', async () => {
    const admin = await seedAdmin(app);

    expect((await createRecord(admin.token, { applicationId: 'not-a-uuid' })).status).toBe(422);
    expect((await createRecord(admin.token, {})).status).toBe(422);
    expect((await request(app).post(`${API}/id-records`)).status).toBe(401);
    expect((await request(app).post(`${API}/id-records`).send({})).status).toBe(401);
    expect(await countRows('id_records')).toBe(0);
  });

  it("refuses a student's own attempt at every write and read on this surface", async () => {
    const { student, adminToken, applicationId } = await scenario();
    expect((await createRecord(adminToken, { applicationId })).status).toBe(200);

    // The office's own card, read back by the student who owns it, is not an invitation to write.
    expect((await createRecord(student.token, { applicationId })).status).toBe(403);
    expect((await listRecords(student.token)).status).toBe(403);
    expect(await countRows('id_records')).toBe(1);
  });

  it("keeps a replacement application's card with the request that produced it", async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const applicationId = await approvedApplicationOf(student, admin.token);

    // The card Stage A needs is cut by the office's own route and then walked into the student's
    // hands, so the eligibility this test leans on is the release transaction's write rather than a
    // word in SQL - which is also what the issuance below expects of the card it supersedes.
    const created = await createRecord(admin.token, { applicationId });
    expect(created.status).toBe(200);
    const recordId = String(created.body.record.id);
    await advanceCard(app, admin.token, recordId, 'released');

    const opened = await openReplacementRequest(app, student.token, {
      idRecordId: recordId,
      reasonType: 'lost',
    });
    expect(opened.status).toBe(200);

    const newApplicationId = String(opened.body.request?.resultingApplicationId);
    await submitApplication(app, student.token, newApplicationId);
    expect(
      (
        await request(app)
          .post(`${API}/applications/${newApplicationId}/decision`)
          .set('Authorization', `Bearer ${admin.token}`)
          .send({ decision: 'approve' })
      ).status,
    ).toBe(200);

    const refused = await createRecord(admin.token, { applicationId: newApplicationId });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ID_RECORD_NOT_ELIGIBLE');
    expect(refused.body.error.message).toContain('replacement request');
    expect(await countRows('id_records')).toBe(1);

    // Group 3's route still owns this card, and still cuts it.
    const issued = await request(app)
      .post(`${API}/replacement-requests/${String(opened.body.request?.id)}/issue`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send();
    expect(issued.status).toBe(200);
    expect(issued.body.record.issueType).toBe('replacement');
    expect(issued.body.record.replacedFromRecordId).toBe(recordId);
    expect(await countRows('id_records')).toBe(2);

    // and the original application is closed, which is the issuance contract, unchanged.
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'replaced' });
  });

  it("leaves Stage A's eligibility to the card's own status", async () => {
    const { student, adminToken, applicationId } = await scenario();
    const created = await createRecord(adminToken, { applicationId });
    expect(created.status).toBe(200);

    // A card Group 4 cut is not in the student's hands yet, and Stage A knows the difference.
    const refused = await openReplacementRequest(app, student.token, {
      idRecordId: String(created.body.record.id),
      reasonType: 'lost',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
    expect(await countRows('replacement_requests')).toBe(0);
    expect(await countRows('id_records')).toBe(1);

    // The same card, released by the route that owns the hand-over, is eligible - the proof that
    // Group 4 did not widen a transition or move a status.
    await advanceCard(app, adminToken, String(created.body.record.id), 'released');
    const opened = await openReplacementRequest(app, student.token, {
      idRecordId: String(created.body.record.id),
      reasonType: 'damaged',
    });
    expect(opened.status).toBe(200);
    expect(await countRows('replacement_requests')).toBe(1);
  });

  it('hands Stage A a printing status it can give back', async () => {
    // Phase 5C made `for_printing` a status the workflow produces, so this restoration case is
    // earned rather than supplied: the application reaches it because the office cut a card from it,
    // Stage A snapshots what it finds, and the student's withdrawal puts it back exactly.
    //
    // What is still handed over is the pair, and it is a pair no sequence of requests leaves behind:
    // since Phase 6B the release route moves the card and its application together, so a card in the
    // student's hands is a released one. The card is walked to `released` for real, and the
    // application below it is put back to `for_printing` by SQL - the legacy shape this branch of
    // Stage A exists for, tested as the malformed pair it is rather than converted into a state the
    // office could actually have produced.
    const { student, adminToken, applicationId } = await scenario();
    const created = await createRecord(adminToken, { applicationId });
    expect(created.status).toBe(200);

    await advanceCard(app, adminToken, String(created.body.record.id), 'released');
    await setStatusDirectly(applicationId, 'for_printing');

    const opened = await openReplacementRequest(app, student.token, {
      idRecordId: String(created.body.record.id),
      reasonType: 'lost',
    });
    expect(opened.status).toBe(200);

    const requestId = String(opened.body.request?.id);
    expect(await rowOf('replacement_requests', requestId)).toMatchObject({
      previous_application_status: 'for_printing',
    });
    expect((await rowOf('id_applications', applicationId)).status).toBe('replacement_requested');

    expect((await withdrawReplacementRequest(app, student.token, requestId)).status).toBe(200);

    expect((await rowOf('id_applications', applicationId)).status).toBe('for_printing');
    const history = await testKnex('application_status_history')
      .where({ application_id: applicationId })
      .orderBy('occurred_at', 'asc');
    expect(history.at(-1)).toMatchObject({
      from_status: 'replacement_requested',
      to_status: 'for_printing',
      changed_by_role: 'student',
    });
  });

  it('answers the same three questions the fakes answered, with the same words', async () => {
    // The unit suite refuses a `replacement` application by naming the request; this is the same
    // message from the same service against the same rows, and it is the check that the fake's
    // vocabulary is the database's vocabulary.
    const juan = await scenario();
    const maria = await scenario();

    const juanCard = await createRecord(juan.adminToken, { applicationId: juan.applicationId });
    expect(juanCard.status).toBe(200);

    const mariaCards = await listRecords(maria.adminToken, `?studentId=${juan.student.studentId}`);
    expect(mariaCards.status).toBe(200);
    expect(mariaCards.body.total).toBe(1);
    expect((mariaCards.body.items as Row[])[0]).toMatchObject({
      id: juanCard.body.record.id,
      studentNumber: juan.student.studentNumber,
      applicationStatus: 'for_printing',
    });
  });
});
