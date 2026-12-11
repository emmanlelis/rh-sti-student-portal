import type { Knex } from 'knex';

import { testKnex } from './db.js';
import { TEST_DATABASE_NAMES } from './test-database-url.js';

/**
 * The harness every concurrency suite shares: park real transactions on real row locks, measure
 * that the application backends queued behind them, and let them go.
 *
 * Stage A, the replacement resolution and the contention mapping all need this, and all of them
 * need it to be honest about the same thing - a race that never happened proves nothing, so the
 * wait is an assertion rather than a sleep. Two rules hold it together:
 *
 * - the gate writes nothing and ends by rolling back, so a released gate leaves no trace behind
 *   but the memory of what it blocked, and releasing twice is harmless. Every caller keeps a
 *   `finally` as a safety net.
 * - the gate is never held past the application's own 30s `statement_timeout`, which is why
 *   `race` releases before it awaits the responses, on the failure path as well as the success
 *   path.
 *
 * The queue, not just the lock: measured on PostgreSQL 16, of two same-row waiters the one that
 * asked second reports the *first waiter* as its blocker, not the gate. So the predicate below is
 * transitive - a backend counts when its blockers lead to the gate through another waiting backend.
 */

export type Gate = {
  readonly pid: number;
  release(): Promise<void>;
};

/**
 * Hold `FOR UPDATE` on these rows of this table until told to let go.
 *
 * One statement, and one transaction, on a connection of the harness's own pool - which is why the
 * suites that use it never gate more rows than the pool can carry alongside the queries that
 * measure the wait.
 */
export async function gateRows(table: string, ids: readonly string[]): Promise<Gate> {
  const trx = await testKnex.transaction();
  const pidProbe = await trx.raw<{ rows: { pid: string | number }[] }>(
    'SELECT pg_backend_pid() AS pid',
  );
  await trx(table)
    .whereIn('id', [...ids])
    .forUpdate()
    .select('id');

  let held = true;
  return {
    pid: Number(pidProbe.rows[0]?.pid),
    release: async () => {
      if (!held) return;
      held = false;
      await trx.rollback();
    },
  };
}

/** Where every other backend of this database is, in the form a failure message can use. */
export async function describeActivity(): Promise<string> {
  const probe = await testKnex.raw<{
    rows: { pid: string | number; state: string | null; wait: string | null; query: string }[];
  }>(
    `SELECT pid, state,
            coalesce(wait_event_type || ':' || wait_event, 'none') AS wait,
            regexp_replace(query, '\\s+', ' ', 'g') AS query
       FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
      ORDER BY pid`,
  );
  return probe.rows
    .map((row) => `${row.pid} ${row.state ?? '?'} ${row.wait} ${row.query.slice(0, 74)}`)
    .join('\n');
}

/**
 * Wait until `expected` backends are queued behind the gate, then hand their process ids back.
 *
 * This is the step that makes everything below worth running, so it is also the step that has to
 * fail: a fixed sleep either loses the race or passes on a pair that never overlapped.
 *
 * `queryPattern` is an `ILIKE` pattern over the waiting statement. Without it a third party's lock
 * wait - another suite's transaction, or a gate that is still draining - would be counted as one
 * of ours.
 */
export async function waitForBlockedBackends(
  pid: number,
  expected: number,
  queryPattern: string,
): Promise<number[]> {
  // Comfortably inside the application's 30s statement_timeout, so a failure reads as "the overlap
  // did not happen" rather than as a wall of cancelled statements.
  const deadline = Date.now() + 10_000;

  for (;;) {
    const waiters = await blockedBehind(pid, queryPattern);
    if (waiters.length >= expected) return waiters;

    if (Date.now() > deadline) {
      throw new Error(
        `Only ${waiters.length} of ${expected} backends reached the gate within 10s, so the requests never overlapped and this test would prove nothing.\n${await describeActivity()}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** One look at the queue: the backends whose blockers lead to `pid`, newest statement matching. */
export async function blockedBehind(pid: number, queryPattern: string): Promise<number[]> {
  const probe = await testKnex.raw<{ rows: { pid: string | number }[] }>(
    `WITH RECURSIVE waits AS (
       SELECT pid AS waiter, holder
         FROM pg_stat_activity a
         CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS holder
        WHERE a.datname = current_database()
     ),
     behind_gate AS (
       SELECT waiter FROM waits WHERE holder = ${pid}
       UNION
       SELECT w.waiter FROM waits w JOIN behind_gate b ON w.holder = b.waiter
     )
     SELECT a.pid
       FROM pg_stat_activity a
      WHERE a.pid IN (SELECT waiter FROM behind_gate)
        AND a.query ILIKE ?
      ORDER BY a.pid`,
    [queryPattern],
  );

  return probe.rows.map((row) => Number(row.pid));
}

/**
 * Fire every request while the gate holds, release, and collect the answers.
 *
 * The release happens before the responses are awaited, and on the failure path too. A gate held
 * while the application waits on it is otherwise opened only by PostgreSQL's own timeout, and a
 * pair abandoned mid-transaction would still be running when the harness truncates for the next
 * test.
 */
export async function race<T>(
  gate: Gate,
  requests: readonly (() => Promise<T>)[],
  queryPattern: string,
): Promise<T[]> {
  const inflight = Promise.all(requests.map((run) => run()));

  let overlap: Error | undefined;
  try {
    await waitForBlockedBackends(gate.pid, requests.length, queryPattern);
  } catch (error) {
    overlap = error instanceof Error ? error : new Error(String(error));
  }

  await gate.release();
  const responses = await inflight;

  if (overlap) {
    throw new Error(
      `${overlap.message}\nOnce released they answered ${JSON.stringify(
        responses.map((response) => (response as unknown as { status?: number }).status ?? 'n/a'),
      )}.`,
    );
  }
  return responses;
}

/** Refuse to hold row locks on anything but one of the two named test databases. */
export async function assertTestDatabaseForLocks(db: Knex = testKnex): Promise<string> {
  const probe = await db.raw<{ rows: { current_database: string }[] }>('SELECT current_database()');
  const name = String(probe.rows[0]?.current_database);
  if (!(TEST_DATABASE_NAMES as readonly string[]).includes(name)) {
    throw new Error(
      `These tests hold row locks open on purpose. Refusing to do that on "${name}"; ` +
        `the only permitted targets are ${TEST_DATABASE_NAMES.join(' and ')}.`,
    );
  }
  return name;
}
