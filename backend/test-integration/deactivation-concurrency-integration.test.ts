import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from './support/db.js';
import { API, makeLiveApp, seedAdmin } from './support/live-app.js';
import {
  assertTestDatabaseForLocks,
  blockedBehind,
  gateRows,
  race,
  waitForBlockedBackends,
} from './support/lock-gate.js';
import {
  createEligibleReplacementFixture,
  createReleasedCardFixture,
  openReplacementRequest,
  rejectReplacementRequest,
  withdrawReplacementRequest,
  type EligibleReplacementFixture,
  type ReleasedCardFixture,
} from './support/replacement-fixture.js';

/**
 * Phase 6C's withdrawal call, with two writers in the air at once, on PostgreSQL.
 *
 * `deactivation-integration.test.ts` says what one withdrawal writes and what it refuses, one request
 * at a time. What only a pair can answer is the window in front of those writes, and 6C's answer sits
 * in the lock ladder rather than in a response body:
 *
 * - whether two offices stopping the same card produce one withdrawal or two. Both callers stop at
 *   tier 1 on the same row, and the loser reads `deactivated` from the row the winner committed, so a
 *   fair race is two identical 200s around one set of four values. A replay that may not re-date a
 *   card is a concurrency claim before it is anything else;
 * - whether a withdrawal queues with the replacement workflows instead of cycling against them. It
 *   shares tier 1 with Stage A, which is the same first rung Stage A takes, and it shares the
 *   application row with the decision, which locks that row on its way to the ledger. Each pair is
 *   raced in both orders, and the order is not left to chance: the caller that is parked on a lock
 *   *behind* the card is already holding the card, so the other one is provably second in the queue;
 * - whether the ledger is genuinely out of this transaction. The owner's ruling of 2026-11-24 took the
 *   tier-4 `FOR SHARE` read out, so the question is no longer whether the refusal it reported was
 *   stable but whether the statement exists at all: a gate on the request row must not slow a
 *   withdrawal down, and a decision parked on that same row must be the only backend waiting there.
 *   What falls out of it is the pair the old guard refused - a card withdrawn while its request is
 *   still open - so that is what the last tests measure;
 * - whether a stale eligibility read still refuses. Stage A answers its eligibility question from an
 *   unlocked read before it locks, so a request that arrives at a card a withdrawal has already
 *   committed is refused without joining the queue for the row it was refused because of;
 * - whether the withdrawal holds only what the approved ladder gives it. It parks on the application
 *   it reads and does not write, and gates on the student row - tier 2, which this call was told not
 *   to take - and on the ledger row do not slow it down at all.
 *
 * The gate is a row the harness itself takes `FOR UPDATE` on and then rolls back, so it writes nothing
 * and production code never sees it. As in the release, readiness, printing and replacement suites, the
 * overlap is measured rather than slept on: a pair that serialised instead of waiting fails rather than
 * passing, a gate is released before its own responses are awaited, and a gate is released in a
 * `finally`.
 *
 * Nothing is supplied here that the routes do not write. Every card reaches `released` through
 * registration, two uploads, the account verification the submit route insists on, a submit, an
 * approval, a creation, a print, the readiness and the hand-over, and every ledger row behind it comes
 * from Stage A's own request.
 */

let app: Express;

/** Tier 1, where the withdrawal, Stage A, printing, readiness, release and issuance all arrive first. */
const CARD_WAIT = '%id_records%for update%';

/** Tier 2, which the approved ladder tells this call not to take. */
const STUDENT_WAIT = '%students%for update%';

/** Tier 3, where a withdrawal arrives after the card and holds it without writing it. */
const APPLICATION_WAIT = '%id_applications%for update%';

/** Tier 4, where only the writers of the ledger arrive: a decision wants the request row `FOR UPDATE`. */
const LEDGER_UPDATE_WAIT = '%replacement_requests%for update%';

/**
 * The statement a withdrawal used to make here, and makes nowhere since the owner's ruling of
 * 2026-11-24. Kept as a wait pattern because the tests below assert that it produces no waiter.
 */
const LEDGER_SHARE_WAIT = '%replacement_requests%for share%';

const REASON = 'The office found the card in the drawer.';

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

type Row = Record<string, unknown>;

