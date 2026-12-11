import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from './support/db.js';
import { API, makeLiveApp, seedAdmin } from './support/live-app.js';
import { assertTestDatabaseForLocks, gateRows, race } from './support/lock-gate.js';
import {
  createEligibleReplacementFixture,
  issueReplacementRequest,
  submitApplication,
  withdrawReplacementRequest,
  type EligibleReplacementFixture,
  type IssuanceResponse,
} from './support/replacement-fixture.js';

/**
 * Stage C with two callers in the air at once, on PostgreSQL.
 *
 * `replacement-issuance-integration.test.ts` asks whether one issuance leaves a legal database
 * behind. That question cannot be answered in order: by the time a second issuance runs, the first
 * has committed, so the loser reads a settled ledger and takes the idempotent path it was only
 * supposed to fall back to. What is at stake here is the thing a fake cannot model at all - two
 * transactions that each believe the card still needs printing - and the two ways that goes wrong:
 * a second `id_records` row for one application, or a deadlock between an issuance and the
 * resolution that shares three of its four locked tables.
 *
 * So the pair is parked on a lock before either writes. The gate is a row the harness itself takes
 * `FOR UPDATE` on and rolls back; production code never sees it. As in the Stage A and Group 2
 * suites, the overlap is measured rather than slept on, and a pair that serialised instead of
 * waiting fails rather than passing.
 *
 * Two claims hold the file together, and each block tests one of them:
 *
 * - the lock *order*, not merely the locks. Issuance starts at tier 1 (`id_records`) because it
 *   writes cards, a resolution starts at tier 2 (`students`), and Stage A starts at tier 1 too.
 *   Writers that queue at the same tier cannot cycle; a pair that reached the same two rows in
 *   opposite orders would, and PostgreSQL would answer with `40P01`, which this application maps to
 *   a 503. Every assertion below names the statuses it expects, so a 503 fails loudly instead of
 *   reading as a pass.
 * - the winner is chosen by the lock queue, not by the order the requests were fired in. Nothing
 *   here claims to know which caller won; each test reads the record and then checks that the
 *   responses agree with it.
 */

let app: Express;

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

/** Tier 1, where an issuance arrives first. */
const CARD_WAIT = '%id_records%for update%';

/** Tier 2, the mutex every writer here shares - and the one a resolution starts at. */
const STUDENT_WAIT = '%students%for update%';

/** The tier 6B added: the student's account, behind the applications and in front of the ledger. */
const ACCOUNT_WAIT = '%student_accounts%for update%';

/**
 * The same tier, measured on a pair that does not arrive at it together.
 *
 * An issuance and an access decision share `students` above the account, and the gate holds the
 * lower of the two. So whichever caller loses the `students` race waits one tier below the gate, on
 * the row the other caller already locked, and its newest statement never names the account. The
 * predicate keys the lock rather than the table; the blocker chain still admits only backends queued
 * behind this gate. The two-student control keeps `ACCOUNT_WAIT`, because there each caller stands on
 * its own gated row.
 */
const ACCOUNT_PAIR_WAIT = '%for update%';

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

async function historyOf(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')) as Row[];
}

async function opened(): Promise<EligibleReplacementFixture> {
  const fixture = await createEligibleReplacementFixture(app);
  if (fixture.response.status !== 200) {
    throw new Error(`Stage A did not open: ${JSON.stringify(fixture.response)}`);
  }
  return fixture;
}

/** An open request whose replacement application a real administrator has approved. */
async function issuable(): Promise<EligibleReplacementFixture> {
  const fixture = await opened();

  await submitApplication(app, fixture.student.token, fixture.newApplicationId);
  const decided = await request(app)
    .post(`${API}/applications/${fixture.newApplicationId}/decision`)
    .set('Authorization', `Bearer ${fixture.admin.token}`)
    .send({ decision: 'approve' });
  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  return fixture;
}

function issued(fixture: EligibleReplacementFixture, token?: string): Promise<IssuanceResponse> {
  return issueReplacementRequest(app, token ?? fixture.admin.token, fixture.requestId);
}

