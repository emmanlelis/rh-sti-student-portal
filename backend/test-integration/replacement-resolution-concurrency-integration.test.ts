import type { Express } from 'express';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from './support/db.js';
import { makeLiveApp } from './support/live-app.js';
import {
  assertTestDatabaseForLocks,
  gateRows,
  race,
  waitForBlockedBackends,
} from './support/lock-gate.js';
import {
  createEligibleReplacementFixture,
  rejectReplacementRequest,
  withdrawReplacementRequest,
  type EligibleReplacementFixture,
  type ResolutionResponse,
} from './support/replacement-fixture.js';

/**
 * Two resolvers, one ledger row, on PostgreSQL.
 *
 * `replacement-resolution-integration.test.ts` asks whether a resolution leaves a legal database
 * behind, one request at a time. That question cannot be answered in order: by the time the second
 * request runs, the first has committed, so the loser reads a settled ledger and enters the ordinary
 * transaction. Group 2's actual risk is the pair that is in the air together - the student who taps
 * "withdraw" while the office clicks "reject" - and what is at stake is not a status code but
 * `A_old`, which must come back exactly once and to exactly one status.
 *
 * So the pair is parked on a lock before either writes. The gate is the row this path locks first,
 * the tier 1 `students` lock, held by a `FOR UPDATE` the harness itself takes and rolls back; the
 * production code takes no advisory lock and knows nothing about any of this. As in the Stage A
 * suite, the overlap is measured rather than slept on, and a pair that serialised instead of waiting
 * fails rather than passing.
 *
 * One asymmetry is worth stating, because both blocks below lean on it: a rejection and a withdrawal
 * are different answers, so exactly one of them can be right and the other is refused by name. Two
 * withdrawals are the same answer, so both get 200 out of one set of writes. Which side wins is
 * decided by the lock queue, not by the order the requests were fired in - so no test here claims to
 * know which caller won. It reads the record instead.
 */

let app: Express;

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

/** The gate: the student row, which is the first lock `decideReplacement` takes. */
const STUDENT_WAIT = '%students%for update%';

const REASON = 'The office found the card in the drawer.';

/** Where each decision leaves the replacement application, as the plan fixed it. */
const LANDING = { rejected: 'rejected', withdrawn: 'cancelled' } as const;

/**
 * The history a route-earned life leaves once Stage A suspends it: the desk, the press, the
 * hand-over and the release, each written by the endpoint that owns it, and then the suspension.
 */
const BEFORE_REPLACEMENT = [
  'draft -> submitted',
  'submitted -> under_review',
  'under_review -> approved',
  'approved -> for_printing',
  'for_printing -> ready_for_release',
  'ready_for_release -> released',
  'released -> replacement_requested',
] as const;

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

/** Oldest first, which is the order `appendStatusHistory` guarantees by spacing a millisecond. */
async function historyOf(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')) as Row[];
}

function transitions(rows: readonly Row[]): string[] {
  return rows.map((row) => `${String(row.from_status)} -> ${String(row.to_status)}`);
}

/** An open request on a released original, which is exactly what Stage A hands over. */
async function opened(): Promise<EligibleReplacementFixture> {
  const fixture = await createEligibleReplacementFixture(app);
  if (fixture.response.status !== 200) {
    throw new Error(`Stage A did not open: ${JSON.stringify(fixture.response)}`);
  }
  return fixture;
}

function statusesOf(responses: readonly ResolutionResponse[]): number[] {
  return responses.map((response) => response.status).sort((a, b) => a - b);
}

/** The response carrying a given status, so a test never guesses which side of the race won. */
function answerWith(responses: readonly ResolutionResponse[], status: number): ResolutionResponse {
  const found = responses.find((response) => response.status === status);
  if (!found) {
    throw new Error(
      `Nothing answered ${status}: ${JSON.stringify(responses.map((r) => [r.status, r.body.error?.code]))}`,
    );
  }
  return found;
}

