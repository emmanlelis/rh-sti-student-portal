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
import { submitApplication } from './support/replacement-fixture.js';
import { assertTestDatabase } from './support/test-database-url.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * Group 5D's readiness call, with two callers in the air at once, on PostgreSQL.
 *
 * `ready-for-release-integration.test.ts` says what one call writes and what it refuses. Four
 * questions only a pair can answer are about the window in front of those writes:
 *
 * - whether two offices clicking the same card produce one transition or two. Both callers stop at
 *   tier 1 on the same row, and the second one's answer comes from reading the row the first one
 *   already moved - so the expected outcome of a fair race is two identical 200s and exactly one
 *   ledger line, and a `40P01` or a second history row fails loudly rather than reading as a pass.
 * - whether the transaction really is the card, the one application, and the ledger line. The
 *   footprint decides who may queue behind whom, and it is a ruling rather than a style: an office
 *   holding a printed card up should not have to wait for a print attempt on somebody else's card,
 *   and readiness must not be the reason a printer goes quiet. Both halves are measured - a print
 *   that completes while a readiness call is parked, and a readiness call that parks on a row a
 *   print never asks for.
 * - whether the card lock and the application lock are taken in the ladder's order. Readiness is the
 *   first writer that locks an existing `id_records` row and then walks up to `id_applications`, so
 *   it is the first chance this system has to invert against something that starts at the
 *   application. The pairs that could - printing, and a first-issue creation for the same student -
 *   are the ones raced here.
 * - whether one lost wait becomes a 503. Readiness preserves the `DB_CONTENTION` vocabulary, so the
 *   503 is produced by a real lock wait on a real row and the pair is then read back unchanged.
 *
 * The gate is a row the harness itself takes `FOR UPDATE` on and then rolls back, so it writes
 * nothing and production code never sees it. As in the Stage A, Group 4 and 5C suites, the overlap is
 * measured rather than slept on: `race` waits for the backends to appear in `pg_stat_activity`
 * behind the gate and fails if they never do. The two rules that file states still hold here - a
 * gate is released before its own responses are awaited, because a request parked for the full 30s
 * `statement_timeout` answers 500 and not the thing under test; and a gate is released in a
 * `finally`, because an open one is still holding the row when the harness truncates.
 *
 * Nothing is supplied here that the routes do not write. Every card reaches `printed`, and every
 * application reaches `for_printing`, through registration, two uploads, a submit, an approval, a
 * creation and a successful print - so when two callers race over a card, the state they are racing
 * over is the state the office itself got there.
 */

let app: Express;

const TARGET = assertTestDatabase(env.DATABASE_URL);

/** Tier 1, and the only row a print attempt locks. */
const CARD_WAIT = '%id_records%for update%';

/** Tier 3, where a readiness call arrives after the card and where a creation parks. */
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

async function rowOf(table: string, id: string): Promise<Row> {
  const row = await testKnex(table).where({ id }).first();
  if (!row) throw new Error(`No ${table} row ${id}.`);
  return row as Row;
}

async function countRows(table: string, where: Record<string, unknown> = {}): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

/** The transitions that made this application ready - the count a race is being judged on. */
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

function markReady(token: string, recordId: string): Promise<Answer> {
  return request(app)
    .post(`${API}/id-records/${recordId}/ready-for-release`)
    .set('Authorization', `Bearer ${token}`)
    .then((response) => ({ status: response.status, body: response.body as Answer['body'] }));
}