/**
 * A withdrawal, in the shape of an issuance's answer.
 *
 * Only the fields the races below read are carried across, and they are fields both answers have:
 * the status, the ledger, the error. Typed this way so a pair is one array rather than a union no
 * assertion can walk.
 */
async function withdrawn(token: string, requestId: string): Promise<IssuanceResponse> {
  const response = await withdrawReplacementRequest(app, token, requestId);

  return {
    status: response.status,
    body: { request: response.body.request, error: response.body.error },
  };
}

function statusesOf(responses: readonly IssuanceResponse[]): number[] {
  return responses.map((response) => response.status).sort((a, b) => a - b);
}

/** The response carrying a given status, so no test below has to guess which side of the race won. */
function answerWith(responses: readonly IssuanceResponse[], status: number): IssuanceResponse {
  const found = responses.find((response) => response.status === status);
  if (!found) {
    throw new Error(
      `Nothing answered ${status}: ${JSON.stringify(
        responses.map((response) => [response.status, response.body.error?.code]),
      )}`,
    );
  }
  return found;
}

/** The card `A_new` produced, which is one row by `id_records_application_unique` or none. */
async function replacementCard(fixture: EligibleReplacementFixture): Promise<Row | null> {
  const row = await testKnex('id_records')
    .where({ application_id: fixture.newApplicationId })
    .first();
  return row ? (row as Row) : null;
}

describe('two administrators issuing the same request', () => {
  it('leaves exactly one card, one closed application and one resolved ledger', async () => {
    const fixture = await issuable();
    const secondAdmin = await seedAdmin(app);

    const responses = await race(
      await gateRows('id_records', [fixture.recordId]),
      [() => issued(fixture), () => issued(fixture, secondAdmin.token)],
      CARD_WAIT,
    );

    // Both answered 200, and that is the established shape rather than an accident: an issuance
    // that arrives at a ledger somebody else already issued is handed the card that exists. What
    // the race proves is that the second answer came from a read and not from a second set of
    // writes - both callers had the ledger read `open` when they set out.
    expect(statusesOf(responses)).toEqual([200, 200]);
    expect(responses[0]?.body.record?.id).toBe(responses[1]?.body.record?.id);

    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(1);
    expect(await countRows('id_records', { replaced_from_record_id: fixture.recordId })).toBe(1);
    const card = await replacementCard(fixture);
    if (!card) throw new Error('The winning issuance created no card.');
    expect(card).toMatchObject({ status: 'pending_print', student_id: fixture.studentId });

    // One live card behind it. Had the loser inserted alongside the winner, the second transaction
    // would have collided on the partial index - but the pair also had to be refused before the
    // insert, which is what these counts say.
    const live = await testKnex('id_records')
      .where({ student_id: fixture.studentId })
      .whereIn('status', ['pending_print', 'printed', 'ready_for_release', 'released']);
    expect(live).toHaveLength(1);

    // One closure row for `A_old`, and one ledger row naming one reviewer. Which administrator won
    // is decided by the queue, so it is read back rather than assumed - and the two records have to
    // name the same person.
    const closure = (await historyOf(fixture.oldApplicationId)).filter(
      (row) => String(row.to_status) === 'replaced',
    );
    expect(closure).toHaveLength(1);

    const ledger = await rowOf('replacement_requests', fixture.requestId);
    expect(ledger).toMatchObject({ status: 'issued' });
    expect([fixture.admin.id, secondAdmin.id]).toContain(String(ledger.reviewed_by));
    expect(closure[0]?.changed_by).toBe(ledger.reviewed_by);
    expect(closure[0]?.changed_by_role).toBe(ledger.reviewed_by_role);

    expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'replaced' });
    expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
      status: 'replaced',
    });
  });

  it('issues for two students at once without either waiting on the other', async () => {
    // The other half of the same claim: the tier 1 lock is a row lock on the card being superseded,
    // not a gate on the table. Two students queue at different rows, so with both cards parked the
    // two issuances still complete.
    const one = await issuable();
    const two = await issuable();

    const responses = await race(
      await gateRows('id_records', [one.recordId, two.recordId]),
      [() => issued(one), () => issued(two)],
      CARD_WAIT,
    );

    expect(statusesOf(responses)).toEqual([200, 200]);
    for (const fixture of [one, two]) {
      expect(await replacementCard(fixture)).toMatchObject({
        status: 'pending_print',
        student_id: fixture.studentId,
      });
      expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'replaced' });
      expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
        status: 'issued',
      });
      expect(await countRows('id_records', { student_id: fixture.studentId })).toBe(2);
    }
  });
});

