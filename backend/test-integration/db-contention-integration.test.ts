import type { Knex } from 'knex';
import knexFactory from 'knex';
import type { Express } from 'express';
import { beforeAll, describe, expect, it } from 'vitest';

import { env } from '../src/config/env.js';
import { closeKnex } from '../src/db/connection.js';
import { sqlErrorCode, testKnex } from './support/db.js';
import {
  assertTestDatabaseForLocks,
  describeActivity,
  gateRows,
  waitForBlockedBackends,
  type Gate,
} from './support/lock-gate.js';
import { makeLiveApp } from './support/live-app.js';
import {
  createEligibleReplacementFixture,
  withdrawReplacementRequest,
  type EligibleReplacementFixture,
  type ResolutionResponse,
} from './support/replacement-fixture.js';
import { assertTestDatabase } from './support/test-database-url.js';

/**
 * The 503 that means "somebody else was in these rows", produced by PostgreSQL and nothing else.
 *
 * `backend/test/db-contention.test.ts` feeds the error handler a hand-made error with a `code`
 * property and checks the status it answers with. That is the whole of the *mapping*, and it is
 * cheap, but it proves nothing about the harder half of Task 5: that a real `SELECT … FOR UPDATE`
 * under real contention actually raises `55P03` or `40P01` out of the driver, that the SQLSTATE
 * survives the Knex transaction wrapper, and that the aborted statement leaves the ledger alone.
 * This file is that half, run against `rh_sti_id_test`.
 *
 * Two controlled conditions, both of which the harness creates and dismantles:
 *
 * - `55P03` is a lock wait that outlived `lock_timeout`, and the only way to give the *application's*
 *   session one is to set the parameter before that session opens. It is not a statement the app
 *   can be told to run, so the value is set on the database (`ALTER DATABASE … SET lock_timeout`),
 *   which reaches sessions that connect afterwards and only those. The pool is therefore rebuilt
 *   inside `withLockTimeout`, and `RESET` runs in its `finally`, because a leftover `lock_timeout`
 *   would be a landmine under every later suite.
 * - `40P01` needs a wait cycle, and the application cannot be made to build one against itself -
 *   every writer takes `students` before the applications and the applications before the ledger, so
 *   two of them queue rather than cycle. The cycle comes from outside: one session holds the
 *   application row the transaction wants next, and then asks for the student row the transaction
 *   holds. Which of the two PostgreSQL aborts is not a matter of choice - the detector runs on a
 *   timer `deadlock_timeout` after a backend starts waiting, and it cancels the backend whose own
 *   check finds the cycle, whether or not that backend is part of it. So the trap is built in the
 *   order that puts the application's timer first: it is released onto `students`, observed waiting
 *   for the application row, and only then does the holder reach for `students` behind it.
 *
 * The victim is still not promised to anyone, and the first run of this file proved it - a holder
 * that started waiting before the application was released took the deadlock itself, six rounds
 * running, while the application answered 200. So the test does not claim a particular victim per
 * round. It repeats the trap until the application is the one that loses, and it fails with the
 * round-by-round record if that never happens - a claim about the 503 that was never observed is
 * worse than no claim.
 *
 * Neither test trusts a status code alone. Each one proves the wait was real (a measured waiter, or a
 * control request that answers 200 under the same `lock_timeout`), and each one reads the rows back
 * afterwards: the ledger still `open`, `A_old` still suspended, `A_new` still a draft, and no history
 * row that a rolled-back transaction wrote.
 */

let app: Express;

const TARGET = assertTestDatabase(env.DATABASE_URL);

/** The tier 1 lock, which is where both traps park the application. */
const STUDENT_WAIT = '%students%for update%';

const BUSY_MESSAGE = 'The system is busy with another change to these records. Please try again.';

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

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

/** The value a session that connects right now would start with. */
async function lockTimeoutOfNewSession(): Promise<string> {
  const db = knexFactory({
    client: 'pg',
    connection: { connectionString: TARGET },
    pool: { min: 0, max: 1 },
  });
  try {
    const row = await db
      .raw<{ rows: { setting: string }[] }>(
        "SELECT setting FROM pg_settings WHERE name = 'lock_timeout'",
      )
      .then((result) => result.rows[0]);
    return String(row?.setting);
  } finally {
    await db.destroy();
  }
}

/**
 * Set or clear `lock_timeout` on this test database, for the sessions that open after it.
 *
 * The name comes from `current_database()` and is bound as an identifier by Knex, so the statement
 * can only ever aim at the database this suite is already holding locks on - and
 * `assertTestDatabaseForLocks` has already refused anything that does not end in `_test`. The
 * timeout is a literal in the text, both because `ALTER DATABASE … SET` takes no parameter and
 * because this file is the only place that chooses it.
 */
