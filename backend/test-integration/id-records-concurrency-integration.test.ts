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
  assertTestDatabaseForLocks,
  blockedBehind,
  gateRows,
  race,
  waitForBlockedBackends,
} from './support/lock-gate.js';
import {
  advanceCard,
  issueReplacementRequest,
  submitApplication,
} from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Group 4's creation with two callers in the air at once, on PostgreSQL.
 *
 * `id-records-integration.test.ts` shows what one creation leaves behind and what the table refuses.
 * The questions that only a pair can answer are about the window in front of the insert:
 *
 * - the service's pre-reads are unlocked, so two requests for one application, or for two
 *   applications of one student, both set out believing no card exists. Only the locks decide, and
 *   the loser's answer has to come from the constraint it collided with rather than from a
 *   half-written row or a raw `23505`.
 * - the winner is chosen by the lock queue, not by the order the requests were fired in. Nothing
 *   below names a winner; each test reads the card and then checks that the answers agree with it.
 * - the tier order holds against writers this group did not write. A review decision starts at tier
 *   2, issuance and Stage A at tier 1, and a creation starts at tier 1 too, so every pair here
 *   queues at the same rows in the same order. A pair that reached two rows in opposite orders would
 *   be answered by PostgreSQL with `40P01`, which this application maps to a 503 - so each assertion
 *   names the statuses it expects, and a 503 fails loudly instead of reading as a pass.
 *
 * The gate is a row the harness itself takes `FOR UPDATE` on and then rolls back, so it writes
 * nothing and production code never sees it. As in the Stage A, Group 2 and Stage C suites, the
 * overlap is measured rather than slept on: `race` waits for the backends to appear in
 * `pg_stat_activity` behind the gate and fails if they never do, which is what makes a passing test
 * mean a race actually happened. The two shapes that has no right answer in it are answered from the
 * other direction: a pair that must *not* queue is proven by `blockedBehind` coming back empty.
 *
 * Two rules the single-request tests taught, and every block below obeys: a gate is released before
 * its own responses are awaited, because a request parked on a lock for the full 30s
 * `statement_timeout` answers 500 and not the thing under test; and a gate is released in a
 * `finally`, because an open one is still holding the row when the harness truncates for the next
 * test.
 *
 * What is earned and what is supplied follows the other files in this suite: registration, the two
 * uploads, the account verification the submit route now insists on, the submit, the approval,
 * Stage A and -
 * since Phase 6B - the released card Stage A needs all come from routes, the last of them through
 * {@link replacementPair} and the walk it makes of the print, readiness and release endpoints. Nothing
 * in this file writes a card status by hand.
 */

let app: Express;

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

/** Tier 2: the mutex every writer in this phase takes, and the first one a creation stops at. */
const STUDENT_WAIT = '%students%for update%';

/** Tier 1, where an issuance arrives and where the card it supersedes is locked. */
const CARD_WAIT = '%id_records%for update%';

/**
 * The account, which is neither tier: the row the eligibility gate reads `FOR UPDATE` inside the
 * creation's transaction, and the row the verification route updates.
 *
 * Keyed to the lock a waiter stands at rather than to the gated table, because this gate holds the
 * last tier of a multi-tier transaction. Whoever reaches `students` first parks on the gate, and
 * whoever arrives behind it parks one tier lower - on the row the first caller already locked - so a
 * predicate naming `student_accounts` counts one waiter no matter how long it waits. The blocker
 * chain, not the table name, is what makes a count mean "both requests are in flight". Both waiters
 * are locked reads, and a decision locks the row before it updates it, so no waiter here ever
 * presents a bare `update`.
 */
const ACCOUNT_WAIT = '%for update%';

type Row = Record<string, unknown>;