function printRecord(
  token: string,
  recordId: string,
  body: Record<string, unknown>,
): Promise<Answer> {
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

/**
 * Draft, two real uploads, the account's verification, the student's submit, and an administrator's
 * approval - by route.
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

/**
 * A student, an administrator, and a card that has been through the machine.
 *
 * The print is the route's own, so the card is at `printed` with one successful attempt behind it -
 * the state readiness accepts on the evidence rather than on the word, and the state every race
 * below starts from.
 */
async function printedCard(): Promise<{
  readonly student: RegisteredStudent;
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

  return { student, adminToken: admin.token, applicationId, recordId };
}

function statusesOf(responses: readonly Answer[]): number[] {
  return responses.map((response) => response.status).sort((a, b) => a - b);
}

describe('two offices at one card', () => {
  it('both hear yes, and the card becomes ready exactly once', async () => {
    const desk = await printedCard();
    const second = await seedAdmin(app);

    // Both callers arrive at tier 1 on the same row, which is the whole design: the second one reads
    // `ready_for_release` from the row the first one committed, takes its `already_ready` branch, and
    // writes nothing. Neither answer is a 500, which is what a lost write would have produced, and
    // neither is a 503, which is what a cycle would have produced.
    const responses = await race(
      await gateRows('id_records', [desk.recordId]),
      [
        () => markReady(desk.adminToken, desk.recordId),
        () => markReady(second.token, desk.recordId),
      ],
      CARD_WAIT,
    );

    expect(statusesOf(responses)).toEqual([200, 200]);
    expect(responses.map((response) => response.body.record?.status)).toEqual([
      'ready_for_release',
      'ready_for_release',
    ]);
    // The same pair of rows, described twice: the no-op is not a second opinion about the
    // application either, so both callers hand back the identical object.
    expect(responses[1]!.body).toEqual(responses[0]!.body);

    expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe('ready_for_release');

    // The claim a `race` exists for: one transition, one line of the ledger, whichever caller got
    // there first. A second row would mean two transactions both believed they were the move.
    expect(await readyLines(desk.applicationId)).toHaveLength(1);
    expect(await countRows('application_status_history', { to_status: 'ready_for_release' })).toBe(
      1,
    );
    // Readiness is not a print, and two of them are not two passes: the log still holds only the
    // attempt the scenario earned.
    expect(await attemptsOf(desk.recordId)).toEqual([1]);
  });

  it('waits on one card and not on the other, because each pair is its own queue', async () => {
    const juan = await printedCard();
    const maria = await printedCard();

    const gate = await gateRows('id_records', [juan.recordId]);
    try {
      const parked = markReady(juan.adminToken, juan.recordId);
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      // Maria's card is not the same row, so her office does not queue: the readiness lands while
      // Juan's has not even reached the application lock, and it writes only Juan's own pair.
      const during = await markReady(maria.adminToken, maria.recordId);
      expect(during.status).toBe(200);
      expect((await rowOf('id_records', maria.recordId)).status).toBe('ready_for_release');
      expect((await rowOf('id_applications', maria.applicationId)).status).toBe(
        'ready_for_release',
      );
      expect(await readyLines(maria.applicationId)).toHaveLength(1);
      expect(await readyLines(juan.applicationId)).toHaveLength(0);

      await gate.release();
      expect((await parked).status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await readyLines(juan.applicationId)).toHaveLength(1);
    expect(await countRows('id_records', { status: 'ready_for_release' })).toBe(2);
  });
});

describe('the lock footprint of a readiness call', () => {
  it('parks on the application a print never asks for', async () => {
    // The difference between the two transactions, measured on one gate. Juan's readiness holds his
    // card and waits at tier 3; Maria's print runs against the same two application rows and never
    // queues for them, so it answers while Juan is still standing there. Were readiness to grow a
    // student lock, or were printing to grow an application one, this pair stops working.
    const juan = await printedCard();
    const maria = await printedCard();

    const gate = await gateRows('id_applications', [juan.applicationId, maria.applicationId]);
    try {
      const inflight = markReady(juan.adminToken, juan.recordId);
      await waitForBlockedBackends(gate.pid, 1, APPLICATION_WAIT);

      const printed = await printRecord(maria.adminToken, maria.recordId, { result: 'printed_ok' });
      expect(printed.status).toBe(200);
      expect(printed.body.event?.attempt).toBe(2);
      expect((await rowOf('id_records', maria.recordId)).status).toBe('printed');

      // The queue is one deep, and the one in it is Juan's readiness, not the print that just ran.
      expect(await blockedBehind(gate.pid, APPLICATION_WAIT)).toHaveLength(1);

      await gate.release();
      const ready = await inflight;
      expect(ready.status).toBe(200);
    } finally {
      await gate.release();
    }

    expect((await rowOf('id_records', juan.recordId)).status).toBe('ready_for_release');
    expect(await readyLines(juan.applicationId)).toHaveLength(1);
    expect(await readyLines(maria.applicationId)).toHaveLength(0);
    expect(await attemptsOf(maria.recordId)).toEqual([1, 2]);
  });

  it('shares a card queue with a print attempt, and the pair ends ready either way', async () => {
    // Both writers start at the same row, so they cannot cycle, and the outcome does not depend on
    // which of them the queue let through first: a pass at the printer never moves a card backwards,
    // and readiness moves a `printed` card forward. Either order ends with the card ready, the
    // application ready, two attempts in the log and one line in the ledger.
    const desk = await printedCard();
    const second = await seedAdmin(app);

    const responses = await race(
      await gateRows('id_records', [desk.recordId]),
      [
        () => markReady(desk.adminToken, desk.recordId),
        () => printRecord(second.token, desk.recordId, { result: 'printed_ok' }),
      ],
      CARD_WAIT,
    );

    expect(statusesOf(responses)).toEqual([200, 200]);
    expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');
    expect((await rowOf('id_applications', desk.applicationId)).status).toBe('ready_for_release');
    expect(await attemptsOf(desk.recordId)).toEqual([1, 2]);
    expect(await readyLines(desk.applicationId)).toHaveLength(1);
  });

  it('holds the card a creation would have to read, and the creation does not queue for it', async () => {
    // The pair with the opposite lock order on paper: a first-issue creation walks
    // `students -> id_applications -> id_records`, readiness walks `id_records -> id_applications`.
    // On this data the inversion is not reachable, and the reason is measurable rather than lucky -
    // the creation answers its live-card question from an unlocked read in front of the transaction,
    // so it refuses in milliseconds while a readiness call is parked on the very card that makes the
    // student ineligible.
    const desk = await printedCard();
    const nextApplication = await approvedApplicationOf(desk.student, desk.adminToken);

    const gate = await gateRows('id_records', [desk.recordId]);
    try {
      const inflight = markReady(desk.adminToken, desk.recordId);
      await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);

      const refused = await createRecord(desk.adminToken, nextApplication);
      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');

      // One waiter, and it is the readiness call: the creation never joined the queue it was refused
      // from, which is what a request that should not park looks like.
      expect(await blockedBehind(gate.pid, CARD_WAIT)).toHaveLength(1);

      await gate.release();
      const ready = await inflight;
      expect(ready.status).toBe(200);
    } finally {
      await gate.release();
    }

    expect(await countRows('id_records')).toBe(1);
    expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');
    expect((await rowOf('id_applications', nextApplication)).status).toBe('approved');

    // The same refusal after the readiness committed, from the row as it now is - the card moved out
    // of `printed` and stayed live, and `ready_for_release` is one of the four statuses the partial
    // unique index counts.
    const after = await createRecord(desk.adminToken, nextApplication);
    expect(after.status).toBe(409);
    expect(after.body.error?.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(await countRows('id_records')).toBe(1);
  });
});

describe('a readiness call that loses the wait', () => {
  /**
   * Set `lock_timeout` on this test database, rebuild the application's pool, and undo both.
   *
   * A value set after a session opens does nothing to that session, which is why the pool is
   * rebuilt inside. The name comes from `current_database()` and is bound as an identifier, so the
   * statement can only aim at the database this suite is already holding locks on - and
   * `assertTestDatabaseForLocks` has already refused anything that does not end in `_test`. This is
   * the same trap `db-contention-integration.test.ts` sets for a replacement withdrawal, kept local
   * so this file can be read on its own.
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

  it('answers 503 and leaves the pair exactly as it was found', async () => {
    await underLockTimeout(async () => {
      const desk = await printedCard();
      const before = {
        card: await rowOf('id_records', desk.recordId),
        application: await rowOf('id_applications', desk.applicationId),
      };

      // Parked on the application, which is the lock readiness takes second: the card is already its
      // own by the time the wait begins, so the timeout kills a transaction holding one row of the
      // pair and nothing else.
      const gate = await gateRows('id_applications', [desk.applicationId]);
      try {
        const startedAt = Date.now();
        const inflight = markReady(desk.adminToken, desk.recordId);
        await waitForBlockedBackends(gate.pid, 1, APPLICATION_WAIT);

        const refused = await inflight;
        expect(refused.status).toBe(503);
        expect(refused.body.error?.code).toBe('DB_CONTENTION');
        // It waited for the lock rather than refusing at once, which is what makes this a contention
        // answer rather than some other 5xx.
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1200);

        const card = await rowOf('id_records', desk.recordId);
        const application = await rowOf('id_applications', desk.applicationId);
        expect(card).toEqual(before.card);
        expect(application).toEqual(before.application);
        expect(await readyLines(desk.applicationId)).toHaveLength(0);
      } finally {
        await gate.release();
      }

      // The same call, with the row it wanted free: the 503 was about the wait, not about the card.
      const ready = await markReady(desk.adminToken, desk.recordId);
      expect(ready.status).toBe(200);
      expect((await rowOf('id_records', desk.recordId)).status).toBe('ready_for_release');
      expect((await rowOf('id_applications', desk.applicationId)).status).toBe('ready_for_release');
    });
  });

  it('leaves the pool working once the setting is gone', async () => {
    const desk = await printedCard();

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

    const ready = await markReady(desk.adminToken, desk.recordId);
    expect(ready.status).toBe(200);
    expect(await readyLines(desk.applicationId)).toHaveLength(1);
  });
});
