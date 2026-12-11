import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from './support/db.js';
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
  createEligibleReplacementFixture,
  createReleasedCardFixture,
  issueReplacementRequest,
  rejectReplacementRequest,
  submitApplication,
  withdrawReplacementRequest,
  type CardStage,
  type EligibleReplacementFixture,
  type ReleasedCardFixture,
} from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Phase 6C - the office stopping a card the student is holding - against PostgreSQL.
 *
 * `backend/test/id-records-deactivation.test.ts` proves the guard order and the refusal vocabulary on
 * the in-memory fakes, and `schema-integration.test.ts` proves what the table will not hold. What only
 * this database can answer is what the withdrawal actually promises:
 *
 * - whether the four values this write sets really land together on the row the hand-over left, and
 *   whether the release trio survives beside them. That is the difference between a withdrawal and a
 *   rewrite, and a response body cannot show it;
 * - whether the rest of the card's world is untouched. The application keeps its status, the ledger
 *   keeps its lines, the print log keeps its attempts, a replacement request keeps its verdict. The
 *   promise is zero writes outside one row, so every refusal below is measured against a snapshot of
 *   the five tables this transaction could have spoken to, not against a response;
 * - whether a replay restates rather than re-dates. A second administrator asking must move neither
 *   `deactivated_at` nor `deactivated_by` nor `updated_at`, which is a property of a guarded `UPDATE`
 *   matching no row - and a fake process has no rows to match;
 * - whether the slot the card held is genuinely freed. `id_records_one_live_per_student` is a partial
 *   unique index, so the proof is not that a query stops returning the card; it is that the student's
 *   next legitimate card can be cut at all;
 * - whether a replacement request costs the withdrawal nothing. The owner's ruling of 2026-11-24 took
 *   the ledger guard out of this call, because a student reports a card lost by filing the request, so
 *   an open one is how the office learns of the loss rather than a reason it cannot be marked so. What
 *   is left to prove is the other half of that ruling: the request is not borrowed from either. Stage A
 *   leaves it `open`, the office's refusal and the student's own withdrawal leave it settled, and the
 *   row comes out of the withdrawal byte-identical in each case.
 *
 * Everything is earned up to the point each test is about: registration, the two uploads, the submit,
 * the approval, the card from `POST /id-records`, the print, the readiness, the hand-over from
 * `POST /id-records/:id/release` and the withdrawal from the route under test. Two states stay
 * supplied, and each is named where it happens: a replacement request filed against a card that has
 * already been withdrawn, which no route can open because Stage A refuses a card that is not live; and
 * the half-written withdrawal rows, which are the point of the integrity probe rather than a starting
 * state. `replaced` is no longer one of them - Phase 5B's issuance writes it, and this file runs the
 * issuance route to get it.
 *
 * RFID is not in this file because it is nowhere in this schema: one test reads the table list to say
 * so, which is the honest form of "the withdrawal left the RFID data alone" until Phase 6D gives the
 * system any.
 *
 * As in the rest of the suite, `resetTestData` truncates `users` before every test, so each test seeds
 * the administrator whose uuid it asserts on.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to deactivate a card on "${name}".`);
  }
});

type Row = Record<string, unknown>;

/** Everything a refusal is not allowed to have touched. */
type Snapshot = {
  readonly card: Row;
  readonly application: Row;
  readonly history: Row[];
  readonly events: Row[];
  readonly requests: Row[];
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

async function historyOf(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')) as Row[];
}

async function eventsOf(recordId: string): Promise<Row[]> {
  return (await testKnex('id_print_events')
    .where({ id_record_id: recordId })
    .orderBy('attempt', 'asc')) as Row[];
}

/** The ledger rows that name this card, in the order they were filed. */
async function requestsOf(recordId: string): Promise<Row[]> {
  return (await testKnex('replacement_requests')
    .where({ id_record_id: recordId })
    .orderBy('created_at', 'asc')) as Row[];
}

/** The two rows a snapshot is taken of, named the way every fixture here names them. */
type Where = { readonly recordId: string; readonly applicationId: string };

function desk(fixture: ReleasedCardFixture): Where {
  return { recordId: fixture.recordId, applicationId: fixture.oldApplicationId };
}

async function snapshot(where: Where): Promise<Snapshot> {
  return {
    card: await rowOf('id_records', where.recordId),
    application: await rowOf('id_applications', where.applicationId),
    history: await historyOf(where.applicationId),
    events: await eventsOf(where.recordId),
    requests: await requestsOf(where.recordId),
  };
}

/**
 * "Nothing was written", in the only form that means it here: not the card and its withdrawal record,
 * not the application, not a ledger line, not a print attempt, not a replacement request. Five tables,
 * because the card is the only row this transaction writes and the four beside it are the ones a
 * withdrawal that reached further than its ruling would show up in.
 */
async function expectNothingWritten(where: Where, before: Snapshot): Promise<void> {
  const after = await snapshot(where);
  expect(after.card).toEqual(before.card);
  expect(after.application).toEqual(before.application);
  expect(after.history).toEqual(before.history);
  expect(after.events).toEqual(before.events);
  expect(after.requests).toEqual(before.requests);
}

/** The route under test: no body, because who stopped a card is a fact the token already states. */
function deactivateRecord(token: string, recordId: string, body?: Record<string, unknown>) {
  const call = request(app)
    .post(`${API}/id-records/${recordId}/deactivate`)
    .set('Authorization', `Bearer ${token}`);

  return body ? call.send(body) : call;
}

function createRecord(token: string, body: Record<string, unknown>) {
  return request(app).post(`${API}/id-records`).set('Authorization', `Bearer ${token}`).send(body);
}

/**
 * Draft, two real uploads, a verified account, the student's submit and an administrator's approval.
 *
 * The verification comes before the submit because the submit route asks it first: an approval is the
 * review queue's verdict on the application, and the registry's question about the student is settled
 * in front of it. The student arrives as the whole registration rather than a token so that question
 * can be answered.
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
 * A card worked through the real workflow to the stage asked for - by default the one in the student's
 * hands, which is the only stage 6C can be called against successfully.
 */
async function cardAt(cardStage: CardStage = 'released'): Promise<ReleasedCardFixture> {
  return createReleasedCardFixture(app, { cardStage });
}

/**
 * A card the office handed over and then had superseded, by the workflow that closes one.
 *
 * Stage A opens, the student submits the replacement application, a real administrator approves it and
 * the issuance route moves the old card to `replaced` - so the refusal below runs against a row the
 * system really closed, with a settled ledger row, a second card and a second application behind it.
 */
async function supersededCard(): Promise<EligibleReplacementFixture> {
  const fixture = await createEligibleReplacementFixture(app);
  if (fixture.response.status !== 200) {
    throw new Error(`Stage A did not open: ${JSON.stringify(fixture.response)}`);
  }

  await submitApplication(app, fixture.student.token, fixture.newApplicationId);
  const decided = await request(app)
    .post(`${API}/applications/${fixture.newApplicationId}/decision`)
    .set('Authorization', `Bearer ${fixture.admin.token}`)
    .send({ decision: 'approve' });
  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  const issued = await issueReplacementRequest(app, fixture.admin.token, fixture.requestId);
  if (issued.status !== 200) {
    throw new Error(`Issuance failed: ${issued.status} ${JSON.stringify(issued.body)}`);
  }

  return fixture;
}

describe('the office stops a card the student is holding', () => {
  it('writes the withdrawal on the row the hand-over left', async () => {
    const fixture = await cardAt();
    const where = desk(fixture);
    const before = await snapshot(where);

    const response = await deactivateRecord(fixture.admin.token, fixture.recordId);

    expect(response.status).toBe(200);
    // The card and nothing else: a withdrawal moves no application, so there is no second object to
    // report beside it.
    expect(Object.keys(response.body)).toEqual(['record']);
    expect(response.body.record).toMatchObject({ id: fixture.recordId, status: 'deactivated' });

    const card = await rowOf('id_records', fixture.recordId);
    expect(card).toMatchObject({
      status: 'deactivated',
      deactivated_by: fixture.admin.id,
      deactivated_by_role: 'admin',
    });
    expect(card.deactivated_at).toBeInstanceOf(Date);

    // The release trio exactly as the hand-over wrote it. This is the split the two CHECKs agree on:
    // the office can say both that it gave this card away and that it took it back, and the second
    // sentence does not erase the first.
    expect(card).toMatchObject({
      released_at: before.card.released_at,
      released_by: before.card.released_by,
      released_by_role: before.card.released_by_role,
    });

    // A withdrawal is not earlier than the release it withdraws, and both are the transaction's clock.
    expect(timeOf(card.deactivated_at)).toBeGreaterThanOrEqual(timeOf(before.card.released_at));

    // One row moved. The application keeps the status the hand-over gave it, the ledger its lines, the
    // print log its attempts.
    expect((await rowOf('id_applications', fixture.oldApplicationId)).status).toBe('released');
    expect(await historyOf(fixture.oldApplicationId)).toEqual(before.history);
    expect(await eventsOf(fixture.recordId)).toEqual(before.events);
    expect(timeOf(card.updated_at)).toBeGreaterThan(timeOf(before.card.updated_at));
  });

  it('takes no word from the caller', async () => {
    const fixture = await cardAt();

    // There is no body schema, so a caller that sends one is ignored rather than refused - and what it
    // tried to say reaches no row. `deactivatedBy` is the interesting field: the attribution this route
    // exists to write is the one the token supports, and there is no reason field to send because the
    // approved rules ask for none.
    const response = await deactivateRecord(fixture.admin.token, fixture.recordId, {
      status: 'replaced',
      reason: 'lost',
      deactivatedBy: '22222222-2222-4222-8222-222222222222',
      deactivatedAt: '2020-01-01T00:00:00.000Z',
    });

    expect(response.status).toBe(200);
    const card = await rowOf('id_records', fixture.recordId);
    expect(card).toMatchObject({
      status: 'deactivated',
      deactivated_by: fixture.admin.id,
      deactivated_by_role: 'admin',
    });
    expect(timeOf(card.deactivated_at)).toBeGreaterThan(timeOf(card.released_at));
  });

  it('gives the student their live-card slot back', async () => {
    // The reason `deactivated` is not merely a label. `id_records_one_live_per_student` counts a
    // released row, so while the student holds their card the office cannot cut them a second one even
    // with a second approved application - and once it stops that card, the next legitimate first issue
    // is answered by the index rather than refused by it.
    const fixture = await cardAt();
    const secondApplication = await approvedApplicationOf(fixture.student, fixture.admin.token);

    const blocked = await createRecord(fixture.admin.token, { applicationId: secondApplication });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(await countRows('id_records', { application_id: secondApplication })).toBe(0);

    expect((await deactivateRecord(fixture.admin.token, fixture.recordId)).status).toBe(200);

    const issued = await createRecord(fixture.admin.token, { applicationId: secondApplication });
    expect(issued.status).toBe(200);
    expect(issued.body.record).toMatchObject({ status: 'pending_print' });

    // Two rows, one live: the card the office stopped stays on the table as part of the student's
    // history, and the slot the index guards belongs to the new one.
    expect(
      await countRows('id_records', { student_id: fixture.studentId, status: 'deactivated' }),
    ).toBe(1);

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${fixture.student.token}`);
    expect(me.status).toBe(200);
    expect(me.body.idRecords).toHaveLength(2);
    expect(me.body.liveIdRecord).toMatchObject({ id: issued.body.record.id });
  });

  it('shows the student a card that is no longer theirs, and no live card at all', async () => {
    const fixture = await cardAt();

    expect((await deactivateRecord(fixture.admin.token, fixture.recordId)).status).toBe(200);

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${fixture.student.token}`);
    expect(me.status).toBe(200);
    expect(me.body.idRecords).toHaveLength(1);
    expect(me.body.idRecords[0]).toMatchObject({ id: fixture.recordId, status: 'deactivated' });
    expect(me.body.liveIdRecord).toBeNull();

    // The same row from the office's side, in the inventory it triages from.
    const queue = await request(app)
      .get(`${API}/id-records?status=deactivated`)
      .set('Authorization', `Bearer ${fixture.admin.token}`);
    expect(queue.status).toBe(200);
    expect(queue.body.total).toBe(1);
    expect(queue.body.items[0]).toMatchObject({ id: fixture.recordId, status: 'deactivated' });
  });

  it.each([
    { ending: 'open', status: 'open' },
    { ending: 'reject', status: 'rejected' },
    { ending: 'withdraw', status: 'withdrawn' },
  ] as const)(
    'withdraws a card whose replacement request is $status and leaves that request alone',
    async ({ ending, status }) => {
      // One card, one request filed by the student's own Stage A call, and three points on that
      // request's life: still open, refused by the office, ended by the student. The owner's ruling of
      // 2026-11-24 made this call answer all three the same way - a student reports a card lost by
      // filing the request, so an open one is the report of the loss rather than a second claim on the
      // card. What stays different is that the withdrawal settles none of it.
      const fixture = await createEligibleReplacementFixture(app);
      if (fixture.response.status !== 200) {
        throw new Error(`Stage A did not open: ${JSON.stringify(fixture.response)}`);
      }
      const where = { recordId: fixture.recordId, applicationId: fixture.oldApplicationId };

      if (ending === 'reject') {
        const refused = await rejectReplacementRequest(
          app,
          fixture.admin.token,
          fixture.requestId,
          'Card kept',
        );
        expect(refused.status).toBe(200);
      }
      if (ending === 'withdraw') {
        const ended = await withdrawReplacementRequest(
          app,
          fixture.student.token,
          fixture.requestId,
        );
        expect(ended.status).toBe(200);
      }
      expect((await rowOf('replacement_requests', fixture.requestId)).status).toBe(status);

      const before = await snapshot(where);
      const response = await deactivateRecord(fixture.admin.token, fixture.recordId);

      expect(response.status).toBe(200);
      expect(response.body.record).toMatchObject({ id: fixture.recordId, status: 'deactivated' });
      expect(await rowOf('id_records', fixture.recordId)).toMatchObject({
        status: 'deactivated',
        deactivated_by: fixture.admin.id,
        deactivated_by_role: 'admin',
      });

      // Nothing beside the card moved: the ledger row is byte-identical, an open one still open for
      // whoever decides it, and the application suspended by Stage A stays suspended rather than being
      // restored by the card closing underneath it.
      const after = await snapshot(where);
      expect(after.requests).toEqual(before.requests);
      expect(after.application).toEqual(before.application);
      expect(after.history).toEqual(before.history);
      expect(after.events).toEqual(before.events);
    },
  );
});

describe('the same withdrawal asked about twice', () => {
  it('restates the first call, down to the timestamp, the name and the trigger', async () => {
    const fixture = await cardAt();
    const where = desk(fixture);

    const first = await deactivateRecord(fixture.admin.token, fixture.recordId);
    const before = await snapshot(where);

    const second = await deactivateRecord(fixture.admin.token, fixture.recordId);

    // The card's own status is the idempotency key, so a double-clicked button adds no fact: the same
    // answer, and the same row measured to the millisecond - including `updated_at`, which moves only
    // when a row is written, and here none was.
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    await expectNothingWritten(where, before);
  });

  it('keeps the administrator who stopped the card when a second one asks', async () => {
    const fixture = await cardAt();
    const other = await seedAdmin(app);
    const where = desk(fixture);

    const first = await deactivateRecord(fixture.admin.token, fixture.recordId);
    const before = await snapshot(where);

    const replay = await deactivateRecord(other.token, fixture.recordId);

    // A replay is not a signature, and on a real database this is the promise the attribution exists to
    // keep: the assistant who answers the second click did not stop the card, and the row that says who
    // did is not rewritten for them.
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);

    expect(await rowOf('id_records', fixture.recordId)).toMatchObject({
      deactivated_by: fixture.admin.id,
      deactivated_by_role: 'admin',
    });
    await expectNothingWritten(where, before);
  });

  it('restates rather than refusing, when a request was opened against the card in between', async () => {
    // The card answers a replay before anything else is consulted, so a request filed after the
    // withdrawal neither re-dates the card nor gets settled by it. The pair is filed by SQL for a
    // reason: Stage A refuses a card that is not live, so no route can open a request against a
    // withdrawn one, and what is under test is the state a late-comer finds rather than one the office
    // can reach.
    const fixture = await cardAt();
    expect((await deactivateRecord(fixture.admin.token, fixture.recordId)).status).toBe(200);

    const card = await rowOf('id_records', fixture.recordId);
    const [opened] = await testKnex('replacement_requests')
      .insert({
        student_id: fixture.studentId,
        id_record_id: fixture.recordId,
        resulting_application_id: fixture.oldApplicationId,
        requested_by: fixture.userId,
        requested_by_role: 'student',
        reason_type: 'lost',
        previous_application_status: 'released',
        status: 'open',
      })
      .returning('id');
    const requestId = String(opened?.id);

    const replay = await deactivateRecord(fixture.admin.token, fixture.recordId);

    expect(replay.status).toBe(200);
    expect(replay.body.record.status).toBe('deactivated');
    // The invented request keeps the status it was filed with, and the card keeps its withdrawal record.
    expect((await rowOf('replacement_requests', requestId)).status).toBe('open');
    expect(await rowOf('id_records', fixture.recordId)).toEqual(card);
  });
});

describe('what deactivation refuses', () => {
  it.each(['pending_print', 'printed', 'ready_for_release'] as const)(
    'refuses a card that is "%s" rather than in the student\'s hands',
    async (stage) => {
      // Earned by walking the workflow to that step and no further, so the card carries the print
      // attempt, the application status and the ledger a real desk leaves behind it.
      const fixture = await cardAt(stage);
      const where = desk(fixture);
      const before = await snapshot(where);

      const response = await deactivateRecord(fixture.admin.token, fixture.recordId);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('ID_RECORD_NOT_DEACTIVABLE');
      expect(response.body.error.message).toContain(stage);
      expect(response.body.error.message).toContain('Only a released card is withdrawn');

      // Nothing about the card changed: not the status, not a timestamp, not the hand-over beside it.
      const card = await rowOf('id_records', fixture.recordId);
      expect(card.status).toBe(stage);
      expect(card.deactivated_at).toBeNull();
      expect(card.deactivated_by).toBeNull();
      expect(card.deactivated_by_role).toBeNull();
      await expectNothingWritten(where, before);
    },
  );

  it('refuses a card a replacement already superseded, in its own sentence', async () => {
    const fixture = await supersededCard();
    expect((await rowOf('id_records', fixture.recordId)).status).toBe('replaced');

    const where = { recordId: fixture.recordId, applicationId: fixture.oldApplicationId };
    const before = await snapshot(where);
    expect(before.requests[0]).toMatchObject({ status: 'issued' });

    const response = await deactivateRecord(fixture.admin.token, fixture.recordId);

    // Not the shelf sentence: "this card is still the office's" would send the desk to the printer for a
    // card that left the building. And not the ledger code, though a request against this card really
    // does exist - it is `issued`, which settled before the status question was even reached.
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_DEACTIVABLE');
    expect(response.body.error.message).toContain('a replacement superseded');

    // The card that was cut from the replacement keeps its own row, and the closed card gains no
    // withdrawal: two closings of one card is what this refusal is for.
    await expectNothingWritten(where, before);
    expect((await rowOf('id_records', fixture.recordId)).deactivated_at).toBeNull();
  });

  it('refuses at the door, before a single row is read', async () => {
    const fixture = await cardAt();
    const where = desk(fixture);
    const before = await snapshot(where);

    const anonymous = await deactivateRecord('not-a-token', fixture.recordId);
    const student = await deactivateRecord(fixture.student.token, fixture.recordId);
    const malformed = await deactivateRecord(fixture.admin.token, 'not-a-uuid');
    const absent = await deactivateRecord(
      fixture.admin.token,
      '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b',
    );

    expect(anonymous.status).toBe(401);
    // The student whose card this is cannot withdraw it: taking a card out of circulation is the
    // institution's act, and the row that records it is only worth having if it names an office.
    expect(student.status).toBe(403);
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });
    expect(absent.status).toBe(404);
    expect(absent.body.error.message).toContain('ID record');

    await expectNothingWritten(where, before);
  });
});

describe('what the withdrawal is not accused of', () => {
  it('refuses a withdrawal the table would not allow, from either end', async () => {
    // The API's refusal and the CHECK's are the same claim seen from two sides, so the pair is checked
    // on the row the workflow itself wrote.
    const fixture = await cardAt();

    // A card the student still holds cannot claim a withdrawal: the release rule is content with this
    // row, so only 6C's branch B can refuse it.
    await expect(
      testKnex('id_records')
        .update({ deactivated_at: new Date(), deactivated_by_role: 'admin' })
        .where({ id: fixture.recordId }),
    ).rejects.toThrow(/id_records_deactivation_metadata_coherent/u);

    expect((await deactivateRecord(fixture.admin.token, fixture.recordId)).status).toBe(200);

    // And half a withdrawal is the same lie as a whole invented one.
    await expect(
      testKnex('id_records').update({ deactivated_at: null }).where({ id: fixture.recordId }),
    ).rejects.toThrow(/id_records_deactivation_metadata_coherent/u);
  });

  it('closes a workflow that previously had no ending, in one sequence of requests', async () => {
    // Every call a card makes through this build, in the order the office makes them, with no status
    // written by hand at any point - including the verification, which is the office's judgement of
    // the student, asked and answered before the submit route will take the application, and the
    // reason the card below exists at all. The point of the list is that 6C ends a lifecycle that
    // previously stopped at the hand-over.
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);

    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
    await verifyStudent(app, admin.token, student.studentId);
    await submitApplication(app, student.token, draft.id);
    expect(
      (
        await request(app)
          .post(`${API}/applications/${draft.id}/decision`)
          .set('Authorization', `Bearer ${admin.token}`)
          .send({ decision: 'approve' })
      ).status,
    ).toBe(200);

    const created = await createRecord(admin.token, { applicationId: draft.id });
    const recordId = String(created.body.record.id);
    await advanceCard(app, admin.token, recordId, 'deactivated');

    const card = await rowOf('id_records', recordId);
    expect(card).toMatchObject({
      status: 'deactivated',
      released_by_role: 'admin',
      deactivated_by: admin.id,
      deactivated_by_role: 'admin',
    });
    expect(card.deactivated_at).toBeInstanceOf(Date);

    // The application is still the hand-over's, six requests later: not cancelled, not replaced, not
    // re-opened. A withdrawn card leaves its application exactly where the desk put it.
    expect((await rowOf('id_applications', draft.id)).status).toBe('released');
    expect(
      await countRows('application_status_history', {
        application_id: draft.id,
        to_status: 'released',
      }),
    ).toBe(1);
  });
});