/** The shape a creation answers with, shared so one race can hold a creation and a decision. */
type Answer = {
  readonly status: number;
  readonly body: {
    readonly record?: {
      readonly id?: string;
      readonly applicationId?: string;
      readonly idNumber?: string;
      readonly status?: string;
    };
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

async function createRecord(token: string, applicationId: string): Promise<Answer> {
  const response = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${token}`)
    .send({ applicationId });

  return { status: response.status, body: response.body as Answer['body'] };
}

/** The administrator's approval of an application the student has already submitted. */
async function approve(token: string, applicationId: string): Promise<Answer> {
  const response = await request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${token}`)
    .send({ decision: 'approve' });

  return { status: response.status, body: response.body as Answer['body'] };
}

/**
 * Draft, two real uploads, the account's verification and the student's own submit, for a student who
 * already exists.
 *
 * The verification comes before the submit because the submit route refuses an account the office has
 * not judged: without it this fixture would get a 403 and no application at all.
 */
async function submittedApplicationOf(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
  await verifyStudent(app, adminToken, student.studentId);
  await submitApplication(app, student.token, draft.id);
  return draft.id;
}

/**
 * {@link submittedApplicationOf}, then approved by a real administrator through the route - the two
 * judgements a first-issue card is cut from, in the order the routes now demand them.
 *
 * The account verdict belongs to {@link submittedApplicationOf}, which cannot submit without it, so an
 * application this fixture hands back as approved always sits on a verified account. A race that wants
 * the account to move must move it itself, from here.
 */
async function approvedApplicationOf(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  const applicationId = await submittedApplicationOf(student, adminToken);
  const decided = await approve(adminToken, applicationId);
  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }
  return applicationId;
}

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

function statusesOf(responses: readonly Answer[]): number[] {
  return responses.map((response) => response.status).sort((a, b) => a - b);
}

