import type { Express } from 'express';
import knexFactory from 'knex';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { env } from '../src/config/env.js';
import { closeKnex } from '../src/db/connection.js';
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
  assertTestDatabaseForLocks,
  blockedBehind,
  gateRows,
  race,
  waitForBlockedBackends,
} from './support/lock-gate.js';
import { openReplacementRequest, submitApplication } from './support/replacement-fixture.js';
import { assertTestDatabase } from './support/test-database-url.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Phase 6B-B's release call, with two callers in the air at once, on PostgreSQL.
 *
 * `release-integration.test.ts` says what one hand-over writes and what it refuses. What only a pair
 * can answer is the window in front of those writes:
 *
 * - whether two offices clicking the same card produce one release or two. Both callers stop at
 *   tier 1 on the same row, and the second one's answer comes from reading the row the first one
 *   committed - so a fair race is two identical 200s, one ledger line, and one `released_at` that
 *   neither caller moved. Ruling 7 is a concurrency claim before it is anything else: the reason a
 *   replay may not re-date a card is that two requests can arrive at the same card at the same time,
 *   and this is where that is measured rather than asserted about a single call.
 * - whether the hand-over queues with the other writers of the same pair instead of cycling against
 *   them. Release is card-then-application, the same two locks readiness takes in the same order, and
 *   Stage A is card-student-application - a longer ladder with the same first rung. Every pair raced
 *   here shares tier 1, so the expected worst answer is a 409 that says the other call got there, and
 *   a `40P01` or a `503` in these tables is a failure of the lock order, not of the timing. Stage A is
 *   the pair with something to explain: it decides eligibility from an unlocked read before it locks,
 *   so a request that arrives during a real hand-over is refused without ever joining the queue, and
 *   the only genuine two-caller overlap it can reach against this card is a request raced with a
 *   release that has nothing left to write. Both shapes are measured below, because they are different
 *   claims - the refusal is about the pre-read, and the overlap is about ruling 7.
 * - whether a release holds only what it needs. It parks on the application a print never asks for,
 *   and a creation or a replacement request that has to refuse does not queue for the card it was
 *   refused because of.
 * - whether one lost wait becomes the 503 this application already gives, and leaves no half of a
 *   hand-over behind: the card's status, its time, its actor and its capacity are one UPDATE, so a
 *   statement that dies on a lock must leave all four at NULL.
 *
 * The gate is a row the harness itself takes `FOR UPDATE` on and then rolls back, so it writes
 * nothing and production code never sees it. As in the Stage A, Group 4, 5C and 5D suites, the
 * overlap is measured rather than slept on: `race` waits for the backends to appear in
 * `pg_stat_activity` behind the gate and fails if they never do. The two rules that file states still
 * hold here - a gate is released before its own responses are awaited, because a request parked for
 * the full 30s `statement_timeout` answers 500 and not the thing under test; and a gate is released
 * in a `finally`, because an open one is still holding the row when the harness truncates.
 *
 * Nothing is supplied here that the routes do not write. Every card reaches `ready_for_release`, and
 * every application reaches `ready_for_release` beside it, through registration, two uploads, a
 * submit, an approval, a creation, a successful print and the readiness call - which is the point of
 * running these against real PostgreSQL rather than a fake. The `40P01`/`55P03` SQLSTATE mapping
 * itself belongs to `db-contention-integration.test.ts`; what is under test below is that release
 * reaches those answers only as a loser of a real wait, never as a writer of a broken pair.
 */

let app: Express;

const TARGET = assertTestDatabase(env.DATABASE_URL);

/** Tier 1, where release, readiness, printing, issuance and Stage A all arrive first. */
const CARD_WAIT = '%id_records%for update%';

/** Tier 3, where a release arrives after the card, and where a print never goes. */
const APPLICATION_WAIT = '%id_applications%for update%';

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

type Row = Record<string, unknown>;

type Answer = {
  readonly status: number;
  readonly body: {
    readonly record?: { readonly id?: string; readonly status?: string };
    readonly application?: { readonly id?: string; readonly status?: string };
    readonly event?: { readonly id?: string; readonly attempt?: number; readonly result?: string };
    readonly error?: { readonly code?: string; readonly message?: string };
  };
};