async function setLockTimeout(milliseconds: number | null): Promise<void> {
  const name = await assertTestDatabaseForLocks();
  if (milliseconds === null) {
    await testKnex.raw('ALTER DATABASE ?? RESET lock_timeout', [name]);
    return;
  }

  if (!Number.isInteger(milliseconds) || milliseconds < 100 || milliseconds > 5_000) {
    throw new Error(`Refusing to set lock_timeout to ${String(milliseconds)}.`);
  }
  await testKnex.raw(`ALTER DATABASE ?? SET lock_timeout = '${String(milliseconds)}ms'`, [name]);
}

/** A pool the application has never seen, holding one transaction open on one connection. */
type HeldSession = {
  readonly pid: number;
  readonly db: Knex;
  readonly trx: Knex.Transaction;
  /** Takes the row and keeps it. Resolves as soon as the lock is the session's. */
  lock(table: string, id: string): Promise<void>;
  /** Asks for a row somebody else holds, and reports the SQLSTATE if it never gets it. */
  blocked(table: string, id: string): Promise<string | null>;
  abandon(): Promise<void>;
};

async function openHeldSession(label: string): Promise<HeldSession> {
  const db = knexFactory({
    client: 'pg',
    connection: { connectionString: TARGET, statement_timeout: 30_000 },
    pool: { min: 0, max: 1 },
  });

  let trx: Knex.Transaction | undefined;
  try {
    trx = await db.transaction();
    const probe = await trx.raw<{ rows: { pid: string | number }[] }>(
      'SELECT pg_backend_pid() AS pid',
    );
    const held = trx;
    return {
      pid: Number(probe.rows[0]?.pid),
      db,
      trx: held,
      lock: async (table, id) => {
        await held(table).where({ id }).forUpdate().select('id');
      },
      blocked: (table, id) =>
        held(table)
          .where({ id })
          .forUpdate()
          .select('id')
          .then(() => null)
          .catch((error: unknown) => sqlErrorCode(error) ?? String(error)),
      abandon: async () => {
        // The waiter is granted, or killed, before this runs - a session abandoned mid-lock would
        // leave the next test's TRUNCATE standing behind it.
        await held.rollback().catch(() => undefined);
        await db.destroy();
      },
    };
  } catch (error) {
    await db.destroy();
    throw new Error(`Trap session "${label}" never opened.`, { cause: error });
  }
}

async function opened(): Promise<EligibleReplacementFixture> {
  const fixture = await createEligibleReplacementFixture(app);
  if (fixture.response.status !== 200) {
    throw new Error(`Stage A did not open: ${JSON.stringify(fixture.response)}`);
  }
  return fixture;
}

/** What the transaction had not yet written when the database refused it. */
async function expectNothingResolved(fixture: EligibleReplacementFixture): Promise<void> {
  expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({ status: 'open' });
  expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
    status: 'replacement_requested',
  });
  expect(await rowOf('id_applications', fixture.newApplicationId)).toMatchObject({
    status: 'draft',
  });
  expect(
    await countRows('application_status_history', { application_id: fixture.newApplicationId }),
  ).toBe(0);
  // Scoped to this request's original, because the deadlock loop is allowed to have committed
  // earlier rounds: `resetTestData` runs per test, not per round, and a round the holder lost
  // legitimately restored its own `A_old`. What must be empty is this transaction's write.
  expect(
    await countRows('application_status_history', {
      application_id: fixture.oldApplicationId,
      from_status: 'replacement_requested',
    }),
  ).toBe(0);
}

describe('55P03: the lock wait that outlived lock_timeout', () => {
  /**
   * The application's pool is rebuilt inside, because a `lock_timeout` set after a session opens
   * does nothing to that session. Everything runs in `finally`, including the `RESET`.
   */
  async function underLockTimeout<T>(run: () => Promise<T>): Promise<T> {
    await setLockTimeout(1200);
    try {
      await closeKnex();
      app = makeLiveApp();
      return await run();
    } finally {
      await setLockTimeout(null);
      await closeKnex();
      app = makeLiveApp();
    }
  }

  it('starts the fresh session with the timeout this suite asked for', async () => {
    await setLockTimeout(1200);
    try {
      expect(await lockTimeoutOfNewSession()).toBe('1200');
    } finally {
      await setLockTimeout(null);
    }
    expect(await lockTimeoutOfNewSession()).toBe('0');
  });

  it('answers 503 when the row it locks first is held past the timeout', async () => {
    await underLockTimeout(async () => {
      const fixture = await opened();
      const gate: Gate = await gateRows('students', [fixture.studentId]);

      try {
        const startedAt = Date.now();
        const inflight = withdrawReplacementRequest(app, fixture.student.token, fixture.requestId);

        // The wait is observed, not assumed: the backend is standing on the gate's lock before the
        // timeout takes it away. This is also what rules out any other cause for the 503.
        await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);
        const response = await inflight;

        expect(response.status).toBe(503);
        expect(response.body.error?.code).toBe('DB_CONTENTION');
        expect(response.body.error?.message).toBe(BUSY_MESSAGE);
        // It waited for the lock rather than refusing at once.
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1200);

        await expectNothingResolved(fixture);
        return response;
      } finally {
        await gate.release();
      }
    });
  });

  it('still answers 200 for the same request when nothing is in the way', async () => {
    // The control, and the reason for it: without this, a 503 would be consistent with the mapping
    // firing on any statement that ran under a `lock_timeout`, including one that never waited. A
    // broad mapping is exactly what Task 5 forbids, so the same setting has to leave a normal
    // resolution working.
    await underLockTimeout(async () => {
      const fixture = await opened();

      const response = await withdrawReplacementRequest(
        app,
        fixture.student.token,
        fixture.requestId,
      );

      expect(response.status).toBe(200);
      expect(response.body.request?.status).toBe('withdrawn');
      expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
        status: 'released',
      });
    });
  });

  it('leaves the pool working once the setting is gone', async () => {
    expect(await lockTimeoutOfNewSession()).toBe('0');

    const fixture = await opened();
    const response = await withdrawReplacementRequest(
      app,
      fixture.student.token,
      fixture.requestId,
    );
    expect(response.status).toBe(200);
  });
});

