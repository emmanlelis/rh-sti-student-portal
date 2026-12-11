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
import { submitApplication } from './support/replacement-fixture.js';
import {
  assertTestDatabaseForLocks,
  blockedBehind,
  gateRows,
  race,
  waitForBlockedBackends,
} from './support/lock-gate.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Group 2's print attempt with two callers in the air at once, on PostgreSQL.
 *
 * `printing-integration.test.ts` shows what one attempt leaves behind and what the table refuses on
 * its own. The questions only a pair can answer are about the window in front of the INSERT:
 *
 * - whether the attempt number is counted under a lock that actually serialises. Two callers who
 *   both read "the highest attempt so far is 1" would both write 2, and
 *   `id_print_events_attempt_unique` would answer one of them with a raw `23505` - which the service
 *   maps to a 500 integrity alarm, because a collision there means a writer that did not take the
 *   card lock. Neither of those is the expected outcome of a fair race: the card lock is supposed to
 *   make the second caller count 2 and commit quietly. So this suite asserts `[200, 200]` and two
 *   distinct numbers, and a 500 or a 503 fails loudly instead of reading as a pass.
 * - whether the transaction really is the card lock and the log row and nothing else. That is a
 *   ruling, not just a style: an office at a printer should not queue behind a review of the
 *   application the card was cut from, and a writer that locks fewer rows cannot cycle with one that
 *   locks more. Both halves are measured here - a print that completes while its own application is
 *   gated, and a creation that parks on the same gate.
 * - whether the one lock a print does take but does not ask for - the key share its foreign key
 *   wants on the administrator's `users` row - is taken last and never inverted.
 *
 * The gate is a row the harness itself takes `FOR UPDATE` on and then rolls back, so it writes
 * nothing and production code never sees it. As in the Stage A and Group 4 suites, the overlap is
 * measured rather than slept on: `race` waits for the backends to appear in `pg_stat_activity`
 * behind the gate and fails if they never do. The two rules that file states still hold here - a
 * gate is released before its own responses are awaited, because a request parked for the full 30s
 * `statement_timeout` answers 500 and not the thing under test; and a gate is released in a
 * `finally`, because an open one is still holding the row when the harness truncates.
 *
 * One of the waits below is a different object from the others, and the third test says why: a
 * foreign-key check does not queue for the parent row's tuple lock, it waits for the transaction
 * that holds it, so `pg_stat_activity` reports `Lock:transactionid` rather than a tuple wait. The
 * harness still finds the blocker, so nothing here needs its own predicate - what changes is the
 * statement being waited on, which is the log `INSERT` and not a `SELECT ... FOR UPDATE`.
 *
 * Every state is earned: registration, the two uploads, the submit, the approval and the card
 * itself all come from routes, so a card reaches `pending_print` because the office cut it. Nothing
 * in this file supplies a status by hand.
 */

let app: Express;

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

/** Tier 1, and the only row a print attempt locks on purpose. */
const CARD_WAIT = '%id_records%for update%';

/** Tier 3, where a first-issue creation arrives and where a review decision parks. */
const APPLICATION_WAIT = '%id_applications%for update%';

/** The statement that asks the table for the next attempt number. */
const EVENT_INSERT_WAIT = '%insert into%id_print_events%';

type Row = Record<string, unknown>;