/**
 * The two answers one race compares, in the one shape both of them have.
 *
 * A hand-over answers with a card and an application; Stage A answers with a ledger row. The pair is
 * judged on status and on the rows, and the two views that differ are read from the body only where a
 * test says which one it is holding.
 */
type LooseAnswer = { readonly status: number; readonly body: Record<string, unknown> };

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

/** The transitions that handed this application's card over - the count a race is judged on. */
async function releaseLines(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId, to_status: 'released' })
    .orderBy('occurred_at', 'asc')) as Row[];
}

async function readyLines(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId, to_status: 'ready_for_release' })
    .orderBy('occurred_at', 'asc')) as Row[];
}

async function attemptsOf(recordId: string): Promise<number[]> {
  const rows = await testKnex('id_print_events')
    .where({ id_record_id: recordId })
    .select('attempt')
    .orderBy('attempt', 'asc');
  return rows.map((row) => Number(row.attempt));
}

/** The four values a hand-over is made of, read together. */
function handOver(card: Row) {
  return {
    status: card.status,
    released_at: card.released_at,
    released_by: card.released_by,
    released_by_role: card.released_by_role,
  };
}

function releaseRecord(token: string, recordId: string): Promise<Answer> {
  return request(app)
    .post(`${API}/id-records/${recordId}/release`)
    .set('Authorization', `Bearer ${token}`)
    .then((response) => ({ status: response.status, body: response.body as Answer['body'] }));
}

function markReady(token: string, recordId: string): Promise<Answer> {
  return request(app)
    .post(`${API}/id-records/${recordId}/ready-for-release`)
    .set('Authorization', `Bearer ${token}`)
    .then((response) => ({ status: response.status, body: response.body as Answer['body'] }));
}

function printRecord(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send(body)
    .then((response) => ({ status: response.status, body: response.body as Answer['body'] }));
}

function createRecord(token: string, applicationId: string): Promise<Answer> {
  return request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${token}`)
    .send({ applicationId })
    .then((response) => ({ status: response.status, body: response.body as Answer['body'] }));
}

function replacementAsked(token: string, body: Record<string, unknown>) {
  return openReplacementRequest(app, token, body);
}

/** Draft, two real uploads, the account's verification, the student's submit, and an
 * administrator's approval - by route.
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

/**
 * A card on the shelf, by the routes that put it there.
 *
 * Print, then readiness, so the pair is at `ready_for_release` with one successful attempt behind it
 * and one ledger line naming the office that declared it - the exact state a release accepts, and the
 * state every race below starts from. Nothing about the card was written by SQL.
 */
async function cardOnTheShelf(): Promise<{
  readonly student: RegisteredStudent;
  readonly adminId: string;
  readonly adminToken: string;
  readonly applicationId: string;
  readonly recordId: string;
}> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);
  const applicationId = await approvedApplicationOf(student, admin.token);

  const created = await createRecord(admin.token, applicationId);
  if (created.status !== 200) {
    throw new Error(`Creation failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const recordId = String(created.body.record?.id);

  const printed = await printRecord(admin.token, recordId, { result: 'printed_ok' });
  if (printed.status !== 200) {
    throw new Error(`Printing failed: ${printed.status} ${JSON.stringify(printed.body)}`);
  }

  const ready = await markReady(admin.token, recordId);
  if (ready.status !== 200) {
    throw new Error(`Readiness failed: ${ready.status} ${JSON.stringify(ready.body)}`);
  }

  return { student, adminId: admin.id, adminToken: admin.token, applicationId, recordId };
}

function statusesOf(responses: readonly Answer[]): number[] {
  return responses.map((response) => response.status).sort((a, b) => a - b);
}

