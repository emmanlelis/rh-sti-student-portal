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
import { openReplacementRequest, submitApplication } from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Phase 6B-B - the office handing a card over - against PostgreSQL.
 *
 * `backend/test/id-records-release.test.ts` proves the guard order and the refusal vocabulary on the
 * in-memory fakes. What only this database can answer is what a release actually promises:
 *
 * - whether the four values this write sets - the card's status, its time, its actor and its
 *   capacity - the application's status and the ledger line are one fact. Release writes three rows;
 *   a failure between them is the half-handed-over pair D-3 refuses to repair, so all three
 *   statements are killed in turn: the card first, so nothing later is reached, the application in
 *   the middle, so the card's new timestamps have to come back, and the ledger last, so both rows
 *   have to come back.
 * - whether a replay restates instead of re-dating. Ruling 7 says a second click may not move the
 *   first hand-over's timestamp, and that is a property of a column and a trigger, not of a response
 *   body, so it is measured from the row.
 * - whether the attribution survives the person. `released_by` is `ON DELETE SET NULL` and
 *   `released_by_role` is a snapshot, which is the whole reason the second column exists. The only
 *   way to see that is to delete the administrator.
 * - whether the hand-over is visible from the other sides of the same rows: the queue, `/me`, the
 *   application read, and `id_records_one_live_per_student`.
 * - whether the card that 5B's replacement ledger requires as `released` can be earned rather than
 *   supplied, which is the eleven-step journey at the end of this file.
 *
 * Everything is earned up to the point each test is about: registration, the two uploads, the
 * submit, the approval, the card from `POST /id-records`, the print from
 * `POST /id-records/:id/print`, the readiness from `POST /id-records/:id/ready-for-release`. The
 * statuses still supplied are `replaced`, which needs a whole replacement to reach, and `deactivated`
 * on a card that never left the shelf - a state 6C's route cannot produce, because a withdrawal starts
 * from `released` - and the disagreeing pairs, which no workflow commits. `placeCard` and
 * `placeApplication` name them at the call site. One of them says more than a status: to put a card at
 * `released` by SQL is to write the `released_at` and `released_by_role` the 6B-A CHECK demands, and
 * that is only ever done here to build a pair the API cannot produce, never to reach a card the test
 * then releases. The same is true of `deactivated_at` and `deactivated_by_role` under 6C's rule.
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
    throw new Error(`Refusing to hand a card over on "${name}".`);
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