describe('an issuance and a withdrawal for one request', () => {
  it('does not print a card and end the request that asked for it', async () => {
    const fixture = await issuable();

    // The gate sits at tier 2, where a resolution arrives, so by the time the pair is parked the
    // issuance is already past its own tier 1 card lock. That is the lock-order claim: the two
    // writers queue at the same place rather than holding one row each and reaching for the other.
    const responses = await race(
      await gateRows('students', [fixture.studentId]),
      [() => issued(fixture), () => withdrawn(fixture.student.token, fixture.requestId)],
      STUDENT_WAIT,
    );

    // Exactly one of them wrote. A deadlock would answer 503 here, and 500 would mean the loser
    // walked into a row the winner had left mid-transaction.
    expect(statusesOf(responses)).toEqual([200, 409]);

    const winner = answerWith(responses, 200);
    expect(winner.body.request?.status).toBe('issued');
    expect(winner.body.record?.applicationId).toBe(fixture.newApplicationId);

    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'issued',
      reviewed_by_role: 'admin',
    });
    expect(await replacementCard(fixture)).toMatchObject({ status: 'pending_print' });
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(1);

    // The student's refusal is one of two honest answers, and which one depends on the queue: a
    // withdrawal that reached a ledger the issuance had already closed is told the request is
    // resolved, and one that won the lock first finds an approved application it cannot cancel.
    const refused = answerWith(responses, 409);
    expect(['REPLACEMENT_ALREADY_RESOLVED', 'REPLACEMENT_NOT_RESOLVABLE']).toContain(
      refused.body.error?.code,
    );

    // And the original closed exactly once, whichever way the pair was ordered.
    expect(
      (await historyOf(fixture.oldApplicationId)).filter(
        (row) => String(row.to_status) === 'replaced',
      ),
    ).toHaveLength(1);
  });

  it('leaves the request to the withdrawal when the replacement was never approved', async () => {
    // The mirror case, and the one where the issuance has no claim at all: `A_new` is still a
    // draft, so the withdrawal is legal while the issuance is refused by its own precondition. Both
    // still queue at the student, so the pair really did overlap.
    const fixture = await opened();

    const responses = await race(
      await gateRows('students', [fixture.studentId]),
      [() => issued(fixture), () => withdrawn(fixture.student.token, fixture.requestId)],
      STUDENT_WAIT,
    );

    expect(statusesOf(responses)).toEqual([200, 409]);

    // Whoever held the lock first, the ledger ends withdrawn and no card exists: an issuance that
    // arrived second reads a closed ledger, and one that arrived first wrote nothing before it
    // refused. An issuance that beat the withdrawal to the lock and then failed is the half of
    // this that a pre-read cannot decide.
    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'withdrawn',
    });
    expect(await replacementCard(fixture)).toBeNull();
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
    expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'released' });
    // The withdrawal puts the original back where Stage A found it, and Stage A found it released:
    // the fixture walks the card through the press, the shelf and the release endpoint, so the
    // status it restores is the one that life earned.
    expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
      status: 'released',
    });
    expect(await rowOf('id_applications', fixture.newApplicationId)).toMatchObject({
      status: 'cancelled',
    });
  });
});

/** The row the gate parks the pair on, keyed by the account's own id rather than the student's. */
async function accountIdOf(studentId: string): Promise<string> {
  const row = await testKnex('student_accounts')
    .where({ student_id: studentId })
    .select('id')
    .first<{ id: string }>();
  if (!row) throw new Error(`No account row for student ${studentId}.`);
  return row.id;
}

async function accountStatusOf(studentId: string): Promise<string | null> {
  const row = await testKnex('student_accounts')
    .where({ student_id: studentId })
    .select('status')
    .first<{ status: string } | undefined>();
  return row?.status ?? null;
}