describe('two offices at one hand-over', () => {
  it('both hear yes, the card leaves once, and nobody re-dates it', async () => {
    const desk = await cardOnTheShelf();
    const second = await seedAdmin(app);

    // Both callers arrive at tier 1 on the same row, which is the whole design: the second reads
    // `released` from the row the first committed, takes its `already_released` branch and writes
    // nothing. Neither answer is a 500, which is what a lost write would have produced, and neither
    // is a 503, which is what a cycle would have produced.
    const responses = await race(
      await gateRows('id_records', [desk.recordId]),
      [
        () => releaseRecord(desk.adminToken, desk.recordId),
        () => releaseRecord(second.token, desk.recordId),
      ],
      CARD_WAIT,
    );

    expect(statusesOf(responses)).toEqual([200, 200]);
    expect(responses.map((response) => response.body.record?.status)).toEqual([
      'released',
      'released',
    ]);
    // One pair of rows, described twice - the loser reports the winner's card and the winner's
    // application, and has nothing of its own to add.
    expect(responses[1]!.body).toEqual(responses[0]!.body);

    const card = await rowOf('id_records', desk.recordId);
    expect(card.status).toBe('released');
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe('released');

    // The attribution the release exists to record: one hand-over, one name, whichever caller got
    // there first, and the capacity the loser's replay reports rather than overwrites.
    expect(card.released_at).toBeInstanceOf(Date);
    expect(card.released_by_role).toBe('admin');
    expect([desk.adminId, second.id]).toContain(String(card.released_by));

    // One transition, one line of the ledger, and the line names the same administrator the card
    // does. A second row would mean two transactions both believed they were the hand-over.
    const lines = await releaseLines(desk.applicationId);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.changed_by).toBe(card.released_by);
    expect(lines[0]?.changed_by_role).toBe('admin');
    expect(await countRows('application_status_history', { to_status: 'released' })).toBe(1);

    // Both callers observed one original timestamp, and it is the instant the transition was made at:
    // `released_at` and the ledger's `occurred_at` are both the transaction's own clock, so a replay
    // that silently re-dated the card would show up here as a difference rather than as a pass.
    expect(timeOf(card.released_at)).toBe(timeOf(lines[0]?.occurred_at));

    // A third call after the race restates the same fact for the third time.
    const later = await releaseRecord(second.token, desk.recordId);
    expect(later.status).toBe(200);
    expect(later.body).toEqual(responses[0]!.body);
    expect(await handOver(await rowOf('id_records', desk.recordId))).toEqual(handOver(card));

    // Release is not a print, and two of them are not two passes.
    expect(await attemptsOf(desk.recordId)).toEqual([1]);
  });

  it('waits on one card and not on the other, because each pair is its own queue', async () => {
    const juan = await cardOnTheShelf();
    const maria = await cardOnTheShelf();

    const gate = await gateRows('id_records', [juan.recordId]);
    try {
      const parked = releaseRecord(juan.adminToken, juan.recordId);
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      // Maria's card is not the same row, so her office does not queue: her hand-over lands while
      // Juan's has not even reached the application lock, and it writes only Maria's own pair.
      const during = await releaseRecord(maria.adminToken, maria.recordId);
      expect(during.status).toBe(200);
      expect((await rowOf('id_records', maria.recordId)).status).toBe('released');
      expect((await rowOf('id_applications', maria.applicationId)).status).toBe('released');
      expect(await releaseLines(maria.applicationId)).toHaveLength(1);
      expect(await releaseLines(juan.applicationId)).toHaveLength(0);

      await gate.release();
      expect((await parked).status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await releaseLines(juan.applicationId)).toHaveLength(1);
    expect(await countRows('id_records', { status: 'released' })).toBe(2);
  });
});

