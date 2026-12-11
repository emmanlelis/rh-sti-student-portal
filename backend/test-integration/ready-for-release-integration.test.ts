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
import { advanceCard, submitApplication } from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Phase 5D - the office declaring a printed card ready for release - against PostgreSQL.
 *
 * `backend/test/id-records-ready.test.ts` proves the guard order and the refusal vocabulary on the
 * in-memory fakes. What only this database can answer is what 5D actually promises:
 *
 * - whether the card move, the application sync and the ledger line are one fact. Readiness writes
 *   three rows; a failure between them is the half-ready pair D-3 refuses to repair, so both
 *   directions are tested with a trigger that kills one statement - the last one, so the two earlier
 *   writes have to come back, and the first one, so the two later writes never happen.
 * - whether the timestamps say what the code claims. `id_records` and `id_applications` both carry
 *   `set_updated_at`, so "the second click wrote nothing" is a measurement rather than a reading, and
 *   "this is the write that moved the card" is not something a response body can show.
 * - whether readiness is a fact about the *application* as well as the card. The queue, `/me`, and
 *   `id_records_one_live_per_student` all read the same row from the other side, so the move has to
 *   agree with itself everywhere at once.
 * - whether the evidence D-1 asks for is really read from the log. A card that is `printed` with
 *   nothing behind it is not a state the API can produce - `recordPrint` moves the card and writes
 *   the successful attempt in the same transaction - so it is supplied here, by SQL, against this
 *   `_test` database and nowhere else, and named where it happens. Nothing in the application is
 *   bypassed to reach it, and the print workflow that refuses to believe such a card exists is
 *   unchanged.
 *
 * Everything else is earned: registration, the two uploads, the submit, the approval, the card from
 * `POST /id-records` and the first successful print from `POST /id-records/:id/print`. The statuses
 * still supplied are `rfid_assigned` and `replaced`, which no route of this module's reaches, and
 * they arrive through {@link placeCard} and {@link placeApplication}, which say so. `released` has a
 * writer since 6B and `deactivated` has one since 6C, so a card that left the shelf here did it
 * through `POST /:recordId/release` and, when the test asks for a withdrawn one,
 * `POST /:recordId/deactivate`.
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
    throw new Error(`Refusing to declare a card ready on "${name}".`);
  }
});

type Row = Record<string, unknown>;

/** The desk, and the one card on it. */
type Desk = {
  readonly student: RegisteredStudent;
  readonly adminId: string;
  readonly adminToken: string;
  readonly applicationId: string;
  readonly recordId: string;
};