/** A response shaped loosely enough to hold a card view, a ledger view, or an error. */
type Answer = {
  readonly status: number;
  readonly body: {
    readonly record?: { readonly id?: string; readonly status?: string };
    readonly request?: { readonly id?: string; readonly status?: string };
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

async function historyOf(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')) as Row[];
}

/** The four values a withdrawal is made of, read together. */
function withdrawal(card: Row) {
  return {
    status: card.status,
    deactivated_at: card.deactivated_at,
    deactivated_by: card.deactivated_by,
    deactivated_by_role: card.deactivated_by_role,
  };
}

/**
 * The three values a hand-over is made of, which a withdrawal is not allowed to touch. The status is
 * left out because it is the one column both of them write.
 */
function handOver(card: Row) {
  return {
    released_at: card.released_at,
    released_by: card.released_by,
    released_by_role: card.released_by_role,
  };
}

function deactivateRecord(token: string, recordId: string): Promise<Answer> {
  return request(app)
    .post(`${API}/id-records/${recordId}/deactivate`)
    .set('Authorization', `Bearer ${token}`)
    .then((response) => ({ status: response.status, body: response.body as Answer['body'] }));
}

function replacementAsked(token: string, idRecordId: string): Promise<Answer> {
  return openReplacementRequest(app, token, { idRecordId, reasonType: 'lost' });
}

/** A card in the student's hands, worked through the seven requests that put it there. */
async function cardInTheStudentHands(): Promise<ReleasedCardFixture> {
  return createReleasedCardFixture(app);
}

/** An open replacement request on a released card, filed by the student's own call. */
async function openRequest(): Promise<EligibleReplacementFixture> {
  const fixture = await createEligibleReplacementFixture(app);
  if (fixture.response.status !== 200) {
    throw new Error(`Stage A did not open: ${JSON.stringify(fixture.response)}`);
  }
  return fixture;
}

function statusesOf(responses: readonly Answer[]): number[] {
  return responses.map((response) => response.status).sort((a, b) => a - b);
}

describe('two offices at one withdrawal', () => {
  it('both hear yes, the card stops once, and nobody re-dates it', async () => {
    const fixture = await cardInTheStudentHands();
    const second = await seedAdmin(app);
    const before = await rowOf('id_records', fixture.recordId);
    const historyBefore = await historyOf(fixture.oldApplicationId);

    // Both callers arrive at tier 1 on the same row. The one that loses reads `deactivated` from the
    // row the winner committed, takes the replay branch and writes nothing - so neither answer is a
    // 500, which is what two racing writes would have produced, and neither is a 503, which is what a
    // cycle would have produced.
    const responses = await race(
      await gateRows('id_records', [fixture.recordId]),
      [
        () => deactivateRecord(fixture.admin.token, fixture.recordId),
        () => deactivateRecord(second.token, fixture.recordId),
      ],
      CARD_WAIT,
    );

    expect(statusesOf(responses)).toEqual([200, 200]);
    expect(responses.map((response) => response.body.record?.status)).toEqual([
      'deactivated',
      'deactivated',
    ]);
    // One row described twice, by two administrators who never saw each other's timestamp.
    expect(responses[1]!.body).toEqual(responses[0]!.body);

    const card = await rowOf('id_records', fixture.recordId);
    expect(card.status).toBe('deactivated');
    expect(card.deactivated_at).toBeInstanceOf(Date);
    expect(card.deactivated_by_role).toBe('admin');
    expect([fixture.admin.id, second.id]).toContain(String(card.deactivated_by));

    // The hand-over the withdrawal was told to leave alone, byte for byte, on a card two transactions
    // raced to stop - and the application and its ledger, which a withdrawal never speaks to.
    expect(handOver(card)).toEqual(handOver(before));
    expect((await rowOf('id_applications', fixture.oldApplicationId)).status).toBe('released');
    expect(await historyOf(fixture.oldApplicationId)).toEqual(historyBefore);

    // A third call after the race restates the winner's fact for the third time, which is the only
    // thing it can do: the loser already wrote nothing, so nothing was ever written twice.
    const stopped = withdrawal(card);
    expect((await deactivateRecord(second.token, fixture.recordId)).status).toBe(200);
    expect(withdrawal(await rowOf('id_records', fixture.recordId))).toEqual(stopped);
  });

  it('waits on one card and not on the other, because each withdrawal is its own queue', async () => {
    const juan = await cardInTheStudentHands();
    const maria = await cardInTheStudentHands();

    const gate = await gateRows('id_records', [juan.recordId]);
    try {
      const parked = deactivateRecord(juan.admin.token, juan.recordId);
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      // Maria's card is not the same row, so her office does not queue: her withdrawal lands while
      // Juan's has not even reached the application lock, and it touches only Juan's own row.
      const during = await deactivateRecord(maria.admin.token, maria.recordId);
      expect(during.status).toBe(200);
      expect((await rowOf('id_records', maria.recordId)).status).toBe('deactivated');
      expect(withdrawal(await rowOf('id_records', juan.recordId))).toEqual({
        status: 'released',
        deactivated_at: null,
        deactivated_by: null,
        deactivated_by_role: null,
      });

      await gate.release();
      expect((await parked).status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await countRows('id_records', { status: 'deactivated' })).toBe(2);
    // Neither office moved an application, so both students are still holding cards the pipeline
    // finished approving.
    expect((await rowOf('id_applications', juan.oldApplicationId)).status).toBe('released');
    expect((await rowOf('id_applications', maria.oldApplicationId)).status).toBe('released');
  });
});

describe('a withdrawal against a replacement request', () => {
  it('holds the card a request queues for, and the request is refused by the row it locked', async () => {
    // The withdrawal is parked at tier 3 - the application it locks and never writes - which means it
    // already holds the card Stage A arrives at first. So the request is provably second in this
    // queue, and what it answers with is the card as the withdrawal left it rather than the card its
    // own unlocked read saw. Which is the claim: a replacement cannot be opened against a withdrawn
    // card even by a request that started while the card was still in the student's hands.
    const fixture = await cardInTheStudentHands();
    const gate = await gateRows('id_applications', [fixture.oldApplicationId]);

    try {
      const inflightWithdrawal = deactivateRecord(fixture.admin.token, fixture.recordId);
      await waitForBlockedBackends(gate.pid, 1, APPLICATION_WAIT);

      const inflightRequest = replacementAsked(fixture.student.token, fixture.recordId);
      // One backend waiting on the card, and it is the request: the withdrawal is waiting further down
      // the same chain, on the gate.
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      await gate.release();
      const withdrawn = await inflightWithdrawal;
      const asked = await inflightRequest;

      expect(withdrawn.status).toBe(200);
      expect(asked.status).toBe(409);
      expect(asked.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
      expect(asked.body.error?.message).toContain('deactivated');
    } finally {
      await gate.release();
    }

    // Nothing of the replacement exists: not the ledger row, not the suspended application, not the
    // second card. The refusal happened before any of them could be written.
    const card = await rowOf('id_records', fixture.recordId);
    expect(card.status).toBe('deactivated');
    expect(await countRows('replacement_requests', { id_record_id: fixture.recordId })).toBe(0);
    expect((await rowOf('id_applications', fixture.oldApplicationId)).status).toBe('released');
    expect(await countRows('id_records')).toBe(1);

    // The same request with the queue empty answers the same way, which is what makes this a rule
    // about the row rather than about the wait.
    const after = await replacementAsked(fixture.student.token, fixture.recordId);
    expect(after.status).toBe(409);
    expect(after.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
  });

  it('queues behind a request that holds the card, and stops the card under the open request', async () => {
    // The other order, staged the same way: Stage A is parked at tier 2, so it already holds the card,
    // and the withdrawal is provably second. It therefore reads a `released` card - still deactivable -
    // and the open ledger row Stage A commits underneath it. Since the owner's ruling of 2026-11-24 the
    // second fact changes nothing about the first answer: both callers land, and neither writes over
    // the other, because they touch different rows.
    const fixture = await cardInTheStudentHands();
    const gate = await gateRows('students', [fixture.studentId]);

    try {
      const inflightRequest = replacementAsked(fixture.student.token, fixture.recordId);
      await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);

      const inflightWithdrawal = deactivateRecord(fixture.admin.token, fixture.recordId);
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      await gate.release();
      const asked = await inflightRequest;
      const withdrawn = await inflightWithdrawal;

      expect(asked.status).toBe(200);
      expect(withdrawn.status).toBe(200);
      expect(withdrawn.body.record?.status).toBe('deactivated');
    } finally {
      await gate.release();
    }

    // The withdrawal is the four values it is made of, and the request Stage A filed is exactly the row
    // it committed: open, undecided, still the student's own report. A card the office stopped by
    // itself, under a report nobody has judged.
    const card = await rowOf('id_records', fixture.recordId);
    expect(withdrawal(card).status).toBe('deactivated');
    expect(card.deactivated_by).toBe(fixture.admin.id);
    expect((await rowOf('id_applications', fixture.oldApplicationId)).status).toBe(
      'replacement_requested',
    );

    const ledger = await testKnex('replacement_requests')
      .where({ id_record_id: fixture.recordId })
      .first();
    expect(ledger?.status).toBe('open');

    // And the report is still decidable with the card already closed, which is the half that makes the
    // removal safe: no request is orphaned by a withdrawal. What deciding it does is restore the
    // application the hand-over left at `released`, so the pair ends with a settled ledger row, a
    // withdrawn card and paperwork that reads as though the card were still in the student's hands -
    // the residue the ruling accepts in exchange for a lost card the office can mark the moment it
    // hears of it.
    const requestId = String(ledger?.id);
    expect(
      (await rejectReplacementRequest(app, fixture.admin.token, requestId, REASON)).status,
    ).toBe(200);
    expect((await rowOf('replacement_requests', requestId)).status).toBe('rejected');
    expect((await rowOf('id_applications', fixture.oldApplicationId)).status).toBe('released');
    expect((await rowOf('id_records', fixture.recordId)).status).toBe('deactivated');
  });

  it('is refused by a replacement request that never joins the queue', async () => {
    // Stage A answers its eligibility question from an unlocked read in front of its transaction, so a
    // request that arrives at a card a withdrawal has already committed refuses in milliseconds and
    // never queues for the row it was refused because of. The gate here is the proof: it holds the
    // very card the request was refused for, and nobody is standing on it.
    const fixture = await cardInTheStudentHands();
    expect((await deactivateRecord(fixture.admin.token, fixture.recordId)).status).toBe(200);
    const stopped = await rowOf('id_records', fixture.recordId);

    const gate = await gateRows('id_records', [fixture.recordId]);
    try {
      const during = await replacementAsked(fixture.student.token, fixture.recordId);
      expect(during.status).toBe(409);
      expect(during.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
      expect(await blockedBehind(gate.pid, CARD_WAIT)).toHaveLength(0);
    } finally {
      await gate.release();
    }

    // The refusal wrote nothing anywhere, and the withdrawal the routes earned is exactly as it was.
    expect(await rowOf('id_records', fixture.recordId)).toEqual(stopped);
    expect(await countRows('replacement_requests')).toBe(0);
  });
});

describe('a withdrawal against the decision that blocks it', () => {
  /**
   * Both callers queued behind one gate on the ledger row, the withdrawal transitively behind the decision.
   *
   * The decision reaches the gate last, so by the time it is standing there it already holds the student
   * and both applications it locked first. A withdrawal that arrives then queues at the application - the
   * tier it holds without writing - which is where this pair now meets, instead of the ledger row the
   * owner's ruling of 2026-11-24 took out of its transaction. Release the gate and the decision answers
   * first, because the withdrawal cannot get past the lock it is holding, so the pair serialises and both
   * callers are granted.
   */
  async function racedAgainstDecision(
    resolve: (fixture: EligibleReplacementFixture) => Promise<Answer>,
  ): Promise<{
    readonly fixture: EligibleReplacementFixture;
    readonly withdrawn: Answer;
    readonly decided: Answer;
    readonly queue: number[];
  }> {
    const fixture = await openRequest();
    const gate = await gateRows('replacement_requests', [fixture.requestId]);

    try {
      const inflightDecision = resolve(fixture);
      const ledgerWaiters = await waitForBlockedBackends(gate.pid, 1, LEDGER_UPDATE_WAIT);

      const inflightWithdrawal = deactivateRecord(fixture.admin.token, fixture.recordId);
      // The withdrawal's wait is on the application the decision is holding, and its blocker is the
      // decision rather than the gate - which is the transitive half of what this harness measures.
      const applicationWaiters = await waitForBlockedBackends(gate.pid, 1, APPLICATION_WAIT);

      await gate.release();
      return {
        fixture,
        withdrawn: await inflightWithdrawal,
        decided: await inflightDecision,
        queue: [...ledgerWaiters, ...applicationWaiters],
      };
    } finally {
      await gate.release();
    }
  }

  it('stops the card the office was refusing a request for, and both callers land', async () => {
    const raced = await racedAgainstDecision((fixture) =>
      rejectReplacementRequest(app, fixture.admin.token, fixture.requestId, REASON),
    );

    // The overlap was real, and it was two deep.
    expect(new Set(raced.queue).size).toBe(2);

    // What used to be a 409 read off the ledger row is now a write that never asked for it. The two
    // transactions settled the request and stopped the card, in that order, without either of them
    // seeing the other's row.
    expect(raced.withdrawn.status).toBe(200);
    expect(raced.withdrawn.body.record?.status).toBe('deactivated');
    expect(raced.decided.status).toBe(200);
    expect(raced.decided.body.request?.status).toBe('rejected');

    const card = await rowOf('id_records', raced.fixture.recordId);
    expect(card.status).toBe('deactivated');
    expect((await rowOf('replacement_requests', raced.fixture.requestId)).status).toBe('rejected');
  });

  it('stops the card the student was withdrawing their request for, and both callers land', async () => {
    // The student's own ending of the request takes the same `FOR UPDATE` on the same row, so it stands
    // in the same queue for the same reason - and the asymmetry is worth stating: a decision settles the
    // request, while the withdrawal of a card settles nothing the decision is waiting for.
    const raced = await racedAgainstDecision((fixture) =>
      withdrawReplacementRequest(app, fixture.student.token, fixture.requestId),
    );

    expect(new Set(raced.queue).size).toBe(2);

    expect(raced.withdrawn.status).toBe(200);
    expect(raced.decided.status).toBe(200);
    expect(raced.decided.body.request?.status).toBe('withdrawn');

    const card = await rowOf('id_records', raced.fixture.recordId);
    expect(card.status).toBe('deactivated');
    expect(card.deactivated_by).toBe(raced.fixture.admin.id);
  });
});

describe('what a withdrawal does not queue for', () => {
  it('takes no student lock, so tier 2 stays where the approved ladder puts it', async () => {
    // The ladder this call runs is the card and the application, and not the student row, because a
    // withdrawal writes nothing a student's own row would serialise against. A gate on that row is
    // therefore a gate nothing queues for: the withdrawal below answers 200 while the harness is still
    // holding it. Were a student lock ever added to this path, this is the test that would say so.
    const fixture = await cardInTheStudentHands();
    const gate = await gateRows('students', [fixture.studentId]);

    try {
      const withdrawn = await deactivateRecord(fixture.admin.token, fixture.recordId);
      expect(withdrawn.status).toBe(200);

      expect(await blockedBehind(gate.pid, STUDENT_WAIT)).toHaveLength(0);
      expect(await blockedBehind(gate.pid, CARD_WAIT)).toHaveLength(0);
    } finally {
      await gate.release();
    }

    const card = await rowOf('id_records', fixture.recordId);
    expect(card.status).toBe('deactivated');
    expect(card.deactivated_by_role).toBe('admin');
    expect(handOver(card).released_by_role).toBe('admin');
  });

  it('takes no lock on the replacement ledger, so an open request cannot hold it up', async () => {
    // The decisive form of the owner's ruling of 2026-11-24, measured rather than read: the request row
    // is held by the harness, and under the withdrawn rule this is exactly the statement that used to
    // block and then refuse. Nobody queues, so the withdrawal answers 200 with a request still open, and
    // the gate never sees a `FOR SHARE` against the ledger from this path.
    const fixture = await openRequest();
    const gate = await gateRows('replacement_requests', [fixture.requestId]);

    try {
      const withdrawn = await deactivateRecord(fixture.admin.token, fixture.recordId);
      expect(withdrawn.status).toBe(200);
      expect((await rowOf('id_records', fixture.recordId)).status).toBe('deactivated');
      expect((await rowOf('replacement_requests', fixture.requestId)).status).toBe('open');

      expect(await blockedBehind(gate.pid, LEDGER_SHARE_WAIT)).toHaveLength(0);
      expect(await blockedBehind(gate.pid, LEDGER_UPDATE_WAIT)).toHaveLength(0);
    } finally {
      await gate.release();
    }
  });
});