describe('the lock footprint of a release', () => {
  it('races readiness for the same pair, in the same order, and never leaves half a hand-over', async () => {
    // The two calls that move the same two rows. Readiness arrives at a card readiness itself may
    // have moved, so whichever caller wins, the card ends released and the pair is consistent: a
    // readiness that got there first is a no-op the release follows, and a release that got there
    // first makes the readiness a 409 about a card that has left the shelf. Neither order is a split,
    // neither is a 500, and each transition is written exactly once.
    const desk = await cardOnTheShelf();
    const second = await seedAdmin(app);

    const responses = await race(
      await gateRows('id_records', [desk.recordId]),
      [
        () => releaseRecord(desk.adminToken, desk.recordId),
        () => markReady(second.token, desk.recordId),
      ],
      CARD_WAIT,
    );

    const statuses = statusesOf(responses);
    // One of the two callers was the office's real hand-over, so a 200 is certain; the readiness call
    // is the one whose answer depends on the queue.
    expect(statuses).toContain(200);
    expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);

    const card = await rowOf('id_records', desk.recordId);
    expect(card.status).toBe('released');
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe('released');
    expect(await releaseLines(desk.applicationId)).toHaveLength(1);
    // The readiness call may have succeeded or refused, but the ready transition it reports was
    // earned by the scenario before the race, so this pair still has exactly one of each.
    expect(await readyLines(desk.applicationId)).toHaveLength(1);
  });

  it('shares a card queue with a print attempt, and the card is handed over either way', async () => {
    // Both writers start at the same row, so they cannot cycle. The printer's answer depends on the
    // queue - a print that wins adds an attempt and the release follows it, a release that wins
    // refuses the print with `ID_RECORD_NOT_PRINTABLE` - and neither outcome is a split or a second
    // hand-over.
    const desk = await cardOnTheShelf();
    const second = await seedAdmin(app);

    const responses = await race(
      await gateRows('id_records', [desk.recordId]),
      [
        () => releaseRecord(desk.adminToken, desk.recordId),
        () => printRecord(second.token, desk.recordId, { result: 'printed_ok' }),
      ],
      CARD_WAIT,
    );

    const statuses = statusesOf(responses);
    expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);
    // The release is the first caller, and it is the one that cannot fail here: a print that won the
    // queue left the card exactly as readiness had put it, so the hand-over had a shelf card to
    // hand over either way.
    expect(responses[0]!.status).toBe(200);

    expect((await rowOf('id_records', desk.recordId)).status).toBe('released');
    expect(await releaseLines(desk.applicationId)).toHaveLength(1);
    expect(await attemptsOf(desk.recordId)).toEqual(responses[1]!.status === 200 ? [1, 2] : [1]);
  });

  it('is refused by a replacement request that never joins the queue, then handed over', async () => {
    // Stage A answers its eligibility question from an unlocked read before it locks anything, so a
    // request that arrives while a hand-over is parked on the card is refused in milliseconds and
    // never queues for the row it was refused because of. This is the one pair on this card where the
    // honest shape is asymmetric - a waiter, and a refusal that did not reach the waiter.
    const desk = await cardOnTheShelf();

    const gate = await gateRows('id_records', [desk.recordId]);
    try {
      const inflight = releaseRecord(desk.adminToken, desk.recordId);
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      const during = await replacementAsked(desk.student.token, {
        idRecordId: desk.recordId,
        reasonType: 'lost',
      });
      expect(during.status).toBe(409);
      expect(during.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');

      // One backend in the queue, and it is the release. The refusal also wrote nothing it would
      // have had to roll back: no request, and no move of the pair.
      expect(await blockedBehind(gate.pid, CARD_WAIT)).toHaveLength(1);
      expect(await countRows('replacement_requests')).toBe(0);
      expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');

      await gate.release();
      expect((await inflight).status).toBe(200);
    } finally {
      await gate.release();
    }

    expect((await rowOf('id_records', desk.recordId)).status).toBe('released');
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe('released');
    expect(await releaseLines(desk.applicationId)).toHaveLength(1);

    // The same request with the queue empty: the refusal was about the moment rather than about the
    // student. This is the sentence the whole phase exists to make true - Stage A now opens against a
    // card a release transaction really handed over, and it records the status that hand-over wrote.
    const after = await replacementAsked(desk.student.token, {
      idRecordId: desk.recordId,
      reasonType: 'lost',
    });
    expect(after.status).toBe(200);
    expect(after.body.request).toMatchObject({
      idRecordId: desk.recordId,
      status: 'open',
      previousApplicationStatus: 'released',
    });
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe(
      'replacement_requested',
    );
  });

  it('shares the card queue with a replacement request, and the hand-over is restated not redone', async () => {
    // The only overlap Stage A can reach at tier 1: its pre-read passes because this card genuinely
    // was released, so both callers arrive at the same row - the release as a restatement that writes
    // nothing, the request as the writer that moves the application one step on. Same first rung, so
    // Stage A's longer ladder cannot invert against release's shorter one; and because a restatement
    // touches neither row, both orders of the queue end the same way. What makes this worth racing
    // rather than asserting is ruling 7: the concurrent release may not re-date or re-attribute a
    // card another transaction is using as its own starting point.
    const desk = await cardOnTheShelf();
    const handedOver = await releaseRecord(desk.adminToken, desk.recordId);
    expect(handedOver.status).toBe(200);
    const before = await rowOf('id_records', desk.recordId);

    const responses = await race(
      await gateRows('id_records', [desk.recordId]),
      [
        async (): Promise<LooseAnswer> => {
          const answered = await releaseRecord(desk.adminToken, desk.recordId);
          return { status: answered.status, body: answered.body };
        },
        async (): Promise<LooseAnswer> => {
          const asked = await replacementAsked(desk.student.token, {
            idRecordId: desk.recordId,
            reasonType: 'lost',
          });
          return { status: asked.status, body: asked.body };
        },
      ],
      CARD_WAIT,
    );

    // Deterministic in both orders, and no 503 anywhere: the restatement needs only to read what the
    // first hand-over wrote, and the request needs the card in the state the restatement reports.
    expect(responses.map((response) => response.status)).toEqual([200, 200]);

    const card = await rowOf('id_records', desk.recordId);
    expect(card.status).toBe('released');
    // The four values of the hand-over, byte for byte what they were before the race - the concurrent
    // release was a restatement, and a restatement that re-dated the card would fail here.
    expect(handOver(card)).toEqual(handOver(before));

    // One transition still, one line still, and the request the other caller created names the
    // status that line wrote rather than the one the shelf card was wearing beforehand.
    expect(await releaseLines(desk.applicationId)).toHaveLength(1);
    expect(await countRows('application_status_history', { to_status: 'released' })).toBe(1);

    const requests = await testKnex('replacement_requests').where({ id_record_id: desk.recordId });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      status: 'open',
      previous_application_status: 'released',
      id_record_id: desk.recordId,
    });
    expect(responses[1]!.body.request).toMatchObject({ status: 'open' });

    expect((await rowOf('id_applications', desk.applicationId)).status).toBe(
      'replacement_requested',
    );
    // Neither caller was a printer, and a restatement is not a re-run of anything.
    expect(await attemptsOf(desk.recordId)).toEqual([1]);
  });

  it('parks on the application a print never asks for', async () => {
    // The difference between the two transactions, measured on one gate. Juan's release holds his
    // card and waits at tier 3; Maria's print runs against the same two application rows and never
    // queues for them, so it answers while Juan is still standing there. Were release to grow a
    // student lock, or were printing to grow an application one, this pair stops working.
    const juan = await cardOnTheShelf();
    const maria = await cardOnTheShelf();

    const gate = await gateRows('id_applications', [juan.applicationId, maria.applicationId]);
    try {
      const inflight = releaseRecord(juan.adminToken, juan.recordId);
      await waitForBlockedBackends(gate.pid, 1, APPLICATION_WAIT);

      const printed = await printRecord(maria.adminToken, maria.recordId, { result: 'printed_ok' });
      expect(printed.status).toBe(200);
      expect(printed.body.event?.attempt).toBe(2);
      expect((await rowOf('id_records', maria.recordId)).status).toBe('ready_for_release');

      // The queue is one deep, and the one in it is Juan's release, not the print that just ran.
      expect(await blockedBehind(gate.pid, APPLICATION_WAIT)).toHaveLength(1);

      await gate.release();
      const released = await inflight;
      expect(released.status).toBe(200);
    } finally {
      await gate.release();
    }

    expect((await rowOf('id_records', juan.recordId)).status).toBe('released');
    expect(await releaseLines(juan.applicationId)).toHaveLength(1);
    expect(await releaseLines(maria.applicationId)).toHaveLength(0);
    expect(await attemptsOf(maria.recordId)).toEqual([1, 2]);
  });

  it('holds the card a creation would have to read, and the creation does not queue for it', async () => {
    // The pair with the opposite lock order on paper: a first-issue creation walks
    // `students -> id_applications -> id_records`, a release walks `id_records -> id_applications`.
    // On this data the inversion is not reachable, and the reason is measurable rather than lucky -
    // the creation answers its live-card question from an unlocked read in front of the transaction,
    // so it refuses in milliseconds while a release is parked on the very card that makes the
    // student ineligible.
    const desk = await cardOnTheShelf();
    const nextApplication = await approvedApplicationOf(desk.student, desk.adminToken);

    const gate = await gateRows('id_records', [desk.recordId]);
    try {
      const inflight = releaseRecord(desk.adminToken, desk.recordId);
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      const refused = await createRecord(desk.adminToken, nextApplication);
      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');

      // One waiter, and it is the release: the creation never joined the queue it was refused from.
      expect(await blockedBehind(gate.pid, CARD_WAIT)).toHaveLength(1);

      await gate.release();
      expect((await inflight).status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await countRows('id_records')).toBe(1);
    expect((await rowOf('id_records', desk.recordId)).status).toBe('released');
    expect((await rowOf('id_applications', nextApplication)).status).toBe('approved');

    // The same refusal after the hand-over committed, from the row as it now is - `released` is one of
    // the four statuses `id_records_one_live_per_student` counts.
    const after = await createRecord(desk.adminToken, nextApplication);
    expect(after.status).toBe(409);
    expect(after.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(await countRows('id_records')).toBe(1);
  });
});