/** Everything a refusal is not allowed to have touched. */
type Snapshot = {
  readonly card: Row;
  readonly application: Row;
  readonly history: Row[];
  readonly events: Row[];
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

function timeOf(value: unknown): number {
  if (!(value instanceof Date)) throw new Error(`Expected a timestamp, got ${String(value)}.`);
  return value.getTime();
}

/** Every attempt logged against one card, oldest pass first. */
async function eventsOf(recordId: string): Promise<Row[]> {
  return (await testKnex('id_print_events')
    .where({ id_record_id: recordId })
    .orderBy('attempt', 'asc')) as Row[];
}

/** The ledger of one application, in the order the timeline index returns it. */
async function historyOf(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')) as Row[];
}

/** The transitions that name this card's application as the one that became ready. */
async function readyLines(applicationId: string): Promise<Row[]> {
  return (await historyOf(applicationId)).filter(
    (row) => row.to_status === 'ready_for_release' && row.changed_by_role === 'admin',
  );
}

async function snapshot(desk: Desk): Promise<Snapshot> {
  return {
    card: await rowOf('id_records', desk.recordId),
    application: await rowOf('id_applications', desk.applicationId),
    history: await historyOf(desk.applicationId),
    events: await eventsOf(desk.recordId),
  };
}

/**
 * "Nothing was written", in the only form that means it here: not a status, not a timestamp, not a
 * ledger line, not a print attempt - the four rows this transaction could have touched.
 */
async function expectNothingWritten(desk: Desk, before: Snapshot): Promise<void> {
  const after = await snapshot(desk);
  expect(after.card).toEqual(before.card);
  expect(after.application).toEqual(before.application);
  expect(after.history).toEqual(before.history);
  expect(after.events).toEqual(before.events);
}

function printRecord(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

/** The readiness call: a path and a role, and no body, because the office is only saying yes. */
function markReady(token: string, recordId: string, body?: Record<string, unknown>) {
  const call = request(app)
    .post(`${API}/id-records/${recordId}/ready-for-release`)
    .set('Authorization', `Bearer ${token}`);

  return body ? call.send(body) : call;
}

/**
 * Draft, two real uploads, the account's verification, the student's submit and an administrator's
 * approval - through routes.
 *
 * The verification comes first because the submit route requires it: an account the office has not
 * judged is refused, so a card-bearing fixture answers the registry's question about the student
 * before it puts the application in front of the review queue.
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

/** A student, an administrator, and the card the office cut from their approved application. */
async function cardOnTheDesk(): Promise<Desk> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);
  const applicationId = await approvedApplicationOf(student, admin.token);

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
 * The card as it genuinely sits before an office declares it ready: earned to `pending_print`, then
 * printed by the real route, so the attempt readiness goes looking for is a fact this API wrote.
 */
async function printedCard(): Promise<Desk> {
  const desk = await cardOnTheDesk();
  const printed = await printRecord(desk.adminToken, desk.recordId, { result: 'printed_ok' });
  if (printed.status !== 200) {
    throw new Error(`Printing failed: ${printed.status} ${JSON.stringify(printed.body)}`);
  }
  return desk;
}

/**
 * Hand an earned card something no sequence of requests gave it.
 *
 * Two kinds of thing pass through here, and both are named at the call site. The status is
 * `replaced` - 5B's closing, which no route of this file reaches - and the
 * `printed` + no-successful-attempt pair, which is the state D-1 asks readiness to refuse and which
 * `recordPrint` cannot leave behind. The `student_id` override is the same admission from the other
 * table: the column has no foreign key by decision, so only a writer outside this system can make
 * two rows disagree about who a card belongs to.
 */
async function placeCard(recordId: string, patch: Record<string, unknown>): Promise<Row> {
  await testKnex('id_records').where({ id: recordId }).update(patch);
  return rowOf('id_records', recordId);
}

/** The application's half of the same admission: a status 5D arrives at only from the API. */
async function placeApplication(applicationId: string, status: string): Promise<Row> {
  await testKnex('id_applications').where({ id: applicationId }).update({ status });
  return rowOf('id_applications', applicationId);
}

/** A statement that has to fail halfway through this transaction, installed and removed by SQL. */
async function failInsertsOf(table: string, label: string): Promise<void> {
  await testKnex.raw(`
    CREATE OR REPLACE FUNCTION test_fail_${label}_insert() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      RAISE EXCEPTION 'forced ${label} failure' USING ERRCODE = 'check_violation';
    END;
    $fn$
  `);
  await testKnex.raw(`
    CREATE TRIGGER test_${label}_fails
      BEFORE INSERT ON ${table}
      FOR EACH ROW EXECUTE FUNCTION test_fail_${label}_insert()
  `);
}

async function failUpdatesOf(table: string, label: string): Promise<void> {
  await testKnex.raw(`
    CREATE OR REPLACE FUNCTION test_fail_${label}_update() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      RAISE EXCEPTION 'forced ${label} failure' USING ERRCODE = 'check_violation';
    END;
    $fn$
  `);
  await testKnex.raw(`
    CREATE TRIGGER test_${label}_update_fails
      BEFORE UPDATE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION test_fail_${label}_update()
  `);
}

async function dropFailure(table: string, label: string, kind: 'insert' | 'update') {
  const suffix = kind === 'insert' ? 'fails' : 'update_fails';
  await testKnex.raw(`DROP TRIGGER IF EXISTS test_${label}_${suffix} ON ${table}`);
  await testKnex.raw(`DROP FUNCTION IF EXISTS test_fail_${label}_${kind}()`);
}

describe('the office declares a printed card ready', () => {
  it('moves the card and its application in one step and writes one line of the ledger', async () => {
    const desk = await printedCard();
    const cardBefore = await rowOf('id_records', desk.recordId);
    const applicationBefore = await rowOf('id_applications', desk.applicationId);
    const historyBefore = await historyOf(desk.applicationId);

    const ready = await markReady(desk.adminToken, desk.recordId);
    expect(ready.status).toBe(200);
    // D-4: the pair, and nothing else - no event, no note, no copy of the student.
    expect(Object.keys(ready.body).sort()).toEqual(['application', 'record']);
    expect(ready.body.record).toMatchObject({
      id: desk.recordId,
      studentId: desk.student.studentId,
      applicationId: desk.applicationId,
      status: 'ready_for_release',
    });
    expect(ready.body.application).toEqual({
      id: desk.applicationId,
      applicationNumber: applicationBefore.application_number,
      status: 'ready_for_release',
    });

    const card = await rowOf('id_records', desk.recordId);
    expect(card.status).toBe('ready_for_release');
    // The trigger is the proof that this transaction is the writer of the row, and the reason the
    // second click below cannot quietly be a second move.
    expect(timeOf(card.updated_at)).toBeGreaterThan(timeOf(cardBefore.updated_at));
    expect(card.created_at).toEqual(cardBefore.created_at);
    // The card's dates belong to whoever eventually stamps them. Readiness writes one column of one
    // row, and the row it reaches the office with has no dates on it yet.
    expect(card.valid_from).toEqual(cardBefore.valid_from);
    expect(card.valid_until).toEqual(cardBefore.valid_until);
    expect(card.id_number).toBe(desk.student.studentNumber);
    expect(card.replaced_from_record_id).toBeNull();

    const application = await rowOf('id_applications', desk.applicationId);
    expect(application.status).toBe('ready_for_release');
    expect(timeOf(application.updated_at)).toBeGreaterThan(timeOf(applicationBefore.updated_at));

    const moved = await readyLines(desk.applicationId);
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({
      application_id: desk.applicationId,
      from_status: 'for_printing',
      to_status: 'ready_for_release',
      changed_by: desk.adminId,
      changed_by_role: 'admin',
      reason: null,
    });
    expect(moved[0]?.occurred_at).toBeInstanceOf(Date);
    expect(await historyOf(desk.applicationId)).toHaveLength(historyBefore.length + 1);

    // Readiness is not a print, and does not become one: the log keeps the single attempt the
    // scenario earned and gains nothing from the call that answered 200.
    expect(await eventsOf(desk.recordId)).toHaveLength(1);
    expect(await countRows('id_print_events')).toBe(1);
    expect(await countRows('id_records')).toBe(1);
  });

  it('answers the same pair to a second click, from either administrator, and writes nothing', async () => {
    const desk = await printedCard();
    const first = await markReady(desk.adminToken, desk.recordId);
    expect(first.status).toBe(200);

    const settled = await snapshot(desk);
    const again = await markReady(desk.adminToken, desk.recordId);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);

    // The no-op is not a rewrite: the row, the timestamp, the ledger and the log are the bytes they
    // already were, so a second click cannot tell an auditor anything a first one did not.
    await expectNothingWritten(desk, settled);

    // A different pair of hands gets the same answer, and still does not add a line naming itself -
    // readiness is a fact about the card, not a signature per administrator.
    const other = await seedAdmin(app);
    const third = await markReady(other.token, desk.recordId);
    expect(third.status).toBe(200);
    expect(third.body).toEqual(first.body);
    expect(await readyLines(desk.applicationId)).toHaveLength(1);
    expect((await readyLines(desk.applicationId))[0]?.changed_by).toBe(desk.adminId);
    await expectNothingWritten(desk, settled);
  });

  it('keeps the card live, so the student cannot be given a second one', async () => {
    const desk = await printedCard();
    expect((await markReady(desk.adminToken, desk.recordId)).status).toBe(200);

    // A second approved application is otherwise creatable from, which is what makes this the test
    // that `ready_for_release` is one of the four statuses the partial unique index counts.
    const nextApplication = await approvedApplicationOf(desk.student, desk.adminToken);
    const refused = await request(app)
      .post(`${API}/id-records`)
      .set('Authorization', `Bearer ${desk.adminToken}`)
      .send({ applicationId: nextApplication });

    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(await countRows('id_records')).toBe(1);
    expect(await countRows('id_records', { status: 'ready_for_release' })).toBe(1);
    expect((await rowOf('id_applications', nextApplication)).status).toBe('approved');
  });

  it('shows the readiness to the office queue and to the student', async () => {
    const desk = await printedCard();
    expect((await markReady(desk.adminToken, desk.recordId)).status).toBe(200);

    const queue = await request(app)
      .get(`${API}/id-records?status=ready_for_release`)
      .set('Authorization', `Bearer ${desk.adminToken}`);
    expect(queue.status).toBe(200);
    expect((queue.body.items as Row[]).map((item) => item.id)).toEqual([desk.recordId]);
    // The queue carries the application beside the card, so the pair agrees in the same row the
    // office reads - a card ready with an application still at `for_printing` would show up here.
    expect(queue.body.items[0]).toMatchObject({
      status: 'ready_for_release',
      applicationStatus: 'ready_for_release',
      studentNumber: desk.student.studentNumber,
    });

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${desk.student.token}`);
    expect(me.body.liveIdRecord).toMatchObject({ id: desk.recordId, status: 'ready_for_release' });

    const seen = await request(app)
      .get(`${API}/applications/${desk.applicationId}`)
      .set('Authorization', `Bearer ${desk.student.token}`);
    expect(seen.status).toBe(200);
    expect(seen.body.application.status).toBe('ready_for_release');
    // The log stays the office's: no readiness answer, and nothing a student can read, repeats the
    // vocabulary of the print attempt the readiness call went looking for.
    expect(JSON.stringify(me.body)).not.toContain('printed_ok');
    expect(JSON.stringify(seen.body)).not.toContain('attempt');
  });

  it('records a later pass at the printer without undoing the readiness', async () => {
    const desk = await printedCard();
    expect((await markReady(desk.adminToken, desk.recordId)).status).toBe(200);
    const settled = await snapshot(desk);

    const reprint = await printRecord(desk.adminToken, desk.recordId, { result: 'printed_ok' });
    expect(reprint.status).toBe(200);
    expect(reprint.body.record.status).toBe('ready_for_release');
    expect(reprint.body.event.attempt).toBe(2);

    // The two writers agree about who owns which column: printing added a line to its own log and
    // left the pair exactly where readiness put it, timestamp included.
    const card = await rowOf('id_records', desk.recordId);
    expect(card.status).toBe('ready_for_release');
    expect(timeOf(card.updated_at)).toBe(timeOf(settled.card.updated_at));
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe('ready_for_release');
    expect(await readyLines(desk.applicationId)).toHaveLength(1);
    expect(await historyOf(desk.applicationId)).toHaveLength(settled.history.length);
    expect((await eventsOf(desk.recordId)).map((event) => event.attempt)).toEqual([1, 2]);
  });

  it('takes no word from the caller', async () => {
    const desk = await printedCard();

    // The route has no body schema, so a caller that sends one is ignored rather than refused - and
    // what it tried to say does not reach the row. A `status` in the body is the interesting case:
    // 5D's rule is that the office cannot pick the destination.
    const ready = await markReady(desk.adminToken, desk.recordId, {
      status: 'released',
      reason: 'Handed over this morning.',
    });
    expect(ready.status).toBe(200);
    expect(ready.body.record.status).toBe('ready_for_release');
    expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');
    expect((await readyLines(desk.applicationId))[0]).toMatchObject({ reason: null });
  });
});

describe('what readiness refuses', () => {
  const NOT_RELEASABLE = 'ID_RECORD_NOT_RELEASABLE';

  it('refuses a card that has not gone through the machine', async () => {
    const desk = await cardOnTheDesk();
    expect((await rowOf('id_records', desk.recordId)).status).toBe('pending_print');
    const before = await snapshot(desk);

    const refused = await markReady(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe(NOT_RELEASABLE);
    expect(refused.body.error.message).toContain('pending_print');
    await expectNothingWritten(desk, before);
  });

  /**
   * A card that has left the shelf, by whichever of the office's own routes gets it there: the
   * hand-over 6B writes, and the withdrawal 6C writes. The one closing that needs SQL is `replaced`,
   * which takes a second application, a review and an issuance to reach.
   */
  it.each([
    { status: 'released', walkTo: 'released' },
    { status: 'deactivated', walkTo: 'deactivated' },
    { status: 'replaced', walkTo: null },
  ] as const)(
    'refuses a $status card, which is a card that has left the shelf',
    async ({ status, walkTo }) => {
      const desk = await printedCard();
      if (walkTo) {
        // 6B's writer, and since 6C its withdrawal too, each called the way the office calls it. The
        // card is released with the time and the capacity the release transaction put on it, and its
        // application moved beside it; the deactivated one keeps all of that and adds the record of
        // the office stopping it. Readiness is refusing a card that really left.
        await advanceCard(app, desk.adminToken, desk.recordId, walkTo);
      } else {
        // 5B's writer, supplied: no route in this file's reach puts a card here, and readiness is the
        // phase that has to be able to say no when one does.
        await placeCard(desk.recordId, { status });
      }
      const before = await snapshot(desk);

      const refused = await markReady(desk.adminToken, desk.recordId);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe(NOT_RELEASABLE);
      expect(refused.body.error.message).toContain(`"${status}"`);
      await expectNothingWritten(desk, before);
    },
  );

  it('refuses a card printed with nothing behind it', async () => {
    // D-1's defensive half, and the state the note in the header describes: `recordPrint` writes the
    // successful attempt and the `printed` status in one transaction, so no sequence of requests
    // leaves a card that claims to be printed with an empty log. It is supplied here, by SQL, on
    // this `_test` database, with no production bypass and no change to the print workflow - and
    // readiness is what would otherwise believe it.
    const desk = await cardOnTheDesk();
    await placeCard(desk.recordId, { status: 'printed' });
    expect(await countRows('id_print_events', { id_record_id: desk.recordId })).toBe(0);
    const before = await snapshot(desk);

    const refused = await markReady(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe(NOT_RELEASABLE);
    expect(refused.body.error.message).toContain('no print of this card has succeeded');
    // The contradiction stays where it was found: not repaired to `pending_print`, not recorded, not
    // moved forward. The office gets a refusal and the row gets an auditor.
    await expectNothingWritten(desk, before);
  });

  it('refuses a card whose every pass failed', async () => {
    // The other half of the evidence rule, and the half the API can produce: the card is `printed`
    // because an earlier success moved it, and the log below that has since gained nothing but jam
    // reports. Here the status is supplied (a failed attempt never moves a card) and every attempt
    // is real.
    const desk = await cardOnTheDesk();
    await placeCard(desk.recordId, { status: 'printed' });
    const failed = await printRecord(desk.adminToken, desk.recordId, {
      result: 'printed_failed',
      note: 'Every sheet in the feeder came out blank.',
    });
    expect(failed.status).toBe(200);
    expect(failed.body.record.status).toBe('printed');
    const before = await snapshot(desk);

    const refused = await markReady(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe(NOT_RELEASABLE);
    expect(refused.body.error.message).toContain('no print of this card has succeeded');

    const events = await eventsOf(desk.recordId);
    expect(events.map((event) => event.result)).toEqual(['printed_failed']);
    await expectNothingWritten(desk, before);
  });

  it.each(['submitted', 'under_review', 'approved', 'rejected', 'replacement_requested'] as const)(
    'refuses a printed card whose application is "%s"',
    async (status) => {
      // The card is exactly as printable as the passing test above; only the application moved, which
      // is the point - readiness is a statement about a pair, and it refuses when the pair is a
      // mismatch even when the card half of it is in order.
      const desk = await printedCard();
      await placeApplication(desk.applicationId, status);
      const before = await snapshot(desk);

      const refused = await markReady(desk.adminToken, desk.recordId);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe(NOT_RELEASABLE);
      expect(refused.body.error.message).toContain(`its application is "${status}"`);
      await expectNothingWritten(desk, before);
    },
  );

  it('refuses a card that does not exist, and one whose id is not an id', async () => {
    const desk = await cardOnTheDesk();
    const before = await snapshot(desk);

    const missing = await markReady(desk.adminToken, '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');

    const malformed = await markReady(desk.adminToken, 'not-a-uuid');
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });

    await expectNothingWritten(desk, before);
  });

  it('is the office alone allowed to ask for', async () => {
    const desk = await printedCard();
    const before = await snapshot(desk);

    expect((await markReady(desk.student.token, desk.recordId)).status).toBe(403);
    expect((await markReady('not-a-token', desk.recordId)).status).toBe(401);

    // Both refusals happen before the transaction opens, so the pair the student tried to move is
    // the pair it was, byte for byte.
    await expectNothingWritten(desk, before);
    expect((await rowOf('id_records', desk.recordId)).status).toBe('printed');
  });
});

describe('the legacy rfid_assigned route', () => {
  it('declares a card ready from an application that was assigned an RFID', async () => {
    // D-2, and the reason the route has to stay open: the applications that were released under the
    // old assumption went through an RFID step this build never implemented, so their rows are at
    // `rfid_assigned` and readiness has to move them like anyone else's.
    const desk = await printedCard();
    // Supplied, because nothing in this build writes that status: there is no RFID route, no RFID
    // table, and no application surface that moves a row into it. The row arrives the way the
    // applications this branch exists for did - from an assumption the schema kept and the code
    // never implemented.
    const assigned = await placeApplication(desk.applicationId, 'rfid_assigned');
    const before = await historyOf(desk.applicationId);

    const ready = await markReady(desk.adminToken, desk.recordId);
    expect(ready.status).toBe(200);
    expect(ready.body.application).toEqual({
      id: desk.applicationId,
      applicationNumber: assigned.application_number,
      status: 'ready_for_release',
    });

    expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe('ready_for_release');

    // One line, and it names the status the row was actually in. Readiness does not rewrite the
    // history of an application that took the old path; it records the step it took itself.
    const moved = await readyLines(desk.applicationId);
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({
      from_status: 'rfid_assigned',
      to_status: 'ready_for_release',
    });
    expect(await historyOf(desk.applicationId)).toHaveLength(before.length + 1);
  });

  it('refuses the same card it just accepted when the application never took that step', async () => {
    // The control for the test above: the only difference between the two answers is the application
    // row, so "legacy accepted" cannot be a general laxness about where an application has been.
    const desk = await printedCard();
    await placeApplication(desk.applicationId, 'approved');
    const before = await snapshot(desk);

    expect((await markReady(desk.adminToken, desk.recordId)).status).toBe(409);
    await expectNothingWritten(desk, before);
  });
});

describe('a pair that cannot both be true', () => {
  // D-3's answer is a 500, and the handler does not put a 5xx's own sentence in front of the
  // office - `AppError.exposeToClient` defaults to `status < 500`, so what reaches the caller is the
  // code plus the generic message, and the words that name the action are logged. This is the
  // behaviour the module's earlier integrity alarms have, asserted rather than assumed.
  const ALARM = 'Request could not be completed.';

  it('refuses a card already ready whose application is not, and repairs nothing', async () => {
    // D-3. This is not a state the office can be told into: readiness writes both halves or neither,
    // so a card at `ready_for_release` beside an application at `for_printing` means something else
    // moved one of them. An integrity alarm is the honest answer, and 409 would be a lie - the card
    // is ready, and the request was not wrong.
    const desk = await printedCard();
    await placeCard(desk.recordId, { status: 'ready_for_release' });
    const before = await snapshot(desk);

    const refused = await markReady(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(500);
    expect(refused.body.error.code).toBe('INTERNAL_ERROR');
    expect(refused.body.error.message).toBe(ALARM);
    await expectNothingWritten(desk, before);
  });

  it('refuses a printed card whose application is already ready', async () => {
    // The other direction, and the one a second click cannot cause: the card half never moved.
    const desk = await printedCard();
    await placeApplication(desk.applicationId, 'ready_for_release');
    const before = await snapshot(desk);

    const refused = await markReady(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(500);
    expect(refused.body.error.code).toBe('INTERNAL_ERROR');
    expect(refused.body.error.message).toBe(ALARM);
    await expectNothingWritten(desk, before);
  });

  it('refuses a card that names a different student from its own application', async () => {
    // `id_records.student_id` is a plain uuid by decision - no foreign key, so nothing in the schema
    // can put a wrong one there and nothing in the schema can be blamed for it. Two real students,
    // supplied onto one row: the failure this guard exists to catch is a card cut for Juan that the
    // office is about to declare ready on Maria's application.
    const desk = await printedCard();
    const maria = await registerStudent(app);
    await placeCard(desk.recordId, { student_id: maria.studentId });
    const before = await snapshot(desk);

    const refused = await markReady(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(500);
    expect(refused.body.error.code).toBe('INTERNAL_ERROR');
    expect(refused.body.error.message).toBe(ALARM);
    // Nothing was chosen: the card still names the wrong student, because picking one of the two
    // would be this transaction guessing at a corruption it cannot explain.
    await expectNothingWritten(desk, before);
    expect((await rowOf('id_records', desk.recordId)).student_id).toBe(maria.studentId);
  });

  it('cannot be shown a missing application, which is why no test here can', async () => {
    // The fourth integrity outcome in the repository - `application_not_found` - is unreachable on
    // this database, and that is a fact about the schema rather than a gap in the suite:
    // `application_id` is NOT NULL with an `ON DELETE RESTRICT` reference, so a card whose
    // application row is gone cannot be inserted, cannot be truncated out from under, and cannot
    // have its application deleted. The probe below is how far this file can get: it asks for the
    // corruption directly and takes the foreign key's answer as the reason the branch is untested
    // here. The unit suite covers the branch itself.
    const desk = await printedCard();

    let raised: string | undefined;
    try {
      await testKnex('id_applications').where({ id: desk.applicationId }).del();
    } catch (error) {
      raised = sqlErrorCode(error);
    }

    expect(raised).toBe('23503');
    expect((await rowOf('id_applications', desk.applicationId)).id).toBe(desk.applicationId);

    // The card is still sitting on a row that refused to go, so readiness answers for the pair as
    // it always does - the missing-application branch was never reached, and nothing about the
    // refusal vocabulary changed.
    expect((await markReady(desk.adminToken, desk.recordId)).status).toBe(200);
  });
});

describe('one transaction, or neither row', () => {
  it('rolls both rows back when the ledger refuses the history row', async () => {
    // The last statement of the three, so this is the test that the two earlier writes come back:
    // the card moved and the application followed it, and then the timeline said no.
    const desk = await printedCard();
    const before = await snapshot(desk);
    await failInsertsOf('application_status_history', 'ready_history');

    try {
      const response = await markReady(desk.adminToken, desk.recordId);
      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');

      expect((await rowOf('id_records', desk.recordId)).status).toBe('printed');
      expect((await rowOf('id_applications', desk.applicationId)).status).toBe('for_printing');
      await expectNothingWritten(desk, before);
      expect(
        await countRows('application_status_history', { to_status: 'ready_for_release' }),
      ).toBe(0);
    } finally {
      await dropFailure('application_status_history', 'ready_history', 'insert');
    }
  });

  it('rolls nothing forward when the card itself refuses the move', async () => {
    // The first statement after the reads, so the application and the ledger are proven never to have
    // been reached. Together with the test above this is the whole claim: the three writes are one
    // unit, and a failure at either end of it leaves the pair exactly as it was found.
    const desk = await printedCard();
    const before = await snapshot(desk);
    await failUpdatesOf('id_records', 'ready_card');

    try {
      const response = await markReady(desk.adminToken, desk.recordId);
      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');
      await expectNothingWritten(desk, before);
      expect(
        await countRows('application_status_history', { to_status: 'ready_for_release' }),
      ).toBe(0);
    } finally {
      await dropFailure('id_records', 'ready_card', 'update');
    }
  });

  it('leaves the print log alone whatever the outcome', async () => {
    // The append-only rule is Phase 5C's, and readiness has no business near it - so the two
    // trigger tests above had better not have touched it either, at either end of their own
    // transaction. One earned attempt, before and after both refusals.
    const desk = await printedCard();
    const before = await snapshot(desk);

    await failUpdatesOf('id_records', 'ready_card_again');
    try {
      expect((await markReady(desk.adminToken, desk.recordId)).status).toBe(500);
    } finally {
      await dropFailure('id_records', 'ready_card_again', 'update');
    }

    expect(await eventsOf(desk.recordId)).toEqual(before.events);
    expect((await rowOf('id_records', desk.recordId)).status).toBe('printed');

    const ready = await markReady(desk.adminToken, desk.recordId);
    expect(ready.status).toBe(200);
    expect(await eventsOf(desk.recordId)).toEqual(before.events);
  });
});