/** The answer carrying a status, because which side of the race won is the queue's decision. */
function answerWith(responses: readonly Answer[], status: number): Answer {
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

function codesOf(responses: readonly Answer[]): string[] {
  return responses
    .map((response) => response.body.error?.code)
    .filter((code): code is string => Boolean(code))
    .sort();
}

/** The card an application produced - one application, one card, by `id_records_application_unique`. */
async function cardIdOf(applicationId: string): Promise<string> {
  const row = await testKnex('id_records')
    .where({ application_id: applicationId })
    .select('id')
    .first<{ id: string }>();
  if (!row) throw new Error(`No card for application ${applicationId}.`);
  return row.id;
}

/** The live cards naming one student in the column the partial index is built over. */
async function liveCardsOf(studentId: string): Promise<Row[]> {
  return (await testKnex('id_records')
    .where({ student_id: studentId })
    .whereIn('status', ['pending_print', 'printed', 'ready_for_release', 'released'])) as Row[];
}

describe('two creations for one application', () => {
  it('cuts one card and gives it to both administrators', async () => {
    const { student, adminToken, applicationId } = await scenario();
    const second = await seedAdmin(app);

    // Parked at tier 2, which is where both arrive: no row exists for either of their tier-1
    // statements to lock, so the student row is the mutex that decides.
    const responses = await race(
      await gateRows('students', [student.studentId]),
      [
        () => createRecord(adminToken, applicationId),
        () => createRecord(second.token, applicationId),
      ],
      STUDENT_WAIT,
    );

    // Measured outcome: the loser parked at the student lock, and when it woke the application it
    // was pointed at had moved to `for_printing` - which is not the refusal Phase 5C made it look
    // like. The card that won is the answer both callers wanted, so the loser re-reads it inside its
    // own transaction and returns it. A 409 out of the live-card catch would be the other honest
    // answer; what this pair must never produce is a 500, a 503 or a second row.
    expect(statusesOf(responses)).toEqual([200, 200]);
    expect(responses[0]?.body.record?.id).toBe(responses[1]?.body.record?.id);
    expect(responses[0]?.body.record?.applicationId).toBe(applicationId);

    expect(await countRows('id_records')).toBe(1);
    const card = await rowOf('id_records', String(responses[0]?.body.record?.id));
    expect(card).toMatchObject({
      application_id: applicationId,
      student_id: student.studentId,
      id_number: student.studentNumber,
      issue_type: 'new',
      status: 'pending_print',
    });
    expect(await liveCardsOf(student.studentId)).toHaveLength(1);

    // One card and one application move, both written by the transaction that won the student lock.
    // The loser added nothing: its `already_created` answer is a read, so the application carries one
    // `approved -> for_printing` transition no matter which of the two administrators asked again.
    expect(await rowOf('id_applications', applicationId)).toMatchObject({
      status: 'for_printing',
    });
    expect(
      await countRows('application_status_history', {
        application_id: applicationId,
        to_status: 'for_printing',
      }),
    ).toBe(1);
  });

  it('gives two students their own cards without either waiting on the other', async () => {
    // The other half of the same claim: the queue is per row, not per table. Both creations hold the
    // gate, at different student rows, and both complete.
    const one = await scenario();
    const twoStudent = await registerStudent(app);
    const twoApplication = await approvedApplicationOf(twoStudent, one.adminToken);

    const responses = await race(
      await gateRows('students', [one.student.studentId, twoStudent.studentId]),
      [
        () => createRecord(one.adminToken, one.applicationId),
        () => createRecord(one.adminToken, twoApplication),
      ],
      STUDENT_WAIT,
    );

    expect(statusesOf(responses)).toEqual([200, 200]);
    const pairs: readonly (readonly [string, string])[] = [
      [one.student.studentId, one.applicationId],
      [twoStudent.studentId, twoApplication],
    ];
    for (const [studentId, applicationId] of pairs) {
      expect(await countRows('id_records', { application_id: applicationId })).toBe(1);
      expect(await liveCardsOf(studentId)).toHaveLength(1);
    }

    // Two cards, two owners, and no card carries a number that is not its owner's: the copy of the
    // roster number is taken inside each transaction, from the row that transaction locked.
    const cards = await testKnex('id_records').select('id_number', 'student_id');
    expect(
      cards.map((card) => `${String(card.student_id)}=${String(card.id_number)}`).sort(),
    ).toEqual(
      [
        `${one.student.studentId}=${one.student.studentNumber}`,
        `${twoStudent.studentId}=${twoStudent.studentNumber}`,
      ].sort(),
    );
  });
});

describe('two creations for two applications of one student', () => {
  it('lets the student keep one live card and tells the loser why', async () => {
    const { student, adminToken, applicationId } = await scenario();
    const secondApplication = await approvedApplicationOf(student, adminToken);

    const responses = await race(
      await gateRows('students', [student.studentId]),
      [
        () => createRecord(adminToken, applicationId),
        () => createRecord(adminToken, secondApplication),
      ],
      STUDENT_WAIT,
    );

    // One creation, one refusal. Which application won is the queue's choice, so no id is assumed
    // below; and the refusal is never the raw constraint, which would be a 500. The loser had
    // already taken its unlocked pre-reads when the winner committed, so its insert is what says no:
    // `id_records_one_live_per_student`, mapped by name in the service's catch.
    expect(statusesOf(responses)).toEqual([200, 409]);

    const winner = answerWith(responses, 200);
    const winnerApplicationId = String(winner.body.record?.applicationId);
    expect([applicationId, secondApplication]).toContain(winnerApplicationId);

    expect(await countRows('id_records')).toBe(1);
    expect(await liveCardsOf(student.studentId)).toHaveLength(1);
    expect(await countRows('id_records', { application_id: winnerApplicationId })).toBe(1);

    // The loser's own application is untouched and still cardless, so the office can ask again and
    // get the second half of the answer: the card that now exists, named.
    const loserApplicationId =
      winnerApplicationId === applicationId ? secondApplication : applicationId;
    expect(await rowOf('id_applications', loserApplicationId)).toMatchObject({
      status: 'approved',
    });
    expect(await countRows('id_records', { application_id: loserApplicationId })).toBe(0);

    const retry = await createRecord(adminToken, loserApplicationId);
    expect(retry.status).toBe(409);
    expect(retry.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    // The refusal names the card by the two things printed on it, which is what an office can act
    // on, and the card's uuid stays in the row.
    expect(retry.body.error?.message).toContain(String(winner.body.record?.idNumber));
    expect(retry.body.error?.message).toContain('"pending_print"');
    expect(await countRows('id_records')).toBe(1);
  });
});

describe('a creation and an older writer of the same student', () => {
  it('does not make a submit wait, because the submit never takes the student mutex', async () => {
    // The measured shape of "consistent lock ordering with existing workflows", and it is not the
    // shape this module's repository describes for every writer: the older writers - the student's
    // submit and the administrator's decision - lock only `id_applications`, so a creation's tier-2
    // lock on the student row is not a row they queue at. Two writers that share at most one row
    // cannot cycle, which is the condition the ordering is supposed to hold.
    //
    // So this pair is not fired at one gate. The creation is parked at the student and the submit
    // runs beside it: if the submit ever learns to take the student lock, the call below stops
    // answering 200 in a few milliseconds and starts dying on the 30s `statement_timeout`, and that
    // is the regression worth having a tripwire for.
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const approvedApplication = await approvedApplicationOf(student, admin.token);
    const historyOfApproved = await countRows('application_status_history', {
      application_id: approvedApplication,
    });

    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));

    const gate = await gateRows('students', [student.studentId]);
    try {
      const creation = createRecord(admin.token, approvedApplication);
      await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);

      const submitted = await request(app)
        .post(`${API}/applications/${draft.id}/submit`)
        .set('Authorization', `Bearer ${student.token}`)
        .send();
      expect(submitted.status).toBe(200);

      // Released before the parked request is awaited - see the header.
      await gate.release();
      expect((await creation).status).toBe(200);
    } finally {
      await gate.release();
    }

    // Both writes landed, on two applications of one student, and neither borrowed the other's
    // transaction. Card creation does write a history row now - its own `approved -> for_printing`,
    // the Phase 5C application sync - so the claim is the arithmetic: the approved application gained
    // exactly that one row and none of the submit's, and the submit gained none of the creation's.
    expect(await rowOf('id_applications', draft.id)).toMatchObject({ status: 'submitted' });
    expect(
      await countRows('application_status_history', { application_id: draft.id }),
    ).toBeGreaterThan(0);
    expect(
      await countRows('application_status_history', {
        application_id: approvedApplication,
        to_status: 'for_printing',
      }),
    ).toBe(1);
    expect(
      await countRows('application_status_history', { application_id: approvedApplication }),
    ).toBe(historyOfApproved + 1);

    const card = await rowOf('id_records', await cardIdOf(approvedApplication));
    expect(card).toMatchObject({
      application_id: approvedApplication,
      student_id: student.studentId,
      status: 'pending_print',
    });
    expect(await countRows('id_records')).toBe(1);
  });

  it('refuses a student who asks while an administrator is parked on the lock', async () => {
    // The route's role check answers before the service, and before any row is locked, so a student
    // token never joins the queue an administrator is parked in.
    const { student, adminToken, applicationId } = await scenario();

    const gate = await gateRows('students', [student.studentId]);
    try {
      const adminRequest = createRecord(adminToken, applicationId);
      await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);

      const asStudent = await createRecord(student.token, applicationId);
      expect(asStudent.status).toBe(403);
      expect(asStudent.body.error?.code).toBe('FORBIDDEN');

      // Released before the parked request is awaited - see the header.
      await gate.release();
      expect((await adminRequest).status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await countRows('id_records', { application_id: applicationId })).toBe(1);
  });
});