describe('40P01: a wait cycle the application was asked to join', () => {
  /** The tier 2 statement, which is the second place this path can be standing still. */
  const APPLICATION_WAIT = '%id_applications%for update%';

  /** One attempt at the trap, with its own fixture because a lost request may still have resolved. */
  async function trapRound(): Promise<{
    readonly response: ResolutionResponse;
    readonly holderSqlstate: string | null;
    readonly fixture: EligibleReplacementFixture;
  }> {
    const fixture = await opened();

    // The row the transaction asks for after `students`: `decideReplacement` locks the two
    // applications as separate statements in ascending id order, so the first is the one to hold.
    const firstLocked = [fixture.oldApplicationId, fixture.newApplicationId].sort()[0];
    if (!firstLocked) {
      throw new Error(
        'An open replacement request names two applications, and this one named none.',
      );
    }

    const gate: Gate = await gateRows('students', [fixture.studentId]);
    const holder = await openHeldSession('holder');
    let holderWait: Promise<string | null> = Promise.resolve(null);

    try {
      await holder.lock('id_applications', firstLocked);

      const inflight = withdrawReplacementRequest(app, fixture.student.token, fixture.requestId);
      await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);

      // Released before the holder asks for anything, which is the ordering the whole round turns
      // on: the application's next wait - for the row the holder has - has to start, and therefore
      // have its `deadlock_timeout` armed, before the holder's does.
      await gate.release();
      await waitForBlockedBackends(holder.pid, 1, APPLICATION_WAIT);

      // The violation, deliberately: hold the tier 2 row, then reach for the tier 1 row the
      // application has now taken. This is the writer the agreed order exists to make impossible, and
      // the only way to give the application a cycle to be checked for. Asking while the application
      // holds the row and no other waiter queues for it also keeps the holder's own check off the
      // table until its timer says so.
      holderWait = holder.blocked('students', fixture.studentId);

      const response = await inflight;

      return { response, holderSqlstate: await holderWait, fixture };
    } finally {
      await gate.release();
      // Settled before anything is destroyed: an abandoned session would leave the next test's
      // TRUNCATE queued behind a lock nobody intends to release.
      await holderWait.catch(() => undefined);
      await holder.abandon();
    }
  }

  it('maps a real deadlock onto the same 503, and rolls the transaction back', async () => {
    // No `lock_timeout` anywhere in this round: with the parameter at zero, the only SQLSTATE the
    // handler turns into 503 is the one the deadlock detector raises. Asserted rather than assumed,
    // because the file above just changed that setting.
    expect(await lockTimeoutOfNewSession()).toBe('0');

    const rounds: string[] = [];
    let won: Awaited<ReturnType<typeof trapRound>> | undefined;

    // Which backend the detector picks is not ours to choose, so the loop is the honest form of the
    // claim: the trap is set until the application is the one that loses.
    for (let attempt = 0; attempt < 6 && !won; attempt += 1) {
      const round = await trapRound();
      rounds.push(
        `round ${String(attempt + 1)}: application ${String(round.response.status)} ${
          round.response.body.error?.code ?? '-'
        }, holder ${round.holderSqlstate ?? 'granted'}`,
      );
      if (round.response.status === 503) won = round;
    }

    if (!won) {
      throw new Error(
        `No round gave the application the deadlock. ${rounds.join('\n')}\n${await describeActivity()}`,
      );
    }

    expect(won.response.body.error?.code).toBe('DB_CONTENTION');
    expect(won.response.body.error?.message).toBe(BUSY_MESSAGE);
    await expectNothingResolved(won.fixture);

    // Transient, which is the whole argument for 503 rather than 409: the same request, asked again
    // once the cycle is dismantled, is answered by the transaction it was pushed out of.
    const retry = await withdrawReplacementRequest(
      app,
      won.fixture.student.token,
      won.fixture.requestId,
    );
    expect(retry.status).toBe(200);
    expect(retry.body.request?.status).toBe('withdrawn');
    expect(await rowOf('id_applications', won.fixture.oldApplicationId)).toMatchObject({
      status: 'released',
    });
    expect(await countRows('replacement_requests', { status: 'open' })).toBe(0);
  });
});