type Answer = {
  readonly status: number;
  readonly body: {
    readonly record?: {
      readonly id?: string;
      readonly status?: string;
      readonly applicationId?: string;
    };
    readonly event?: { readonly id?: string; readonly attempt?: number; readonly result?: string };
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

async function attemptsOf(recordId: string): Promise<number[]> {
  const rows = await testKnex('id_print_events')
    .where({ id_record_id: recordId })
    .select('attempt')
    .orderBy('attempt', 'asc');
  return rows.map((row) => Number(row.attempt));
}

async function printRecord(token: string, recordId: string, body: Record<string, unknown>) {
  const response = await request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

  return { status: response.status, body: response.body as Answer['body'] };
}

async function createRecord(token: string, applicationId: string): Promise<Answer> {
  const response = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${token}`)
    .send({ applicationId });

  return { status: response.status, body: response.body as Answer['body'] };
}

/**
 * Draft, two real uploads, a verified account, the student's submit and an administrator's approval.
 *
 * The verification is the step a print fixture used to skip, and it now comes first: an approval is
 * the review queue's verdict on the application, but the submit itself refuses an account the office
 * has not judged - so without it there is no submitted application, and no card to race the printer
 * over.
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

/** A student, an administrator, one approved application and the card cut from it. */
async function scenario(): Promise<{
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
  expect((await rowOf('id_records', recordId)).status).toBe('pending_print');

  return { student, adminId: admin.id, adminToken: admin.token, applicationId, recordId };
}

function statusesOf(responses: readonly Answer[]): number[] {
  return responses.map((response) => response.status).sort((a, b) => a - b);
}

describe('two attempts at one card', () => {
  it('numbers them 1 and 2, moves the card once, and gives both callers a success', async () => {
    const { adminToken, recordId } = await scenario();
    const second = await seedAdmin(app);

    // Both callers arrive at tier 1 on the same row, which is the whole design: the next attempt
    // number is counted after that lock and before the INSERT, so the second one counts the first
    // one's row rather than colliding with it.
    const responses = await race(
      await gateRows('id_records', [recordId]),
      [
        () => printRecord(adminToken, recordId, { result: 'printed_ok' }),
        () => printRecord(second.token, recordId, { result: 'printed_ok' }),
      ],
      CARD_WAIT,
    );

    // Neither answer is a 500, which is what a lost attempt-number race would have produced, and
    // neither is a 503, which is what a deadlock would have produced.
    expect(statusesOf(responses)).toEqual([200, 200]);
    expect(responses.map((response) => response.body.event?.attempt).sort()).toEqual([1, 2]);
    expect(new Set(responses.map((response) => response.body.event?.id)).size).toBe(2);

    expect(await attemptsOf(recordId)).toEqual([1, 2]);
    expect(await countRows('id_print_events')).toBe(2);

    // Both callers agree on one end state, whichever of them the queue let through first: the card
    // is printed. That only one of the two wrote it is the claim `printing-integration.test.ts`
    // measures with timestamps, on a pair that runs in a known order; here the order is not known,
    // so the agreement is what this race can honestly assert.
    expect((await rowOf('id_records', recordId)).status).toBe('printed');
  });

  it('records a failure and a success in either order, with two numbers', async () => {
    const { adminToken, recordId } = await scenario();
    const second = await seedAdmin(app);

    const responses = await race(
      await gateRows('id_records', [recordId]),
      [
        () =>
          printRecord(adminToken, recordId, {
            result: 'printed_failed',
            note: 'Sheet slipped in the feeder.',
          }),
        () => printRecord(second.token, recordId, { result: 'printed_ok' }),
      ],
      CARD_WAIT,
    );

    expect(statusesOf(responses)).toEqual([200, 200]);
    expect(responses.map((response) => response.body.event?.result).sort()).toEqual([
      'printed_failed',
      'printed_ok',
    ]);
    expect(await attemptsOf(recordId)).toEqual([1, 2]);

    // The card ends printed whichever order the queue chose, because a failure never moves it and
    // the success moves it exactly once.
    expect((await rowOf('id_records', recordId)).status).toBe('printed');
  });
});

describe('the lock footprint of a print attempt', () => {
  it('prints while its own application is locked by somebody else', async () => {
    // The ruling, measured: the print transaction is the card lock and the log write, so it never
    // queues at `id_applications`. Were it to grow an application lock, the call below would sit on
    // the gate until PostgreSQL cancelled it at 30s and answer 500 rather than 200.
    const { adminToken, applicationId, recordId } = await scenario();

    const gate = await gateRows('id_applications', [applicationId]);
    try {
      const printed = await printRecord(adminToken, recordId, { result: 'printed_ok' });
      expect(printed.status).toBe(200);
      expect(printed.body.event).toMatchObject({ attempt: 1, result: 'printed_ok' });

      // The queue agrees: nothing of ours ever stood behind that gate.
      expect(await blockedBehind(gate.pid, APPLICATION_WAIT)).toEqual([]);
      expect((await rowOf('id_records', recordId)).status).toBe('printed');
      expect((await rowOf('id_applications', applicationId)).status).toBe('for_printing');
    } finally {
      await gate.release();
    }

    expect(await countRows('id_print_events', { id_record_id: recordId })).toBe(1);
  });

  it('shares one gate with a creation that does lock the application', async () => {
    // The control for the test above, in the same shape: a first-issue creation writes the
    // application, so it walks to tier 3 and parks on the very row a print ignored. One gate, two
    // writers, one queue - which is the difference between the two transactions, measured rather
    // than asserted from a code reading.
    const first = await scenario();
    const secondStudent = await registerStudent(app);
    const secondApplication = await approvedApplicationOf(secondStudent, first.adminToken);

    const gate = await gateRows('id_applications', [first.applicationId, secondApplication]);
    try {
      const printed = await printRecord(first.adminToken, first.recordId, { result: 'printed_ok' });
      expect(printed.status).toBe(200);
      expect(await blockedBehind(gate.pid, APPLICATION_WAIT)).toEqual([]);

      const inflight = createRecord(first.adminToken, secondApplication);
      await waitForBlockedBackends(gate.pid, 1, APPLICATION_WAIT);

      // Released before the parked request is awaited - see the header.
      await gate.release();
      const created = await inflight;
      expect(created.status).toBe(200);
      expect(created.body.record?.applicationId).toBe(secondApplication);
    } finally {
      await gate.release();
    }

    expect((await rowOf('id_applications', secondApplication)).status).toBe('for_printing');
    expect(await countRows('id_print_events', { id_record_id: first.recordId })).toBe(1);
  });

  it('waits on one card and not on the other, because the sequences are per card', async () => {
    const juan = await scenario();
    const maria = await scenario();

    const gate = await gateRows('id_records', [juan.recordId]);
    try {
      const parked = printRecord(juan.adminToken, juan.recordId, { result: 'printed_ok' });
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      // Maria's print is not the same row, so it is not the same queue: it answers while Juan's
      // attempt has not even been counted yet, and its number is 1 because Juan's log is not hers.
      const during = await printRecord(maria.adminToken, maria.recordId, { result: 'printed_ok' });
      expect(during.status).toBe(200);
      expect(during.body.event?.attempt).toBe(1);
      expect(await attemptsOf(maria.recordId)).toEqual([1]);
      expect(await attemptsOf(juan.recordId)).toEqual([]);

      await gate.release();
      expect((await parked).status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await attemptsOf(juan.recordId)).toEqual([1]);
    expect((await rowOf('id_records', juan.recordId)).status).toBe('printed');
  });

  it('asks a key share on the administrator last, and never an application row', async () => {
    // The one lock this transaction takes without asking for it: `performed_by` is a foreign key, so
    // the INSERT key-shares the person's row. It is the same share the review history's insert
    // already takes, it arrives after the card lock rather than before it, and it is the last
    // statement in the transaction - which is what keeps a print from ever holding two rows at once
    // in an order that could cycle with a writer that starts at `users`.
    //
    // Worth measuring rather than reading off the schema, because the wait is not the shape the
    // other tests here expect: `pg_stat_activity` reports `Lock:transactionid`, since a key share
    // does not queue for the parent row's tuple lock but asks the transaction holding it to finish.
    // The queue predicate still finds the blocker, so the harness needs no special case - but the
    // statement under contention is the log INSERT, not a `SELECT ... FOR UPDATE`, which is why this
    // test waits on `EVENT_INSERT_WAIT` and not on a lock pattern.
    const { adminId, adminToken, recordId } = await scenario();

    const gate = await gateRows('users', [adminId]);
    try {
      const inflight = printRecord(adminToken, recordId, { result: 'printed_ok' });
      await waitForBlockedBackends(gate.pid, 1, EVENT_INSERT_WAIT);

      // The card is already locked by this transaction - and, for a first success, already written.
      // What is missing is the log row, so the attempt is not recorded and the answer is not given.
      expect(await countRows('id_print_events', { id_record_id: recordId })).toBe(0);
      expect((await rowOf('id_records', recordId)).status).toBe('pending_print');

      await gate.release();
      const printed = await inflight;
      expect(printed.status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await attemptsOf(recordId)).toEqual([1]);
    expect((await rowOf('id_records', recordId)).status).toBe('printed');
  });
});

describe('a print and a creation for one student', () => {
  it('refuses the creation from its pre-read, so the pair never shares the card queue', async () => {
    // Both writers would stop at the card: the creation's tier 1 locks every card naming this
    // student, which is the row the print is standing on, so the ordering they disagree about does
    // not exist and a `40P01` is not available to this pair.
    //
    // What is measurable, and is the thing an office actually experiences, is that the creation never
    // joins the queue at all. Its live-card question is answered by an unlocked read in front of the
    // transaction (`repository.findLiveByStudent`), and the card it reads is committed - the gate is
    // parked on it, not holding it open. So the second administrator gets the specific refusal in
    // milliseconds while the first one's print attempt waits, and the pair proves the guard order
    // from the direction a `race` cannot: a request that should not queue is proven by
    // `blockedBehind` naming only the print.
    const { student, adminToken, recordId } = await scenario();
    const nextApplication = await approvedApplicationOf(student, adminToken);

    const gate = await gateRows('id_records', [recordId]);
    try {
      const inflight = printRecord(adminToken, recordId, { result: 'printed_ok' });
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      const refused = await createRecord(adminToken, nextApplication);
      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
      expect(refused.body.error?.message).toContain(student.studentNumber);

      // The queue is one deep. The print is the only request still in the air, so the single waiter
      // is it - and the creation, which has already answered, is not in the queue.
      expect(await blockedBehind(gate.pid, CARD_WAIT)).toHaveLength(1);

      // Released before the parked request is awaited - see the header.
      await gate.release();
      const printed = await inflight;
      expect(printed.status).toBe(200);
    } finally {
      await gate.release();
    }

    // The print recorded its attempt against the card that was already there; the refusal wrote
    // nothing, so the student's one card is the one the scenario earned and the second application
    // is still the verdict the reviewer gave it. Asking again after the attempt landed gives the same
    // answer, because the card moved to `printed` - still live, still the reason.
    expect(await countRows('id_records')).toBe(1);
    expect(await countRows('id_print_events', { id_record_id: recordId })).toBe(1);
    expect(await attemptsOf(recordId)).toEqual([1]);
    expect((await rowOf('id_records', recordId)).status).toBe('printed');
    expect((await rowOf('id_applications', nextApplication)).status).toBe('approved');

    const retry = await createRecord(adminToken, nextApplication);
    expect(retry.status).toBe(409);
    expect(retry.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(await countRows('id_records')).toBe(1);
  });
});