describe('a first-issue creation and an issuance for one student', () => {
  it('cannot open a window, because the card being replaced is itself a live one', async () => {
    // Tier 1 for both writers. The issuance locks `R_old` before it touches anything else, and a
    // creation for this student would lock the same row in its own tier-1 statement - so the two
    // queue at the same card, in the same order. The moment the creation would like to find, the old
    // card on its way out and no new one yet, is a moment inside one uncommitted transaction.
    const fixture = await issuableBesideFirstIssue();

    const gate = await gateRows('id_records', [fixture.recordId]);
    try {
      const inflight = issueReplacementRequest(app, fixture.adminToken, fixture.requestId);
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      const during = await createRecord(fixture.adminToken, fixture.firstIssueApplicationId);

      // Refused while the issuance was still parked - and refused from the committed state, not by a
      // lock it had to wait for: a released card is a live one, and a live card is what a first-issue
      // creation cannot stand beside. No interleaving of the two writers exists here.
      expect(during.status).toBe(409);
      expect(during.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
      expect(during.body.error?.message).toContain(fixture.student.studentNumber);
      expect(during.body.error?.message).toContain('"released"');
      expect(
        await countRows('id_records', { application_id: fixture.firstIssueApplicationId }),
      ).toBe(0);

      await gate.release();
      const issued = await inflight;
      expect(issued.status).toBe(200);

      // The issuance did all of its own work while the creation was turned away.
      expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'replaced' });
      expect(await countRows('id_records')).toBe(2);
      expect(await liveCardsOf(fixture.studentId)).toHaveLength(1);

      // The same creation, retried now that the replacement is the student's live card, is refused
      // again - by the card issuance made, which is the same rule working on both halves.
      const after = await createRecord(fixture.adminToken, fixture.firstIssueApplicationId);
      expect(after.status).toBe(409);
      expect(after.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
      // The two refusals name the two different cards, which is how an office can tell that the
      // replacement arrived: the card the message quotes is now the printed one, not the released
      // one it superseded.
      expect(after.body.error?.message).toContain('"pending_print"');
      expect(await countRows('id_records')).toBe(2);
    } finally {
      await gate.release();
    }
  });
});