describe('a release that loses the wait', () => {
  /**
   * Set `lock_timeout` on this test database, rebuild the application's pool, and undo both.
   *
   * A value set after a session opens does nothing to that session, which is why the pool is
   * rebuilt inside. The name comes from `current_database()` and is bound as an identifier, so the
   * statement can only aim at the database this suite is already holding locks on - and
   * `assertTestDatabaseForLocks` has already refused anything that does not end in `_test`. This is
   * the same trap the 5C and 5D suites set, kept local so this file can be read on its own.
   */
  async function underLockTimeout<T>(run: () => Promise<T>): Promise<T> {
    const name = await assertTestDatabaseForLocks();
    await testKnex.raw(`ALTER DATABASE ?? SET lock_timeout = '1200ms'`, [name]);
    try {
      await closeKnex();
      app = makeLiveApp();
      return await run();
    } finally {
      await testKnex.raw('ALTER DATABASE ?? RESET lock_timeout', [name]);
      await closeKnex();
      app = makeLiveApp();
    }
  }

  it('answers 503 and leaves no half of a hand-over behind', async () => {
    await underLockTimeout(async () => {
      const desk = await cardOnTheShelf();
      const before = {
        card: await rowOf('id_records', desk.recordId),
        application: await rowOf('id_applications', desk.applicationId),
      };

      // Parked on the application, which is the lock a release takes second: the card is already its
      // own by the time the wait begins, so the timeout kills a transaction holding one row of the
      // pair and nothing else - and the four values of the hand-over are one statement, so none of
      // them is left set.
      const gate = await gateRows('id_applications', [desk.applicationId]);
      try {
        const startedAt = Date.now();
        const inflight = releaseRecord(desk.adminToken, desk.recordId);
        await waitForBlockedBackends(gate.pid, 1, APPLICATION_WAIT);

        const refused = await inflight;
        expect(refused.status).toBe(503);
        expect(refused.body.error?.code).toBe('DB_CONTENTION');
        // It waited for the lock rather than refusing at once, which is what makes this a contention
        // answer rather than some other 5xx.
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1200);

        expect(await handOver(await rowOf('id_records', desk.recordId))).toEqual({
          status: 'ready_for_release',
          released_at: null,
          released_by: null,
          released_by_role: null,
        });
        expect(await rowOf('id_applications', desk.applicationId)).toEqual(before.application);
        expect(await releaseLines(desk.applicationId)).toHaveLength(0);
      } finally {
        await gate.release();
      }

      // The same call, with the row it wanted free: the 503 was about the wait, not about the card.
      const released = await releaseRecord(desk.adminToken, desk.recordId);
      expect(released.status).toBe(200);
      expect((await rowOf('id_records', desk.recordId)).status).toBe('released');
      expect((await rowOf('id_applications', desk.applicationId)).status).toBe('released');
      expect(await releaseLines(desk.applicationId)).toHaveLength(1);
    });
  });

  it('leaves the pool working once the setting is gone', async () => {
    const desk = await cardOnTheShelf();

    const probe = await knexFactory({
      client: 'pg',
      connection: { connectionString: TARGET },
      pool: { min: 0, max: 1 },
    });
    try {
      const row = await probe
        .raw<{ rows: { setting: string }[] }>(
          "SELECT setting FROM pg_settings WHERE name = 'lock_timeout'",
        )
        .then((result) => result.rows[0]);
      expect(String(row?.setting)).toBe('0');
    } finally {
      await probe.destroy();
    }

    const released = await releaseRecord(desk.adminToken, desk.recordId);
    expect(released.status).toBe(200);
    expect(await releaseLines(desk.applicationId)).toHaveLength(1);
  });
});
