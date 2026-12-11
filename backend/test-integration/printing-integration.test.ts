import type { Express } from 'express';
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
  setStatusDirectly,
  submitApplication,
} from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Phase 5C Group 2 - the print attempt - against PostgreSQL.
 *
 * `backend/test/id-records-printing.test.ts` proves the guard order, the refusal vocabulary and the
 * per-card count on the in-memory fakes. The questions only this database can answer are the ones
 * this file asks:
 *
 * - whether the card move and the log row are one fact. A print attempt writes two rows in one
 *   transaction; a failure between them is the state a later phase would have to guess about, so it
 *   is tested with a trigger that refuses the second statement, the way the review suite tests the
 *   history insert beside a decision.
 * - whether the attempt number the service counts is a database fact. `max(attempt) + 1` is read
 *   under the card's lock, and `id_print_events_attempt_unique` is what makes the lock matter; both
 *   halves are probed with SQL here, because no route can send the illegal row.
 * - whether `updated_at` proves the single-move rule. `id_records` carries the `set_updated_at`
 *   trigger, so a reprint that leaves the status alone leaves the timestamp alone too - a claim no
 *   response body can be checked against.
 * - whether the log is evidence. The append-only trigger, the note CHECK's blank rule and the two
 *   foreign-key directions are all reads of the table rather than of the API.
 *
 * What is earned and what is supplied follows the other files in this suite: registration, the two
 * uploads, the submit, the approval and the card itself all come from routes, so the card arrives at
 * `pending_print` because Phase 5C's own creation moved its application. What is still supplied is
 * the card's physical status for `replaced`, which no print test has a replacement workflow for, and
 * it happens through {@link placeCard}, which names the status it hands over. `ready_for_release` is no
 * longer one of them: Phase 5D gave it a route, `released` is not either: Phase 6B gave the hand-over a
 * route of its own, and since 6C neither is `deactivated`, which the withdrawal route reaches from the
 * hand-over. Printing only ever refuses or records against those rows, so what is supplied is the
 * card's earlier history, never a result this call could have produced.
 *
 * As in the rest of the suite, `resetTestData` truncates `users` before every test, so each test
 * seeds the administrator whose uuid it asserts on.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to print on "${name}".`);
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

function timeOf(value: unknown): number {
  if (!(value instanceof Date)) throw new Error(`Expected a timestamp, got ${String(value)}.`);
  return value.getTime();
}

/** Every attempt logged against one card, in the order the index returns them. */
async function eventsOf(recordId: string): Promise<Row[]> {
  return (await testKnex('id_print_events')
    .where({ id_record_id: recordId })
    .orderBy('attempt', 'asc')) as Row[];
}

/** One attempt's row, read by the number the log gives it - the column reads below want a row, not a list. */
async function eventOf(recordId: string, attempt: number): Promise<Row> {
  const row = await testKnex('id_print_events')
    .where({ id_record_id: recordId, attempt })
    .first<Row>();
  if (!row) throw new Error(`No print event ${attempt} for card ${recordId}.`);
  return row;
}

/** The database's answer to a statement that has to fail, by SQLSTATE, with the constraint's name. */
async function expectSqlState(action: () => Promise<unknown>, code: string): Promise<string> {
  const failure = await expectFailure(action, code);
  return failure.constraint;
}

/**
 * The same probe, for a refusal that carries no constraint name.
 *
 * A trigger raises with its own words rather than a database object's, so `id_print_events`'s
 * append-only rule identifies itself in the message - which is why this returns the pair instead of
 * only the constraint.
 */
async function expectFailure(
  action: () => Promise<unknown>,
  code: string,
): Promise<{ constraint: string; message: string }> {
  try {
    await action();
  } catch (error) {
    const raised = sqlErrorCode(error);
    if (raised !== code) {
      throw new Error(`Expected SQLSTATE ${code}, got ${String(raised)}: ${String(error)}`, {
        cause: error,
      });
    }
    const driver = error as { constraint?: string; sqlMessage?: string; message?: string };
    return {
      constraint: String(driver.constraint ?? ''),
      message: String(driver.sqlMessage ?? driver.message ?? ''),
    };
  }

  throw new Error(`Expected SQLSTATE ${code}; the statement succeeded.`);
}

function printRecord(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

/** Phase 5D's route, used here the way the office uses it: no body, and it moves the pair. */
function markReady(token: string, recordId: string) {
  return request(app)
    .post(`${API}/id-records/${recordId}/ready-for-release`)
    .set('Authorization', `Bearer ${token}`);
}

/**
 * Draft, two real uploads, the office's verdict on the account, the student's submit and an
 * administrator's approval - through routes.
 *
 * The verification comes before the submit because the submit route requires it: an account nobody
 * has judged is refused, so a fixture that wants an approved application - and through it a card -
 * has to bring the student to the office before it can bring the application there.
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

/**
 * A student, an administrator, and the card the office cut from their approved application.
 *
 * The card comes from `POST /id-records`, so it is on the table with the shape the creation writes
 * and its application is at `for_printing` - both of which the tests below assert rather than
 * assume, because "printing never touches the application" is only a claim about a card whose
 * application the creation did touch.
 */
async function cardOnTheDesk(): Promise<{
  readonly student: RegisteredStudent;
  readonly adminId: string;
  readonly adminToken: string;
  readonly applicationId: string;
  readonly recordId: string;
}> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);
  const applicationId = await approvedApplicationOf(student, admin.token);

  // The account was already verified inside `approvedApplicationOf` - the submit could not have
  // happened without it - which is also what lets the creation below cut a card at all.
  const created = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ applicationId });

  if (created.status !== 200) {
    throw new Error(`Card creation failed: ${created.status} ${JSON.stringify(created.body)}`);
  }

  return {
    student,
    adminId: admin.id,
    adminToken: admin.token,
    applicationId,
    recordId: String(created.body.record.id),
  };
}

/**
 * Hand an earned card a physical status no implemented route writes.
 *
 * One caller passes it: Phase 5B's `replaced`, which only an issuance reaches and no print test needs
 * the whole replacement workflow for. What is under test is only ever what a print attempt does when
 * it finds a closed card, so the shortcut is the card's past rather than the call's result - and
 * since 5D, 6B and 6C, `ready_for_release`, `released` and `deactivated` are not among the statuses
 * this reaches: a card waiting on the shelf, one that left it and one the office stopped are all
 * reached through their own routes instead.
 */
async function placeCard(recordId: string, status: string): Promise<Row> {
  await testKnex('id_records').where({ id: recordId }).update({ status });
  return rowOf('id_records', recordId);
}

describe('the first successful pass at a card', () => {
  it('moves the card, logs the attempt, and leaves the application alone', async () => {
    const { student, adminId, adminToken, applicationId, recordId } = await cardOnTheDesk();
    const cardBefore = await rowOf('id_records', recordId);
    const applicationBefore = await rowOf('id_applications', applicationId);
    const historyBefore = await countRows('application_status_history', {
      application_id: applicationId,
    });

    const response = await printRecord(adminToken, recordId, { result: 'printed_ok' });
    expect(response.status).toBe(200);
    expect(response.body.record).toMatchObject({ id: recordId, status: 'printed' });
    expect(response.body.event).toMatchObject({ attempt: 1, result: 'printed_ok', note: null });

    const card = await rowOf('id_records', recordId);
    expect(card.status).toBe('printed');
    // The `set_updated_at` trigger is the proof that this is the write that moved the card, and the
    // reason a reprint below cannot quietly be a second one.
    expect(timeOf(card.updated_at)).toBeGreaterThan(timeOf(cardBefore.updated_at));
    expect(card.created_at).toEqual(cardBefore.created_at);
    expect(card.id_number).toBe(student.studentNumber);

    const event = await eventOf(recordId, 1);
    expect(event).toMatchObject({
      id_record_id: recordId,
      attempt: 1,
      result: 'printed_ok',
      note: null,
      performed_by: adminId,
      performed_by_role: 'admin',
    });
    expect(event.occurred_at).toBeInstanceOf(Date);
    expect(event.created_at).toBeInstanceOf(Date);
    expect(event.id).toBe(response.body.event.id);

    // The other half of the rule: an attempt is a fact about the card, and the application it was cut
    // from is a different object. Nothing here moved, and nothing here was recorded.
    const application = await rowOf('id_applications', applicationId);
    expect(application.status).toBe(applicationBefore.status);
    expect(timeOf(application.updated_at)).toBe(timeOf(applicationBefore.updated_at));
    expect(await countRows('application_status_history', { application_id: applicationId })).toBe(
      historyBefore,
    );
    expect(await countRows('id_records')).toBe(1);
    expect(await countRows('id_print_events')).toBe(1);
  });

  it('rolls the card back when the log refuses the attempt', async () => {
    // The only way to ask the question: no request body can make the event INSERT fail, so a trigger
    // does. The card move and the log row commit together or not at all, and the assertion is that
    // the card still reads `pending_print` with a timestamp that never moved.
    const { adminToken, recordId } = await cardOnTheDesk();
    const before = await rowOf('id_records', recordId);

    await testKnex.raw(`
      CREATE OR REPLACE FUNCTION test_fail_print_event_insert() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        RAISE EXCEPTION 'forced print event failure' USING ERRCODE = 'check_violation';
      END;
      $fn$
    `);
    await testKnex.raw(`
      CREATE TRIGGER test_id_print_events_fails
        BEFORE INSERT ON id_print_events
        FOR EACH ROW EXECUTE FUNCTION test_fail_print_event_insert()
    `);

    try {
      const response = await printRecord(adminToken, recordId, { result: 'printed_ok' });
      expect(response.status).toBe(500);

      const after = await rowOf('id_records', recordId);
      expect(after.status).toBe('pending_print');
      expect(timeOf(after.updated_at)).toBe(timeOf(before.updated_at));
      expect(await countRows('id_print_events')).toBe(0);
    } finally {
      await testKnex.raw('DROP TRIGGER IF EXISTS test_id_print_events_fails ON id_print_events');
      await testKnex.raw('DROP FUNCTION IF EXISTS test_fail_print_event_insert()');
    }
  });

  it('records a second success as another attempt, not as a second move', async () => {
    const { adminToken, recordId } = await cardOnTheDesk();
    expect((await printRecord(adminToken, recordId, { result: 'printed_ok' })).status).toBe(200);
    const afterFirst = await rowOf('id_records', recordId);

    const reprint = await printRecord(adminToken, recordId, { result: 'printed_ok' });
    expect(reprint.status).toBe(200);
    expect(reprint.body.record.status).toBe('printed');
    expect(reprint.body.event.attempt).toBe(2);

    // The strongest form of "a reprint is an additional pass, not a reversal": the UPDATE never ran,
    // so the trigger that stamps a write never fired either.
    const afterSecond = await rowOf('id_records', recordId);
    expect(afterSecond.status).toBe('printed');
    expect(timeOf(afterSecond.updated_at)).toBe(timeOf(afterFirst.updated_at));
    expect((await eventsOf(recordId)).map((event) => event.attempt)).toEqual([1, 2]);
  });
});

describe('an attempt that failed', () => {
  it('leaves the card where it was and keeps what went wrong', async () => {
    const { adminToken, recordId } = await cardOnTheDesk();

    const response = await printRecord(adminToken, recordId, {
      result: 'printed_failed',
      note: 'Tray 2 jammed on the third sheet.',
    });

    expect(response.status).toBe(200);
    expect(response.body.record.status).toBe('pending_print');
    expect(response.body.event).toMatchObject({ attempt: 1, result: 'printed_failed' });

    const card = await rowOf('id_records', recordId);
    expect(card.status).toBe('pending_print');

    const event = await eventOf(recordId, 1);
    expect(event).toMatchObject({
      result: 'printed_failed',
      note: 'Tray 2 jammed on the third sheet.',
      performed_by_role: 'admin',
    });
  });

  it('is refused before any table is asked when it carries no reason', async () => {
    // The service's schema and the table's CHECK refuse the same statement, and the request never
    // reaches SQL. The point of counting rows afterwards is that neither half leaves a trace.
    const { adminToken, recordId } = await cardOnTheDesk();

    const refused = await printRecord(adminToken, recordId, { result: 'printed_failed' });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details[0]).toMatchObject({ path: 'note' });

    expect(await countRows('id_print_events')).toBe(0);
    expect((await rowOf('id_records', recordId)).status).toBe('pending_print');
  });

  it('is logged against a card that has already been printed', async () => {
    const { adminToken, recordId } = await cardOnTheDesk();
    await printRecord(adminToken, recordId, { result: 'printed_ok' });
    const printed = await rowOf('id_records', recordId);

    const failed = await printRecord(adminToken, recordId, {
      result: 'printed_failed',
      note: 'The second card came out smudged.',
    });

    expect(failed.status).toBe(200);
    expect(failed.body.record.status).toBe('printed');
    expect(failed.body.event.attempt).toBe(2);
    expect(timeOf((await rowOf('id_records', recordId)).updated_at)).toBe(
      timeOf(printed.updated_at),
    );
  });
});

describe('a card the printer may not touch', () => {
  it('prints a card that is waiting to be handed over and leaves it waiting', async () => {
    const { adminToken, applicationId, recordId } = await cardOnTheDesk();
    expect((await printRecord(adminToken, recordId, { result: 'printed_ok' })).status).toBe(200);
    // Earned, not supplied, since Phase 5D: the office declares the card ready through its own route,
    // so the shelf state this test starts from is the one a real desk gets to.
    expect((await markReady(adminToken, recordId)).status).toBe(200);
    const waiting = await rowOf('id_records', recordId);

    const response = await printRecord(adminToken, recordId, { result: 'printed_ok' });

    expect(response.status).toBe(200);
    expect(response.body.record.status).toBe('ready_for_release');
    expect(response.body.event.attempt).toBe(2);

    // Nothing to print again means nothing to write: the status the office declared stays, and so
    // does the timestamp beside it. The log carries the pass, and the readiness a print would have
    // had to undo is still the word the application beside the card gives.
    const after = await rowOf('id_records', recordId);
    expect(after.status).toBe('ready_for_release');
    expect(timeOf(after.updated_at)).toBe(timeOf(waiting.updated_at));
    expect((await eventsOf(recordId)).map((event) => event.attempt)).toEqual([1, 2]);
    expect((await rowOf('id_applications', applicationId)).status).toBe('ready_for_release');
  });

  /**
   * A card that has left the shelf, by the route that takes it there where one exists - and by SQL
   * for the one closing this file has no route for.
   *
   * `walkTo` is the stage the office's own requests are asked for, and it is what leaves the
   * withdrawal a printed-and-released-and-then-deactivated card really carries: the print log the
   * refusal below counts still has the pass that made the release possible.
   */
  it.each([
    { status: 'released', walkTo: 'released' },
    { status: 'deactivated', walkTo: 'deactivated' },
    { status: 'replaced', walkTo: null },
  ] as const)('refuses a $status card and logs no attempt at it', async ({ status, walkTo }) => {
    const { adminToken, recordId } = await cardOnTheDesk();
    if (walkTo) {
      // 6B's and 6C's writers, asked the way the office asks them. The walk leaves one real
      // successful attempt behind, which is why the log count below is measured rather than assumed
      // to be zero.
      await advanceCard(app, adminToken, recordId, walkTo);
    } else {
      await placeCard(recordId, status);
    }
    const closed = await rowOf('id_records', recordId);
    const attemptsLogged = await countRows('id_print_events');

    const response = await printRecord(adminToken, recordId, { result: 'printed_ok' });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_PRINTABLE');
    expect(response.body.error.message).toContain(status);

    expect(await countRows('id_print_events')).toBe(attemptsLogged);
    const after = await rowOf('id_records', recordId);
    expect(after.status).toBe(closed.status);
    // The refusal read the row and decided; reading a row does not stamp it.
    expect(timeOf(after.updated_at)).toBe(timeOf(closed.updated_at));
  });

  it('refuses a closed card even when the application beside it is still at for_printing', async () => {
    // The card's own status is authoritative for the card - the ruling this test exists for. An
    // application that still describes work in progress is not a licence to reprint a card the
    // office has already handed over.
    const { adminToken, applicationId, recordId } = await cardOnTheDesk();
    // The release route moves the pair together, so the half that has to be supplied here is the
    // application's: it is put back where the card was cut, which no route does in either direction.
    await advanceCard(app, adminToken, recordId, 'released');
    await setStatusDirectly(applicationId, 'for_printing');
    expect((await rowOf('id_applications', applicationId)).status).toBe('for_printing');

    const attemptsLogged = await countRows('id_print_events');
    const response = await printRecord(adminToken, recordId, { result: 'printed_ok' });

    expect(response.status).toBe(409);
    // The walk's own attempt is still the only line in the log.
    expect(await countRows('id_print_events')).toBe(attemptsLogged);
    expect((await rowOf('id_applications', applicationId)).status).toBe('for_printing');
  });
});

describe('what the print log refuses on its own', () => {
  /**
   * Probes with SQL, because the service refuses these statements first - the unit and integration
   * surfaces above are what the routes answer. Each is also the proof that the row the service
   * writes is legal: the same table accepts the attempt it made and rejects these.
   */
  it('holds one attempt number per card, and the same number on another card', async () => {
    const first = await cardOnTheDesk();
    const second = await cardOnTheDesk();
    expect(
      (await printRecord(first.adminToken, first.recordId, { result: 'printed_ok' })).status,
    ).toBe(200);
    expect(
      (await printRecord(second.adminToken, second.recordId, { result: 'printed_ok' })).status,
    ).toBe(200);

    const constraint = await expectSqlState(
      () =>
        testKnex('id_print_events').insert({
          id_record_id: first.recordId,
          attempt: 1,
          result: 'printed_ok',
          performed_by: first.adminId,
          performed_by_role: 'admin',
        }),
      '23505',
    );
    expect(constraint).toBe('id_print_events_attempt_unique');

    // The other half of "per card": nothing in the schema makes an attempt number globally unique,
    // so a second card's first pass is the row the office would expect.
    await testKnex('id_print_events').insert({
      id_record_id: second.recordId,
      attempt: 2,
      result: 'printed_failed',
      performed_by: second.adminId,
      performed_by_role: 'admin',
      note: 'Reprint after the jam.',
    });
    expect(await countRows('id_print_events')).toBe(3);
  });

  it('requires a failed attempt to describe itself, spaces included', async () => {
    const { adminToken, adminId, recordId } = await cardOnTheDesk();
    expect((await printRecord(adminToken, recordId, { result: 'printed_ok' })).status).toBe(200);

    for (const note of [null, '', '   ']) {
      const constraint = await expectSqlState(
        () =>
          testKnex('id_print_events').insert({
            id_record_id: recordId,
            attempt: 2,
            result: 'printed_failed',
            performed_by: adminId,
            performed_by_role: 'admin',
            note,
          }),
        '23514',
      );
      expect(constraint).toBe('id_print_events_note_when_failed');
    }

    // A success needs no explanation, and a failure with one is accepted - the same statement with
    // the note filled in, which is what shows the CHECK is about the text and not about the row.
    await testKnex('id_print_events').insert({
      id_record_id: recordId,
      attempt: 2,
      result: 'printed_failed',
      performed_by: adminId,
      performed_by_role: 'admin',
      note: 'Ran out of card stock.',
    });
    expect(await countRows('id_print_events', { id_record_id: recordId })).toBe(2);
  });

  it('refuses an attempt below one and a result or role outside the vocabulary', async () => {
    const { adminId, recordId } = await cardOnTheDesk();

    const attempt = await expectSqlState(
      () =>
        testKnex('id_print_events').insert({
          id_record_id: recordId,
          attempt: 0,
          result: 'printed_ok',
          performed_by: adminId,
          performed_by_role: 'admin',
        }),
      '23514',
    );
    expect(attempt).toBe('id_print_events_attempt_positive');

    const result = await expectSqlState(
      () =>
        testKnex('id_print_events').insert({
          id_record_id: recordId,
          attempt: 1,
          result: 'printed_maybe',
          performed_by: adminId,
          performed_by_role: 'admin',
        }),
      '23514',
    );
    expect(result).toBe('id_print_events_result_valid');

    // The role CHECK is the human vocabulary: a job has no hands at a printer, and `system` needs a
    // widening migration rather than a silent value in the service.
    const role = await expectSqlState(
      () =>
        testKnex('id_print_events').insert({
          id_record_id: recordId,
          attempt: 1,
          result: 'printed_ok',
          performed_by: null,
          performed_by_role: 'system',
        }),
      '23514',
    );
    expect(role).toBe('id_print_events_role_valid');
    expect(await countRows('id_print_events')).toBe(0);
  });

  it('refuses an attempt at a card that does not exist', async () => {
    const { adminId } = await cardOnTheDesk();

    await expectSqlState(
      () =>
        testKnex('id_print_events').insert({
          id_record_id: '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b',
          attempt: 1,
          result: 'printed_ok',
          performed_by: adminId,
          performed_by_role: 'admin',
        }),
      '23503',
    );
    expect(await countRows('id_print_events')).toBe(0);
  });

  it('will not be edited or deleted afterwards', async () => {
    const { adminToken, recordId } = await cardOnTheDesk();
    const response = await printRecord(adminToken, recordId, { result: 'printed_ok' });
    const eventId = String(response.body.event.id);

    const update = await expectFailure(
      () => testKnex('id_print_events').where({ id: eventId }).update({ result: 'printed_failed' }),
      '23514',
    );
    expect(update.message).toContain('id_print_events is append-only');
    expect(update.message).toContain('UPDATE');

    const del = await expectFailure(
      () => testKnex('id_print_events').where({ id: eventId }).del(),
      '23514',
    );
    expect(del.message).toContain('id_print_events is append-only');
    expect(del.message).toContain('DELETE');

    // A refused statement is not a partial write, and the office cannot delete the evidence of a
    // print it would rather not have logged.
    expect(await rowOf('id_print_events', eventId)).toMatchObject({
      attempt: 1,
      result: 'printed_ok',
    });
    expect(await countRows('id_print_events')).toBe(1);
  });

  it('keeps the card it logged, and outlives the administrator who logged it', async () => {
    const { adminToken, recordId } = await cardOnTheDesk();
    await printRecord(adminToken, recordId, { result: 'printed_ok' });
    const eventId = String((await eventsOf(recordId))[0]?.id);

    // RESTRICT: a card with a print history is not deletable, which is the same reason closing one
    // is a status change rather than a DELETE.
    await expectSqlState(() => testKnex('id_records').where({ id: recordId }).del(), '23503');
    expect(await countRows('id_print_events', { id: eventId })).toBe(1);

    // SET NULL: the person can leave the institution without taking the record of their printing
    // with them, and `performed_by_role` still says what capacity the attempt was made in. This
    // second administrator does nothing but print, so the delete tests that FK and nothing else.
    const printer = await seedAdmin(app);
    const other = await cardOnTheDesk();
    const byPrinter = await printRecord(printer.token, other.recordId, { result: 'printed_ok' });
    expect(byPrinter.status).toBe(200);

    await testKnex('users').where({ id: printer.id }).del();

    const event = await rowOf('id_print_events', String(byPrinter.body.event.id));
    expect(event).toMatchObject({ performed_by: null, performed_by_role: 'admin' });
  });
});

describe('who may report an attempt, and what anybody else sees', () => {
  it('refuses a student, an anonymous caller, a malformed id and an unknown card', async () => {
    const { student, adminToken, recordId } = await cardOnTheDesk();

    expect((await printRecord(student.token, recordId, { result: 'printed_ok' })).status).toBe(403);
    expect((await printRecord('not-a-token', recordId, { result: 'printed_ok' })).status).toBe(401);

    const malformed = await printRecord(adminToken, 'not-a-uuid', { result: 'printed_ok' });
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });

    const missing = await printRecord(adminToken, '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b', {
      result: 'printed_ok',
    });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');

    const badResult = await printRecord(adminToken, recordId, { result: 'printed_maybe' });
    expect(badResult.status).toBe(422);
    expect(badResult.body.error.details[0]).toMatchObject({ path: 'result' });

    expect(await countRows('id_print_events')).toBe(0);
    expect((await rowOf('id_records', recordId)).status).toBe('pending_print');
  });

  it('shows the printed status to the office queue and to the student', async () => {
    const { student, adminToken, recordId } = await cardOnTheDesk();
    expect((await printRecord(adminToken, recordId, { result: 'printed_ok' })).status).toBe(200);

    const queue = await request(app)
      .get(`${API}/id-records?status=printed`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(queue.status).toBe(200);
    expect((queue.body.items as Row[]).map((item) => item.id)).toEqual([recordId]);

    const me = await request(app).get(`${API}/me`).set('Authorization', `Bearer ${student.token}`);
    expect(me.body.liveIdRecord).toMatchObject({ id: recordId, status: 'printed' });
    // The log is not a student-visible surface, and no field of it appears anywhere in the answer.
    expect(JSON.stringify(me.body)).not.toContain('printed_ok');
    expect(JSON.stringify(me.body)).not.toContain('attempt');
  });
});