describe('what the locks must not have changed', () => {
  it('answers the eligibility questions before taking any lock', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);

    // The gate holds the very row a creation would stop at, and the pair never stops there: an
    // unapproved application is refused by the pre-read, so the queue behind the gate stays empty.
    // That is also why no gate can race a refusal - which is the claim, measured.
    const gate = await gateRows('students', [student.studentId]);
    try {
      const responses = await Promise.all([
        createRecord(admin.token, draft.id),
        createRecord(admin.token, draft.id),
      ]);
      expect(statusesOf(responses)).toEqual([409, 409]);
      expect(codesOf(responses)).toEqual(['ID_RECORD_NOT_ELIGIBLE', 'ID_RECORD_NOT_ELIGIBLE']);
      expect(await blockedBehind(gate.pid, STUDENT_WAIT)).toEqual([]);

      for (const response of responses) {
        expect(response.body.error?.message).toContain('draft');
      }
    } finally {
      await gate.release();
    }

    expect(await countRows('id_records')).toBe(0);
    expect(await rowOf('id_applications', draft.id)).toMatchObject({ status: 'draft' });
  });

  it('refuses a replacement application however many callers ask at once', async () => {
    // Group 3's writer owns this card, and a pair does not change that. This is the other half of the
    // eligibility check - the type, not the status - and like the draft above it is reached from the
    // pre-read, so neither caller queues and the ledger Stage A opened is counted untouched rather
    // than assumed.
    const fixture = await replacementPair();

    const gate = await gateRows('students', [fixture.studentId]);
    try {
      const responses = await Promise.all([
        createRecord(fixture.adminToken, fixture.newApplicationId),
        createRecord(fixture.adminToken, fixture.newApplicationId),
      ]);
      expect(statusesOf(responses)).toEqual([409, 409]);
      expect(codesOf(responses)).toEqual(['ID_RECORD_NOT_ELIGIBLE', 'ID_RECORD_NOT_ELIGIBLE']);
      expect(await blockedBehind(gate.pid, STUDENT_WAIT)).toEqual([]);

      for (const response of responses) {
        expect(response.body.error?.message).toContain('replacement request');
      }
    } finally {
      await gate.release();
    }

    expect(await countRows('id_records')).toBe(1);
    expect(await countRows('replacement_requests', { status: 'open' })).toBe(1);
  });
});

/** The row the verification route writes, and the row the eligibility gate queues on. */
async function accountIdOf(studentId: string): Promise<string> {
  const row = await testKnex('student_accounts').where({ student_id: studentId }).first('id');
  if (!row) throw new Error(`No account row for student ${studentId}.`);
  return String(row.id);
}

/** The office changing its mind about the student, by the route that is allowed to. */
function revokeVerification(adminToken: string, studentId: string): Promise<Answer> {
  return request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ status: 'disabled' })
    .then((response) => ({ status: response.status, body: response.body as Answer['body'] }));
}