/** The office's judgement, in the shape of an issuance's answer, so one array carries the pair. */
async function decideAccount(
  token: string,
  studentId: string,
  status: string,
): Promise<IssuanceResponse> {
  const response = await request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status });

  return { status: response.status, body: { error: response.body.error } };
}

describe('an issuance and the office moving the account underneath it', () => {
  it('cuts the card exactly when the account was verified under the lock', async () => {
    const fixture = await issuable();

    const responses = await race(
      await gateRows('student_accounts', [await accountIdOf(fixture.studentId)]),
      [
        () => issued(fixture),
        () => decideAccount(fixture.admin.token, fixture.studentId, 'disabled'),
      ],
      ACCOUNT_PAIR_WAIT,
    );

    // This is the deadlock review of the new tier, measured rather than argued. 6B put
    // `student_accounts` behind `students` and `id_applications` in this writer; the decision writer
    // reaches the same row from the other direction, through `users`. Two paths, one order at the row
    // they share, so what comes back is a success and a business refusal - never the 503 that `40P01`
    // would have answered with, and never the 500 of a transaction that read a row somebody else had
    // left half-written.
    expect(responses[1]?.status).toBe(200);
    expect([200, 409]).toContain(responses[0]?.status);

    // Which caller won is the queue's decision, not this test's, so the ledger is read and the
    // responses are checked against it.
    const ledger = await rowOf('replacement_requests', fixture.requestId);

    if (String(ledger.status) === 'issued') {
      // The issuance held the account row, committed its four writes, and only then was the student
      // deactivated. That is the rule about an existing record in the only shape a queue can show
      // it: the card was cut against an account that was verified at the moment of the act, and a
      // later verdict does not un-print it.
      expect(responses[0]?.status).toBe(200);
      expect(await replacementCard(fixture)).toMatchObject({ status: 'pending_print' });
      expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'replaced' });
      expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
        status: 'replaced',
      });
    } else {
      // The revocation went first, and the issuance - which had read a verified account in its
      // pre-read, or read nothing at all - found the row moved when it asked for the lock. A refusal
      // at that point is a refusal before the first write, so there is nothing to roll back.
      expect(ledger).toMatchObject({ status: 'open', reviewed_by: null, reviewed_at: null });
      expect(responses[0]?.status).toBe(409);
      expect(responses[0]?.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
      expect(responses[0]?.body.error?.message).toContain('"disabled"');
      expect(await replacementCard(fixture)).toBeNull();
      expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
      expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'released' });
      expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
        status: 'replacement_requested',
      });
      expect(await rowOf('id_applications', fixture.newApplicationId)).toMatchObject({
        status: 'approved',
      });
    }

    // Whichever way the pair was ordered, the office's write is the one that stands: a card in the
    // press is not a reason to lose a deactivation, and a deactivation is not a reason to invent a
    // card.
    expect(await accountStatusOf(fixture.studentId)).toBe('disabled');
  });

  it('issues for two students at once while both of their accounts are parked', async () => {
    const one = await issuable();
    const two = await issuable();

    const responses = await race(
      await gateRows('student_accounts', [
        await accountIdOf(one.studentId),
        await accountIdOf(two.studentId),
      ]),
      [() => issued(one), () => issued(two)],
      ACCOUNT_WAIT,
    );

    // The new lock is a row lock on one student's account, exactly like the tiers above it, so two
    // students queue at two rows and neither waits for the other's judgement. Had 6B serialised
    // issuance on something shared - a table, an advisory lock, a re-read of the whole roster - the
    // pair would still have committed in the end, and this is the test that would have failed.
    expect(statusesOf(responses)).toEqual([200, 200]);

    for (const fixture of [one, two]) {
      expect(await replacementCard(fixture)).toMatchObject({
        status: 'pending_print',
        student_id: fixture.studentId,
      });
      expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
        status: 'issued',
      });
      expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'replaced' });
      expect(await accountStatusOf(fixture.studentId)).toBe('verified');
    }
  });
});