function sqlConstraintOf(error: unknown): string | undefined {
  const value = (error as { constraint?: unknown } | undefined)?.constraint;
  return typeof value === 'string' ? value : undefined;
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

/** The transitions that record this card's application as the one that was handed over. */
async function releaseLines(applicationId: string): Promise<Row[]> {
  return (await historyOf(applicationId)).filter(
    (row) => row.to_status === 'released' && row.changed_by_role === 'admin',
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
 * "Nothing was written", in the only form that means it here: not the card and its three release
 * columns, not the application, not a ledger line, not a print attempt - the four rows this
 * transaction could have touched.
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

function markReady(token: string, recordId: string) {
  return request(app)
    .post(`${API}/id-records/${recordId}/ready-for-release`)
    .set('Authorization', `Bearer ${token}`);
}

/** The hand-over: a path and a role, and no body, because the office is only saying it happened. */
function releaseRecord(token: string, recordId: string, body?: Record<string, unknown>) {
  const call = request(app)
    .post(`${API}/id-records/${recordId}/release`)
    .set('Authorization', `Bearer ${token}`);

  return body ? call.send(body) : call;
}

/** Draft, two real uploads, the account's verification, the student's submit and an
 * administrator's approval - through routes.
 */
async function approvedApplicationOf(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));

  // The account verdict comes before the application verdict, because the submit route now demands
  // it: an unverified student is refused, so a card-bearing fixture has to answer the registry's
  // question about the student before it can put the application in front of the office.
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
 * The pair as it genuinely stands the moment before a hand-over: printed by the real route, declared
 * ready by the real route, so the release is refusing or accepting a state this API committed.
 */
async function cardOnTheShelf(): Promise<Desk> {
  const desk = await cardOnTheDesk();
  const printed = await printRecord(desk.adminToken, desk.recordId, { result: 'printed_ok' });
  if (printed.status !== 200) {
    throw new Error(`Printing failed: ${printed.status} ${JSON.stringify(printed.body)}`);
  }
  const ready = await markReady(desk.adminToken, desk.recordId);
  if (ready.status !== 200) {
    throw new Error(`Readiness failed: ${ready.status} ${JSON.stringify(ready.body)}`);
  }
  return desk;
}

/**
 * Hand an earned card something no sequence of requests gave it.
 *
 * Two kinds of thing pass through here, and both are named at the call site. The statuses are
 * `replaced`, which is an issuance and everything behind it, and `deactivated` on a card that never
 * reached the student's hand - 6C's route starts from `released`, so this is the one withdrawn card no
 * sequence of requests leaves behind. Then the disagreeing pairs, which this module's transactions
 * never commit. The `student_id` override is the corruption `id_records.student_id` allows by design:
 * the column carries no foreign key, so only a writer outside this system can make two rows disagree
 * about who a card belongs to.
 *
 * A patch that puts a card at `released` must also supply `released_at` and `released_by_role`, and a
 * patch that puts one at `deactivated` must supply `deactivated_at` and `deactivated_by_role`, because
 * each CHECK refuses the claim on its own. That is a card the office never handed over, or never
 * withdrew, in a pair the tests below say the truth about - never a fixture standing in for the
 * release or the withdrawal endpoint.
 */
async function placeCard(recordId: string, patch: Record<string, unknown>): Promise<Row> {
  await testKnex('id_records').where({ id: recordId }).update(patch);
  return rowOf('id_records', recordId);
}

/** The application's half of the same admission: a status no route of this pair arrives at. */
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

/** The columns 6B-A added, read together, because a hand-over is only a fact as all four of them. */
function handOver(card: Row) {
  return {
    status: card.status,
    released_at: card.released_at,
    released_by: card.released_by,
    released_by_role: card.released_by_role,
  };
}

/**
 * The two columns 6C's CHECK demands of any row that claims a withdrawal, for the patches that make
 * that claim in SQL because no route can reach the state: a card still on the shelf was never handed
 * over, and a withdrawal starts from one that was.
 */
function withdrawalRecord(): Record<string, unknown> {
  return { deactivated_at: new Date(), deactivated_by_role: 'admin' };
}

describe('the office hands a ready card over', () => {
  it('releases the pair, records who did it, and writes one line of the ledger', async () => {
    const desk = await cardOnTheShelf();
    const cardBefore = await rowOf('id_records', desk.recordId);
    const applicationBefore = await rowOf('id_applications', desk.applicationId);
    const historyBefore = await historyOf(desk.applicationId);

    expect(cardBefore).toMatchObject({
      status: 'ready_for_release',
      released_at: null,
      released_by: null,
      released_by_role: null,
    });

    const released = await releaseRecord(desk.adminToken, desk.recordId);
    expect(released.status).toBe(200);
    // D-4: the pair, and nothing else - no event, no note, no copy of the student.
    expect(Object.keys(released.body).sort()).toEqual(['application', 'record']);
    expect(released.body.record).toMatchObject({
      id: desk.recordId,
      studentId: desk.student.studentId,
      applicationId: desk.applicationId,
      status: 'released',
    });
    expect(released.body.application).toEqual({
      id: desk.applicationId,
      applicationNumber: applicationBefore.application_number,
      status: 'released',
    });

    const card = await rowOf('id_records', desk.recordId);
    expect(card.status).toBe('released');
    // The attribution the migration exists to hold: the administrator at the counter, in the
    // capacity the request was made in, at a time the database - not the caller, not Node - set.
    expect(card.released_by).toBe(desk.adminId);
    expect(card.released_by_role).toBe('admin');
    expect(card.released_at).toBeInstanceOf(Date);

    const application = await rowOf('id_applications', desk.applicationId);
    expect(application.status).toBe('released');
    expect(timeOf(application.updated_at)).toBeGreaterThan(timeOf(applicationBefore.updated_at));

    const moved = await releaseLines(desk.applicationId);
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({
      application_id: desk.applicationId,
      from_status: 'ready_for_release',
      to_status: 'released',
      changed_by: desk.adminId,
      changed_by_role: 'admin',
      reason: null,
    });
    expect(await historyOf(desk.applicationId)).toHaveLength(historyBefore.length + 1);

    // Release is not a print and not a validity decision: the log keeps the one attempt the scenario
    // earned, and the printed card's dates stay whoever eventually stamps them.
    expect(await eventsOf(desk.recordId)).toHaveLength(1);
    expect(card.valid_from).toEqual(cardBefore.valid_from);
    expect(card.valid_until).toEqual(cardBefore.valid_until);
    expect(card.created_at).toEqual(cardBefore.created_at);
    expect(timeOf(card.updated_at)).toBeGreaterThan(timeOf(cardBefore.updated_at));
    expect(await countRows('id_records')).toBe(1);
  });

  it('dates the hand-over from the database, in the instant the call ran', async () => {
    const desk = await cardOnTheShelf();
    const before = Date.now();
    expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(200);
    const after = Date.now();

    const card = await rowOf('id_records', desk.recordId);
    const releasedAt = timeOf(card.released_at);
    // The convention `submitted_at` and `revoked_at` keep: `now()` inside the transaction's own
    // statement. A caller cannot supply it, and a clock in another process is not compared exactly.
    expect(releasedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(releasedAt).toBeLessThanOrEqual(after + 1000);
  });

  it('answers the same hand-over to a second click, from either administrator, and writes nothing', async () => {
    const desk = await cardOnTheShelf();
    const first = await releaseRecord(desk.adminToken, desk.recordId);
    expect(first.status).toBe(200);

    const settled = await snapshot(desk);
    const again = await releaseRecord(desk.adminToken, desk.recordId);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);

    // Ruling 7, as a measurement: the replay's own `released_at` is the first call's, so a card that
    // left the office on Monday is not dated Tuesday by a second click. Nothing else moved either -
    // no status, no attribution, no timestamp, no ledger line.
    await expectNothingWritten(desk, settled);
    expect(settled.card.released_at).toBeInstanceOf(Date);

    // A different pair of hands gets the same answer and still does not become the one who gave the
    // card, and does not add a line naming itself: the hand-over happened once.
    const other = await seedAdmin(app);
    const third = await releaseRecord(other.token, desk.recordId);
    expect(third.status).toBe(200);
    expect(third.body).toEqual(first.body);

    const card = await rowOf('id_records', desk.recordId);
    expect(card.released_by).toBe(desk.adminId);
    expect(card.released_by_role).toBe('admin');
    expect(await releaseLines(desk.applicationId)).toHaveLength(1);
    expect((await releaseLines(desk.applicationId))[0]?.changed_by).toBe(desk.adminId);
    await expectNothingWritten(desk, settled);
  });

  it('keeps the released card live, so the student cannot be given a second one', async () => {
    const desk = await cardOnTheShelf();
    expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(200);

    // A second approved application is otherwise creatable from, which is what makes this the test
    // that `released` is one of the four statuses `id_records_one_live_per_student` counts.
    const nextApplication = await approvedApplicationOf(desk.student, desk.adminToken);
    const refused = await request(app)
      .post(`${API}/id-records`)
      .set('Authorization', `Bearer ${desk.adminToken}`)
      .send({ applicationId: nextApplication });

    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(await countRows('id_records')).toBe(1);
    expect(await countRows('id_records', { status: 'released' })).toBe(1);
    expect((await rowOf('id_applications', nextApplication)).status).toBe('approved');
  });

  it('shows the hand-over to the office queue and to the student', async () => {
    const desk = await cardOnTheShelf();
    expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(200);

    const queue = await request(app)
      .get(`${API}/id-records?status=released`)
      .set('Authorization', `Bearer ${desk.adminToken}`);
    expect(queue.status).toBe(200);
    expect((queue.body.items as Row[]).map((item) => item.id)).toEqual([desk.recordId]);
    // The queue carries the application beside the card, so the pair agrees in the same row the
    // office reads - a released card with an application still on the shelf would show up here.
    expect(queue.body.items[0]).toMatchObject({
      status: 'released',
      applicationStatus: 'released',
      studentNumber: desk.student.studentNumber,
    });

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${desk.student.token}`);
    expect(me.body.liveIdRecord).toMatchObject({ id: desk.recordId, status: 'released' });

    const seen = await request(app)
      .get(`${API}/applications/${desk.applicationId}`)
      .set('Authorization', `Bearer ${desk.student.token}`);
    expect(seen.status).toBe(200);
    expect(seen.body.application.status).toBe('released');

    // The attribution belongs to the office. `IdRecordView` is one shape on purpose, and it carries
    // no release columns, so nobody's card list says which administrator gave the card to whom. The
    // framing is on the list because it is how the desk framed the picture, not who handed it over,
    // and the card back joins it for the same reason (BACK-EDIT-3): what the office wrote on the face
    // the student will read is the card's own ink, not an account of the hand-over. The LRN joins for
    // a fourth reason: it is the learner's own number, printed on the face they hold (id-records-lrn
    // -integration.test.ts reads it from this same endpoint).
    const record = me.body.liveIdRecord as Row;
    expect(Object.keys(record).sort()).toEqual([
      'applicationId',
      'cardBack',
      'createdAt',
      'framing',
      'id',
      'idNumber',
      'issueType',
      'lrn',
      'replacedFromRecordId',
      'status',
      'studentId',
      'updatedAt',
    ]);
    expect(JSON.stringify(me.body)).not.toContain(desk.adminId);
    expect(JSON.stringify(seen.body)).not.toContain('released_at');
  });

  it('takes no word from the caller', async () => {
    const desk = await cardOnTheShelf();

    // The route has no body schema, so a caller that sends one is ignored rather than refused. Two
    // attempts matter: a `status` that would pick the destination, and a `reason` or an actor that
    // would name somebody other than the token holder as the one who handed the card over.
    const released = await releaseRecord(desk.adminToken, desk.recordId, {
      status: 'deactivated',
      reason: 'Handed over at the counter.',
      releasedBy: 'someone-else',
      releasedAt: '2020-01-01T00:00:00.000Z',
    });
    expect(released.status).toBe(200);
    expect(released.body.record.status).toBe('released');

    const card = await rowOf('id_records', desk.recordId);
    expect(card.status).toBe('released');
    expect(card.released_by).toBe(desk.adminId);
    expect(card.released_by_role).toBe('admin');
    expect((await releaseLines(desk.applicationId))[0]).toMatchObject({ reason: null });
  });

  it('is the office alone allowed to ask for', async () => {
    const desk = await cardOnTheShelf();
    const before = await snapshot(desk);

    expect((await releaseRecord(desk.student.token, desk.recordId)).status).toBe(403);
    expect((await releaseRecord('not-a-token', desk.recordId)).status).toBe(401);

    // Both refusals happen before the transaction opens, so the pair the student tried to move is
    // the pair it was, byte for byte - including the attribution the student cannot write.
    await expectNothingWritten(desk, before);
    expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');
  });
});

describe('what release refuses', () => {
  const NOT_RELEASABLE = 'ID_RECORD_NOT_RELEASABLE';

  it.each(['pending_print', 'printed'] as const)(
    'refuses a card that is "%s", still on the shelf',
    async (status) => {
      // Both states the API itself leaves a card in: created, and created then printed. The office
      // has not said either card is ready, and a release does not get to skip the saying.
      const desk = await cardOnTheDesk();
      if (status === 'printed') {
        expect(
          (await printRecord(desk.adminToken, desk.recordId, { result: 'printed_ok' })).status,
        ).toBe(200);
      }
      const before = await snapshot(desk);

      const refused = await releaseRecord(desk.adminToken, desk.recordId);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe(NOT_RELEASABLE);
      expect(refused.body.error.message).toContain(
        `a card that is "${status}" is not one the office has said is ready to hand over`,
      );
      await expectNothingWritten(desk, before);
    },
  );

  it.each(['replaced', 'deactivated'] as const)(
    'refuses a card that is "%s", which the office no longer has',
    async (status) => {
      // Supplied, and it has to be: a card still on the shelf cannot be withdrawn through the route,
      // because 6C starts from `released`. The withdrawal record is part of the patch because
      // `id_records_deactivation_metadata_coherent` refuses the status without it - the schema will
      // not hold a withdrawn card nobody says it stopped. A closed card is not a card to hand over,
      // and the release is the call most tempting to treat as if it were.
      const desk = await cardOnTheShelf();
      await placeCard(desk.recordId, {
        status,
        ...(status === 'deactivated' ? withdrawalRecord() : {}),
      });
      const before = await snapshot(desk);

      const refused = await releaseRecord(desk.adminToken, desk.recordId);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe(NOT_RELEASABLE);
      expect(refused.body.error.message).toContain(`"${status}"`);
      await expectNothingWritten(desk, before);
    },
  );

  it.each(['replaced', 'deactivated'] as const)(
    'refuses a card closed "%s" after the hand-over, whose application is still released',
    async (status) => {
      // The narrowness of the alarm below, measured on a hand-over that really happened. Closing a
      // card keeps its release metadata - 6B-A's third CHECK branch exists to say so - so this pair
      // is the ordinary history of a card that was given and then replaced or withdrawn, not a
      // database that disagrees with itself. The alarm the shelf statuses get would be a false one
      // here. The withdrawal is 6C's own route, asked after the hand-over the way the office asks it;
      // only `replaced` is supplied, because reaching it takes a replacement application, a review
      // and an issuance - and the ledger that would have to carry them is the one thing this pair
      // must not gain.
      const desk = await cardOnTheShelf();
      expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(200);
      const handedOver = handOver(await rowOf('id_records', desk.recordId));
      if (status === 'deactivated') {
        expect(
          (
            await request(app)
              .post(`${API}/id-records/${desk.recordId}/deactivate`)
              .set('Authorization', `Bearer ${desk.adminToken}`)
          ).status,
        ).toBe(200);
      } else {
        await placeCard(desk.recordId, { status });
      }
      const before = await snapshot(desk);

      const refused = await releaseRecord(desk.adminToken, desk.recordId);

      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe(NOT_RELEASABLE);
      expect(refused.body.error.message).toContain(`"${status}"`);
      await expectNothingWritten(desk, before);
      // The office is told there is no card to hand over, and the hand-over the closed row remembers
      // keeps its time and its name.
      expect(handOver(await rowOf('id_records', desk.recordId))).toEqual({
        ...handedOver,
        status,
      });
      expect((await rowOf('id_applications', desk.applicationId)).status).toBe('released');
    },
  );

  it.each([
    'submitted',
    'under_review',
    'approved',
    'rejected',
    'for_printing',
    'replacement_requested',
  ] as const)('refuses a ready card whose application is "%s"', async (status) => {
    // The card is exactly as releasable as the passing test above; only the application moved, which
    // is the point. Release moves a pair, and readiness is the only writer of the half it insists on.
    // `draft` and `cancelled` are absent from this list because `id_applications_submitted_needs_timestamp`
    // refuses them on a row that has already been submitted - they are not states this card's
    // application can be put into, not refusals release would have to give.
    const desk = await cardOnTheShelf();
    await placeApplication(desk.applicationId, status);
    const before = await snapshot(desk);

    const refused = await releaseRecord(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe(NOT_RELEASABLE);
    expect(refused.body.error.message).toContain(`its application is "${status}"`);
    await expectNothingWritten(desk, before);
  });

  it('refuses an application that reached readiness the legacy way but never the shelf', async () => {
    // F-1, read from the other end: `rfid_assigned` is a door readiness keeps for rows the old
    // assumption made, and release is not a second such door. A card that never went through
    // readiness cannot be handed over by a call that skips it, so this pair stays where it is.
    const desk = await cardOnTheShelf();
    await placeApplication(desk.applicationId, 'rfid_assigned');
    const before = await snapshot(desk);

    const refused = await releaseRecord(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe(NOT_RELEASABLE);
    expect(refused.body.error.message).toContain('rfid_assigned');
    await expectNothingWritten(desk, before);
  });

  it('refuses a card that does not exist, and one whose id is not an id', async () => {
    const desk = await cardOnTheShelf();
    const before = await snapshot(desk);

    const missing = await releaseRecord(desk.adminToken, '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');

    const malformed = await releaseRecord(desk.adminToken, 'not-a-uuid');
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });

    await expectNothingWritten(desk, before);
  });
});

describe('a pair that cannot both be true', () => {
  // D-3's answer is a 500, and the handler does not put a 5xx's own sentence in front of the
  // office - `AppError.exposeToClient` defaults to `status < 500` - so what reaches the caller is
  // `INTERNAL_ERROR` plus the generic message, and the words that name the action are logged.
  const ALARM = 'Request could not be completed.';

  it('refuses a released card whose application never moved, and repairs nothing', async () => {
    // The state release alarms on rather than completes: a card stamped handed over against an
    // application still on the shelf. It is supplied by SQL, with the time and the capacity the
    // 6B-A CHECK demands, because no sequence of requests commits it.
    const desk = await cardOnTheShelf();
    const when = new Date();
    await placeCard(desk.recordId, {
      status: 'released',
      released_at: when,
      released_by: desk.adminId,
      released_by_role: 'admin',
    });
    const before = await snapshot(desk);

    const refused = await releaseRecord(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(500);
    expect(refused.body.error.code).toBe('INTERNAL_ERROR');
    expect(refused.body.error.message).toBe(ALARM);
    // It did not "fix" the pair by moving the application, and it did not re-date the card.
    await expectNothingWritten(desk, before);
  });

  it('refuses a released card whose application has since been put back on the shelf', async () => {
    // The same contradiction arrived at by the honest route: a real hand-over, then somebody moved
    // the application row out from under it. `released_by` and the rest survive, which is the point -
    // the office is being told its own record disagrees with itself.
    const desk = await cardOnTheShelf();
    expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(200);
    const released = await rowOf('id_records', desk.recordId);
    await placeApplication(desk.applicationId, 'ready_for_release');
    const before = await snapshot(desk);

    const refused = await releaseRecord(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(500);
    expect(refused.body.error.code).toBe('INTERNAL_ERROR');
    await expectNothingWritten(desk, before);
    expect(await rowOf('id_records', desk.recordId)).toEqual(released);
  });

  it('refuses an application already released whose card is still on the shelf', async () => {
    // The other half: the row that carries the verdict moved without the row that carries the card.
    // Deciding which one is wrong is not this call's job.
    const desk = await cardOnTheShelf();
    await placeApplication(desk.applicationId, 'released');
    const before = await snapshot(desk);

    const refused = await releaseRecord(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(500);
    expect(refused.body.error.code).toBe('INTERNAL_ERROR');
    expect(refused.body.error.message).toBe(ALARM);
    await expectNothingWritten(desk, before);
  });

  it.each(['pending_print', 'printed'] as const)(
    'refuses an application already released whose card only reached "%s"',
    async (status) => {
      // The card is taken as far as the API will carry it and no further, so what this pair lacks is
      // not a step the office still has to make. `printed` is a real print event; readiness - the
      // call that would move the card next - is the one that insists this application already sits
      // where it says it does. `released` on the application is supplied because the transaction that
      // writes it writes the card in the same statement, which is the disagreement being tested.
      const desk = await cardOnTheDesk();
      if (status === 'printed') {
        expect(
          (await printRecord(desk.adminToken, desk.recordId, { result: 'printed_ok' })).status,
        ).toBe(200);
      }
      await placeApplication(desk.applicationId, 'released');
      const before = await snapshot(desk);

      const refused = await releaseRecord(desk.adminToken, desk.recordId);

      // Not the 409: that one sends the desk to the printer, and no trip to a printer moves an
      // application row. This is a pair this module's own write cannot have committed, and the
      // answer it gets is the one that says so.
      expect(refused.status).toBe(500);
      expect(refused.body.error.code).toBe('INTERNAL_ERROR');
      expect(refused.body.error.message).toBe(ALARM);
      await expectNothingWritten(desk, before);

      // Neither half was repaired toward the other, and no metadata was invented to make the pair
      // look like a hand-over that happened.
      expect(handOver(await rowOf('id_records', desk.recordId))).toEqual({
        status,
        released_at: null,
        released_by: null,
        released_by_role: null,
      });
      expect((await rowOf('id_applications', desk.applicationId)).status).toBe('released');
    },
  );

  it('refuses a card that names a different student from its own application', async () => {
    // Ownership, in the only form this schema allows it to be tested: `id_records.student_id` is a
    // plain uuid by decision, so two real students can be made to disagree with SQL and with nothing
    // else. A card released into the wrong hands is the failure this guard exists to refuse, and a
    // release that picked one of the two ids would be stamping an attribution onto whichever card the
    // office did not mean to hand over.
    const desk = await cardOnTheShelf();
    const maria = await registerStudent(app);
    await placeCard(desk.recordId, { student_id: maria.studentId });
    const before = await snapshot(desk);

    const refused = await releaseRecord(desk.adminToken, desk.recordId);
    expect(refused.status).toBe(500);
    expect(refused.body.error.code).toBe('INTERNAL_ERROR');
    expect(refused.body.error.message).toBe(ALARM);
    await expectNothingWritten(desk, before);
    expect((await rowOf('id_records', desk.recordId)).student_id).toBe(maria.studentId);
  });

  it('cannot be shown a missing application, which is why no test here can', async () => {
    // The fourth integrity outcome in the repository - `application_not_found` - is unreachable on
    // this database: `application_id` is NOT NULL with an `ON DELETE RESTRICT` reference, so a card
    // whose application row is gone cannot be inserted and cannot be truncated out from under. The
    // unit suite covers the branch; this probe records why the integration file has no test for it.
    const desk = await cardOnTheShelf();

    let raised: string | undefined;
    try {
      await testKnex('id_applications').where({ id: desk.applicationId }).del();
    } catch (error) {
      raised = sqlErrorCode(error);
    }

    expect(raised).toBe('23503');
    expect((await rowOf('id_applications', desk.applicationId)).id).toBe(desk.applicationId);

    expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(200);
  });
});

describe('one transaction, or neither row', () => {
  it('rolls both rows back when the ledger refuses the history row', async () => {
    // The last statement of the three, so this is the test that the two earlier writes come back:
    // the card moved, took its time and its actor, the application followed it, and then the timeline
    // said no.
    const desk = await cardOnTheShelf();
    const before = await snapshot(desk);
    await failInsertsOf('application_status_history', 'release_history');

    try {
      const response = await releaseRecord(desk.adminToken, desk.recordId);
      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');

      expect(await handOver(await rowOf('id_records', desk.recordId))).toEqual({
        status: 'ready_for_release',
        released_at: null,
        released_by: null,
        released_by_role: null,
      });
      expect((await rowOf('id_applications', desk.applicationId)).status).toBe('ready_for_release');
      await expectNothingWritten(desk, before);
      expect(await countRows('application_status_history', { to_status: 'released' })).toBe(0);
    } finally {
      await dropFailure('application_status_history', 'release_history', 'insert');
    }
  });

  it('rolls the card back when its application refuses the move', async () => {
    // The middle statement, and the one that would leave the split this file alarms on: a card
    // stamped `released`, with a time and an actor, beside an application still on the shelf. The
    // guarded update of the second row is what rolls the first one back, so the pair never exists.
    const desk = await cardOnTheShelf();
    const before = await snapshot(desk);
    await failUpdatesOf('id_applications', 'release_application');

    try {
      const response = await releaseRecord(desk.adminToken, desk.recordId);
      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');

      expect(await handOver(await rowOf('id_records', desk.recordId))).toEqual({
        status: 'ready_for_release',
        released_at: null,
        released_by: null,
        released_by_role: null,
      });
      await expectNothingWritten(desk, before);
      expect(await countRows('application_status_history', { to_status: 'released' })).toBe(0);
    } finally {
      await dropFailure('id_applications', 'release_application', 'update');
    }
  });

  it('rolls nothing forward when the card itself refuses the move', async () => {
    // The first write, so the application and the ledger are proven never to have been reached.
    // Together with the two above this is the whole claim: three writes, one unit, and a failure at
    // either end or in the middle leaves the pair exactly as it was found.
    const desk = await cardOnTheShelf();
    const before = await snapshot(desk);
    await failUpdatesOf('id_records', 'release_card');

    try {
      const response = await releaseRecord(desk.adminToken, desk.recordId);
      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');
      await expectNothingWritten(desk, before);
      expect(await countRows('application_status_history', { to_status: 'released' })).toBe(0);
    } finally {
      await dropFailure('id_records', 'release_card', 'update');
    }

    // With the trigger gone, the same call succeeds - the failure was the trigger, not the pair.
    expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(200);
  });

  it('leaves the print log alone whatever the outcome', async () => {
    // The append-only rule is Phase 5C's, and release has no business near it - so the three
    // transaction tests above had better not have touched it either. One earned attempt, before and
    // after each refusal.
    const desk = await cardOnTheShelf();
    const before = await snapshot(desk);

    await failUpdatesOf('id_records', 'release_card_again');
    try {
      expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(500);
    } finally {
      await dropFailure('id_records', 'release_card_again', 'update');
    }

    expect(await eventsOf(desk.recordId)).toEqual(before.events);
    expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');

    const released = await releaseRecord(desk.adminToken, desk.recordId);
    expect(released.status).toBe(200);
    expect(await eventsOf(desk.recordId)).toEqual(before.events);
  });
});

describe('the schema the release record depends on', () => {
  const CHECK = 'id_records_release_metadata_coherent';

  it('refuses a released card with no hand-over behind it', async () => {
    // 6B-A's rule, stated from the side the release writes: the status alone is a claim the database
    // will not carry. This is the constraint that made the fixture repair in this phase necessary,
    // and it is why no test in this file can reach a released card by naming a status.
    const desk = await cardOnTheShelf();

    let raised: string | undefined;
    let constraint: string | undefined;
    try {
      await testKnex('id_records').where({ id: desk.recordId }).update({ status: 'released' });
    } catch (error) {
      raised = sqlErrorCode(error);
      constraint = sqlConstraintOf(error);
    }

    expect(raised).toBe('23514');
    expect(constraint).toBe(CHECK);
    expect((await handOver(await rowOf('id_records', desk.recordId))).status).toBe(
      'ready_for_release',
    );
  });

  it('refuses a card still on the shelf that carries a hand-over', async () => {
    // The other direction: metadata without the status. A `ready_for_release` row with a time and an
    // actor is a card the office both has and has given away, and the CHECK is the last line against
    // a writer that gets that wrong.
    const desk = await cardOnTheShelf();

    let raised: string | undefined;
    let constraint: string | undefined;
    try {
      await testKnex('id_records')
        .where({ id: desk.recordId })
        .update({ released_at: new Date(), released_by: desk.adminId, released_by_role: 'admin' });
    } catch (error) {
      raised = sqlErrorCode(error);
      constraint = sqlConstraintOf(error);
    }

    expect(raised).toBe('23514');
    expect(constraint).toBe(CHECK);
    expect(await handOver(await rowOf('id_records', desk.recordId))).toEqual({
      status: 'ready_for_release',
      released_at: null,
      released_by: null,
      released_by_role: null,
    });
  });

  it("refuses a capacity that is not the office's", async () => {
    // `released_by_role` admits `admin` and nothing else, because the endpoint is
    // `requireRole('admin')` and the snapshot is written from the authenticated actor. A row that
    // claims a student handed over their own card is the row this branch exists for.
    const desk = await cardOnTheShelf();

    let raised: string | undefined;
    let constraint: string | undefined;
    try {
      await testKnex('id_records').where({ id: desk.recordId }).update({
        status: 'released',
        released_at: new Date(),
        released_by_role: 'student',
      });
    } catch (error) {
      raised = sqlErrorCode(error);
      constraint = sqlConstraintOf(error);
    }

    expect(raised).toBe('23514');
    expect(constraint).toBe(CHECK);
  });

  it('keeps the hand-over when the administrator who made it leaves', async () => {
    // SET NULL plus a snapshot, which is the entire reason the snapshot column exists. The card was
    // handed over, and it stays handed over; who did it is the half that is allowed to go.
    //
    // The hand-over needs its own administrator, and the reason is a database rule this suite only
    // met once issuance began requiring a verified account: `student_accounts.verified_by` is
    // `REFERENCES users (id) ON DELETE SET NULL` and `student_accounts_verification_coherent`
    // refuses the null, so PostgreSQL will not delete the administrator who verified the student.
    // The desk's administrator approves and verifies and stays; this one releases, and this one
    // leaves.
    const desk = await cardOnTheShelf();
    const releaser = await seedAdmin(app);
    expect((await releaseRecord(releaser.token, desk.recordId)).status).toBe(200);

    await testKnex('users').where({ id: releaser.id }).del();

    const card = await rowOf('id_records', desk.recordId);
    expect(card).toMatchObject({
      status: 'released',
      released_by: null,
      released_by_role: 'admin',
    });
    expect(card.released_at).toBeInstanceOf(Date);

    // The ledger says the same thing the card does, for the same reason: `changed_by` is a person and
    // `changed_by_role` is a capacity.
    const lines = await releaseLines(desk.applicationId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ changed_by: null, changed_by_role: 'admin' });
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe('released');
  });

  it('is the only card-status history this system keeps, because there is no second one', async () => {
    // Ruling 8, asserted as an absence: one writer owns `id_records.status`, the transition lives in
    // `application_status_history`, and a card-level event table would be a second copy of a fact the
    // first two settle. Nothing about the release changed that, so the schema after 6B-B is the
    // schema before it plus three columns and one constraint.
    const desk = await cardOnTheShelf();
    expect((await releaseRecord(desk.adminToken, desk.recordId)).status).toBe(200);

    expect(await countRows('id_print_events')).toBe(1);
    expect(await countRows('id_records')).toBe(1);
    expect(
      await countRows('application_status_history', { application_id: desk.applicationId }),
    ).toBe(6);

    const tables = await testKnex.raw<{ rows: { name: string }[] }>(
      `select c.relname as name from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relname like '%history%'`,
    );
    expect(tables.rows.map((row) => row.name)).toEqual(['application_status_history']);
  });
});

describe('the whole life of a card, with no manual status anywhere', () => {
  it('walks application to replacement through eleven steps and six endpoints', async () => {
    // The claim 6B-B was authorized for: a released card earned by the release endpoint is the card
    // 5B's replacement ledger requires, with nothing supplied. Every status below is written by a
    // route, and the only SQL in this test is the read that checks what the routes did.
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);

    // 1. A student applies, the office verifies the account, the student uploads, submits, and the
    // office approves. The account verdict comes first because the submit route requires it.
    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));

    // The judgement the office owes about the student before it can owe one about the application:
    // an unverified account is refused the submit. It is a route, like every other write below.
    await verifyStudent(app, admin.token, student.studentId);

    await submitApplication(app, student.token, draft.id);

    const decided = await request(app)
      .post(`${API}/applications/${draft.id}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'approve' });
    expect(decided.status).toBe(200);
    expect((await rowOf('id_applications', draft.id)).status).toBe('approved');

    // 2. The office cuts the card, and the pair moves to `for_printing` together.
    const created = await request(app)
      .post(`${API}/id-records`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ applicationId: draft.id });
    expect(created.status).toBe(200);
    const recordId = String(created.body.record.id);
    expect(created.body.record).toMatchObject({ status: 'pending_print', issueType: 'new' });
    expect((await rowOf('id_applications', draft.id)).status).toBe('for_printing');

    // 3. The printer reports one success, which is the evidence readiness goes looking for.
    const printed = await printRecord(admin.token, recordId, { result: 'printed_ok' });
    expect(printed.status).toBe(200);
    expect(printed.body.record.status).toBe('printed');
    expect(printed.body.event.attempt).toBe(1);

    // 4. The office declares the card ready, and the pair moves together again.
    const ready = await markReady(admin.token, recordId);
    expect(ready.status).toBe(200);
    expect(ready.body.record.status).toBe('ready_for_release');
    expect(ready.body.application.status).toBe('ready_for_release');

    // 5. The hand-over, and nothing else about the card was needed to get here.
    const released = await releaseRecord(admin.token, recordId);
    expect(released.status).toBe(200);

    // 6. Card and application both `released`, from the rows rather than the response.
    expect(await handOver(await rowOf('id_records', recordId))).toMatchObject({
      status: 'released',
      released_by_role: 'admin',
    });
    expect((await rowOf('id_applications', draft.id)).status).toBe('released');

    // 7. The attribution and the time, and the timeline that names the same administrator.
    const card = await rowOf('id_records', recordId);
    expect(card.released_by).toBe(admin.id);
    expect(card.released_at).toBeInstanceOf(Date);
    const lines = await historyOf(draft.id);
    expect(lines.map((row) => `${String(row.from_status)} -> ${String(row.to_status)}`)).toEqual([
      'draft -> submitted',
      'submitted -> under_review',
      'under_review -> approved',
      'approved -> for_printing',
      'for_printing -> ready_for_release',
      'ready_for_release -> released',
    ]);
    expect(lines[5]).toMatchObject({ changed_by: admin.id, changed_by_role: 'admin' });

    // 8. The student loses the card and asks for another, through Stage A. The eligibility rule this
    // phase must not weaken is `REPLACEMENT_ELIGIBLE_CARD_STATUSES = ['released']`, and the card
    // qualifies because a release endpoint put it there.
    const asked = await openReplacementRequest(app, student.token, {
      idRecordId: recordId,
      reasonType: 'lost',
    });
    expect(asked.status).toBe(200);
    const requestId = String(asked.body.request?.id);
    const newApplicationId = String(asked.body.request?.resultingApplicationId);
    expect(asked.body.request).toMatchObject({
      idRecordId: recordId,
      studentId: student.studentId,
      status: 'open',
      // The status the ledger would restore the original to, recorded from the row the release
      // endpoint wrote rather than from any assumption about it.
      previousApplicationStatus: 'released',
    });
    expect((await rowOf('id_applications', draft.id)).status).toBe('replacement_requested');
    expect((await rowOf('id_records', recordId)).status).toBe('released');

    // 9. The student completes the replacement application and the office approves it. Stage A
    // copied the two files onto it, so there is nothing to upload - the application is submittable
    // the moment the ledger exists.
    await submitApplication(app, student.token, newApplicationId);
    const approvedAgain = await request(app)
      .post(`${API}/applications/${newApplicationId}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'approve' });
    expect(approvedAgain.status).toBe(200);

    // 10. The issuance, and the original following the rules it already had: it closes, it keeps its
    // release record whole, and the chain points back at it.
    const issued = await request(app)
      .post(`${API}/replacement-requests/${requestId}/issue`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send();
    expect(issued.status).toBe(200);
    expect(issued.body.request?.status).toBe('issued');
    expect(issued.body.replacedApplication?.status).toBe('replaced');

    const original = await rowOf('id_records', recordId);
    expect(original).toMatchObject({ status: 'replaced', application_id: draft.id });
    // 6B-A's third branch: a closed card may keep the record of the hand-over that happened, and the
    // release survives being superseded rather than being erased by it.
    expect(handOver(original)).toMatchObject({
      status: 'replaced',
      released_at: card.released_at,
      released_by: admin.id,
      released_by_role: 'admin',
    });
    expect((await rowOf('id_applications', draft.id)).status).toBe('replaced');

    // 11. The new card and application, exactly where the workflow puts a first card.
    const replacementId = String(issued.body.record?.id);
    expect(issued.body.record).toMatchObject({
      issueType: 'replacement',
      replacedFromRecordId: recordId,
      applicationId: newApplicationId,
      studentId: student.studentId,
      status: 'pending_print',
    });
    expect((await rowOf('id_applications', newApplicationId)).status).toBe('for_printing');

    // One live card, and it is the new one - which is the same index that refused the second card at
    // step "6 + 1" of the refusal tests, now satisfied by the closure the issuance did in one
    // transaction with the insert.
    const live = await testKnex('id_records')
      .where({ student_id: student.studentId })
      .whereIn('status', ['pending_print', 'printed', 'ready_for_release', 'released'])
      .select('id');
    expect(live.map((row) => String(row.id))).toEqual([replacementId]);

    // The student sees the card they were given, and the office sees both.
    const me = await request(app).get(`${API}/me`).set('Authorization', `Bearer ${student.token}`);
    expect(me.body.liveIdRecord).toMatchObject({ id: replacementId, status: 'pending_print' });
    expect((me.body.idRecords as Row[]).map((row) => row.status).sort()).toEqual([
      'pending_print',
      'replaced',
    ]);

    // Nothing about the journey rewrote a timestamp: six earned transitions on the original, seven
    // once the issuance closed it, and no line anywhere naming a status the routes did not move.
    const finalLines = await historyOf(draft.id);
    expect(finalLines.map((row) => String(row.to_status))).toEqual([
      'submitted',
      'under_review',
      'approved',
      'for_printing',
      'ready_for_release',
      'released',
      'replacement_requested',
      'replaced',
    ]);
  });
});