describe('a verification that moves while a creation is queued', () => {
  it('takes the answer from the locked read, when the revocation asked first', async () => {
    // The claim that the gate is inside the transaction at all: the creation's unlocked pre-read
    // says `verified`, and then both callers queue on the one row. The revocation is first in that
    // queue, so by the time the creation is granted its `SELECT … FOR UPDATE`, the student it is
    // about to cut a card for has been turned off - and the locked read, not the pre-read, is what
    // answers. A card here would be the state the task calls "eligibility changing between
    // validation and issuance".
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const applicationId = await approvedApplicationOf(student, admin.token);

    const gate = await gateRows('student_accounts', [await accountIdOf(student.studentId)]);
    try {
      const revoking = revokeVerification(admin.token, student.studentId);
      await waitForBlockedBackends(gate.pid, 1, ACCOUNT_WAIT);

      const creation = createRecord(admin.token, applicationId);
      await waitForBlockedBackends(gate.pid, 2, ACCOUNT_WAIT);

      await gate.release();
      expect((await revoking).status).toBe(200);

      const response = await creation;
      expect(response.status).toBe(409);
      expect(response.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
      expect(response.body.error?.message).toContain('"disabled"');
    } finally {
      await gate.release();
    }

    expect(await countRows('id_records')).toBe(0);
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'approved' });
    expect(await rowOf('student_accounts', await accountIdOf(student.studentId))).toMatchObject({
      status: 'disabled',
    });
  });

  it('finishes the issuance it started, when the creation asked first', async () => {
    // The same queue in the other order, which is the half that keeps the rule honest: the gate is a
    // serialisation point, not a veto over anything that happens while the request is in flight. The
    // creation holds the account to the end of its transaction, so the revocation lands after the
    // card does, and the two writes are ordered rather than interleaved - a card cut while the
    // student was verified, and a login turned off afterwards.
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const applicationId = await approvedApplicationOf(student, admin.token);
    const accountId = await accountIdOf(student.studentId);

    const gate = await gateRows('student_accounts', [accountId]);
    try {
      const creation = createRecord(admin.token, applicationId);
      await waitForBlockedBackends(gate.pid, 1, ACCOUNT_WAIT);

      const revoking = revokeVerification(admin.token, student.studentId);
      await waitForBlockedBackends(gate.pid, 2, ACCOUNT_WAIT);

      await gate.release();

      const response = await creation;
      expect(response.status).toBe(200);
      expect((await revoking).status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await countRows('id_records')).toBe(1);
    expect(await rowOf('id_records', await cardIdOf(applicationId))).toMatchObject({
      application_id: applicationId,
      student_id: student.studentId,
      status: 'pending_print',
    });
    expect(await rowOf('id_applications', applicationId)).toMatchObject({ status: 'for_printing' });
    expect(await rowOf('student_accounts', accountId)).toMatchObject({ status: 'disabled' });
  });
});

/**
 * A student holding a released card whose replacement request is open, with `A_new` still a draft.
 *
 * Stage A produced the ledger, the suspension and the copied documents through its own route, so they
 * are the service's work rather than this file's.
 */
async function replacementPair(): Promise<{
  readonly student: RegisteredStudent;
  readonly studentId: string;
  readonly adminToken: string;
  readonly recordId: string;
  readonly requestId: string;
  readonly newApplicationId: string;
}> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);
  const oldApplicationId = await approvedApplicationOf(student, admin.token);

  // The card Stage A needs is cut by the office's route and then walked into the student's hands, so
  // the ledger, the suspension and the release record are all written by the transactions that own
  // them - `insertIdRecord` is no longer called anywhere in this file.
  const created = await createRecord(admin.token, oldApplicationId);
  if (created.status !== 200) {
    throw new Error(`Card creation failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const recordId = String(created.body.record?.id);
  await advanceCard(app, admin.token, recordId, 'released');

  const opened = await request(app)
    .post(`${API}/replacement-requests`)
    .set('Authorization', `Bearer ${student.token}`)
    .send({ idRecordId: recordId, reasonType: 'lost' });
  if (opened.status !== 200) {
    throw new Error(`Stage A did not open: ${opened.status} ${JSON.stringify(opened.body)}`);
  }

  const body = opened.body as { request?: { id?: string; resultingApplicationId?: string } };

  return {
    student,
    studentId: student.studentId,
    adminToken: admin.token,
    recordId,
    requestId: String(body.request?.id),
    newApplicationId: String(body.request?.resultingApplicationId),
  };
}

/**
 * {@link replacementPair}, with the replacement approved and one ordinary approved application beside
 * it - the only pair that puts this phase's writer and Stage C's in one database at one moment.
 */
async function issuableBesideFirstIssue(): Promise<
  Awaited<ReturnType<typeof replacementPair>> & { firstIssueApplicationId: string }
> {
  const fixture = await replacementPair();

  await submitApplication(app, fixture.student.token, fixture.newApplicationId);
  const decided = await approve(fixture.adminToken, fixture.newApplicationId);
  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  // The student's own second approval, reached the way any other is: the replacement application left
  // the editable slot when it was submitted, so a fresh draft is legal again.
  const firstIssueApplicationId = await approvedApplicationOf(fixture.student, fixture.adminToken);

  return { ...fixture, firstIssueApplicationId };
}