describe('a rejection and a withdrawal for one request', () => {
  it('ends the request once, and restores the original once', async () => {
    const fixture = await opened();

    const responses = await race(
      await gateRows('students', [fixture.studentId]),
      [
        () => rejectReplacementRequest(app, fixture.admin.token, fixture.requestId, REASON),
        () => withdrawReplacementRequest(app, fixture.student.token, fixture.requestId),
      ],
      STUDENT_WAIT,
    );

    // One winner, and a loser refused by name rather than left to retry into a 500.
    expect(statusesOf(responses)).toEqual([200, 409]);

    const ledger = await rowOf('replacement_requests', fixture.requestId);
    const decision = String(ledger.status);
    if (decision !== 'rejected' && decision !== 'withdrawn') {
      throw new Error(`The ledger came out of the race as "${decision}".`);
    }

    expect(answerWith(responses, 200).body.request?.status).toBe(decision);
    const refused = answerWith(responses, 409);
    expect(refused.body.error?.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    // The loser is told what the record says, which is the only answer a client can act on.
    expect(refused.body.error?.message).toBe(
      `This replacement request is already ${decision}, so it cannot be resolved again.`,
    );

    // Who answered is on the row, not just in the response: the rejection is an office judgement
    // and the withdrawal is the student's own, and only one of them is recorded.
    expect(String(ledger.reviewed_by_role)).toBe(decision === 'rejected' ? 'admin' : 'student');

    // The restoration is the reason this test exists: the original comes back to the one status the
    // ledger named, and the replacement ends the way that decision ends.
    expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
      status: 'released',
    });
    expect(await rowOf('id_applications', fixture.newApplicationId)).toMatchObject({
      status: LANDING[decision],
    });

    // Seven rows earned before the race, then the one restoration - and no second one.
    expect(transitions(await historyOf(fixture.oldApplicationId))).toEqual([
      ...BEFORE_REPLACEMENT,
      'replacement_requested -> released',
    ]);
    // `A_new` was drafted by Stage A and ended by one decision, so its whole life is two rows.
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual([
      `draft -> ${LANDING[decision]}`,
    ]);

    // Nothing partial: the two files Stage A copied are still the current pair.
    expect(await countRows('student_documents', { is_current: true })).toBe(4);

    const newApplication = await rowOf('id_applications', fixture.newApplicationId);
    if (decision === 'rejected') {
      expect(String(newApplication.decision_reason)).toBe(REASON);
      expect(String(newApplication.reviewed_by)).toBe(fixture.admin.id);
    } else {
      // A withdrawal judges nothing, so it leaves no verdict and no reason behind.
      expect(newApplication.decision_reason).toBeNull();
      expect(newApplication.reviewed_by).toBeNull();
    }
  });

  it('leaves the same settled state when nothing gates the pair', async () => {
    const fixture = await opened();

    const responses = await Promise.all([
      rejectReplacementRequest(app, fixture.admin.token, fixture.requestId, REASON),
      withdrawReplacementRequest(app, fixture.student.token, fixture.requestId),
    ]);

    // Ungated, the two may overlap or may meet in the unlocked pre-read, where neither has locked
    // anything. Only the settled state is claimed here, and it is the claim that matters.
    expect(statusesOf(responses)).toEqual([200, 409]);

    const ledger = await rowOf('replacement_requests', fixture.requestId);
    expect(['rejected', 'withdrawn']).toContain(String(ledger.status));
    expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
      status: 'released',
    });
    expect(await historyOf(fixture.oldApplicationId)).toHaveLength(BEFORE_REPLACEMENT.length + 1);
    expect(await historyOf(fixture.newApplicationId)).toHaveLength(1);
  });
});

describe('the same decision asked twice, at once', () => {
  it('answers both callers from one set of writes', async () => {
    const fixture = await opened();

    const responses = await race(
      await gateRows('students', [fixture.studentId]),
      [
        () => withdrawReplacementRequest(app, fixture.student.token, fixture.requestId),
        () => withdrawReplacementRequest(app, fixture.student.token, fixture.requestId),
      ],
      STUDENT_WAIT,
    );

    // A student who pressed twice because the page felt slow is not told the request changed. The
    // loser re-reads the closed ledger under the lock, finds its own answer already there, and is
    // handed the recorded row.
    expect(statusesOf(responses)).toEqual([200, 200]);
    expect(responses.map((response) => response.body.request?.id)).toEqual([
      fixture.requestId,
      fixture.requestId,
    ]);

    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'withdrawn',
      reviewed_by_role: 'student',
    });
    expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
      status: 'released',
    });
    expect(await rowOf('id_applications', fixture.newApplicationId)).toMatchObject({
      status: 'cancelled',
    });

    // One restoration and one ending, which is what "the writes happened once" looks like from
    // outside the transaction.
    expect(transitions(await historyOf(fixture.oldApplicationId))).toEqual([
      ...BEFORE_REPLACEMENT,
      'replacement_requested -> released',
    ]);
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual(['draft -> cancelled']);
    expect(
      await countRows('application_status_history', { from_status: 'replacement_requested' }),
    ).toBe(1);
  });

  it('lets a second student withdraw while the first is still parked', async () => {
    const anna = await opened();
    const ben = await opened();

    const gate = await gateRows('students', [anna.studentId]);
    const inflightAnna = withdrawReplacementRequest(app, anna.student.token, anna.requestId);
    const inflightBen = withdrawReplacementRequest(app, ben.student.token, ben.requestId);

    // The mutex is per student, not per ledger table: Ben never asked for Anna's row and does not
    // wait for hers. Without this, the suite would pass with a global lock and call it safe.
    const benAnswer = await inflightBen;
    expect(benAnswer.status).toBe(200);

    await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);
    await gate.release();
    expect((await inflightAnna).status).toBe(200);

    expect(await rowOf('id_applications', anna.oldApplicationId)).toMatchObject({
      status: 'released',
    });
    expect(await rowOf('id_applications', ben.oldApplicationId)).toMatchObject({
      status: 'released',
    });
    expect(await countRows('replacement_requests', { status: 'open' })).toBe(0);
  });
});
