import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import {
  assertTestDatabaseForLocks,
  blockedBehind,
  type Gate,
  waitForBlockedBackends,
} from '../test-integration/support/lock-gate.js';
import { issueDeviceCredential } from '../src/modules/campus/credentials.js';
import { createCampusRepository } from '../src/modules/campus/repository.js';

/**
 * D2.3 - the heartbeat's data layer, executed by PostgreSQL.
 *
 * `backend/test/campus-gate.test.ts` cannot test any of this, because a `Map` in a test fixture agrees
 * with whatever the test tells it. Four things about a beat are properties of the statement rather than
 * of the code path, and only a real table can be asked about them:
 *
 * - **one row per door, by construction.** The upsert's conflict target is the primary key, so "never a
 *   second row for one reader" is a constraint the write leans on, not a lookup it hopes wins.
 * - **the time is the server's.** `beat(deviceId)` has no parameter for a moment, and the column is
 *   filled by `clock_timestamp()` at the statement. A reader whose clock says 2020 - which, until the
 *   firmware picks a time source, is the expected case - files itself as seen when the school heard it.
 * - **a write that lands out of order cannot rewind it.** `GREATEST` over the row already there is what
 *   keeps `last_seen_at` monotonic when two beats serialize on the same row and the *earlier* one's
 *   `VALUES` are computed first. Two forms of it are run: the quiet one hands the row a time the board
 *   could not have sent and beats again, and the loud one parks a real upsert on a real row lock, lets
 *   the lock holder commit that newer time, and then lets the queued beat go - the interleaving the
 *   merge exists for, made to happen rather than described.
 * - **a beat is not news about a person.** It writes no `campus_events` row and no `campus_devices`
 *   column, so the monitor's idea of a live door never touches the evidence of who walked through it.
 *
 * The read is the other half: a `LEFT JOIN` so that a door which has never beaten is still on the list
 * with `lastSeenAt: null` - the state the office most needs to see - and no `secret_digest` in the
 * column list, since this is the row a browser polls.
 *
 * Like the rest of this project the database is never reset, so every assertion below is about a door
 * this test made by its own id, and never about a count of a table. The `visitors`-style hand-supplied
 * fact here is the row's own timestamp in the monotonic test: the write path deliberately cannot send a
 * time, so the only way to give the merge something older than the row is to set the row directly.
 */

const gate = createCampusRepository(testKnex);

beforeAll(async () => {
  await assertTestDatabaseForLocks();
});

type Door = { readonly id: string; readonly name: string; readonly digest: string };

/**
 * One tag for the whole run, because `campus_devices.name` is unique and this database is never emptied:
 * every door a later run opens still has to fit. Every door in one test shares the tag, which is what
 * leaves its suffix the only thing deciding their order in a name-sorted list.
 */
const RUN = randomUUID().slice(0, 13);

/** A registered reader, provisioned the way the CLI does: the caller keeps the key, the row a digest. */
async function openDoor(suffix: string): Promise<Door> {
  const credential = issueDeviceCredential();
  const name = `hb-${RUN}-${suffix}`;

  const [row] = await testKnex('campus_devices')
    .insert({
      name,
      location: 'Main gate',
      direction: 'in',
      secret_digest: credential.secretDigest,
      dedupe_seconds: 60,
    })
    .returning(['id', 'name']);

  if (!row) throw new Error('The device row came back with nothing in it.');

  return { id: String(row.id), name: String(row.name), digest: credential.secretDigest };
}

/** Every heartbeat row this door has - which is the claim under test, so it is read, not assumed. */
async function beatRows(deviceId: string): Promise<Record<string, unknown>[]> {
  return testKnex('campus_device_heartbeats').where({ device_id: deviceId });
}

async function storedBeat(deviceId: string): Promise<Date> {
  const rows = await beatRows(deviceId);
  if (rows.length !== 1) throw new Error(`Expected one heartbeat row, found ${rows.length}.`);

  return new Date(rows[0]!.last_seen_at as Date);
}

/** The server's own instant, so a claim about "the database's clock" is measured and not assumed. */
async function serverNowMs(): Promise<number> {
  const probe = await testKnex.raw<{ rows: { now: Date }[] }>('SELECT clock_timestamp() AS now');

  return new Date(probe.rows[0]!.now).getTime();
}

async function countEventsFor(deviceId: string): Promise<number> {
  const [row] = await testKnex('campus_events')
    .where({ device_id: deviceId })
    .count<{ count: string }[]>({ count: '*' });

  return Number(row?.count ?? 0);
}

describe('a beat is one row per door, timed by the school', () => {
  it('files a row the first time a reader speaks', async () => {
    const door = await openDoor('first');
    expect(await beatRows(door.id)).toHaveLength(0);

    await gate.beat(door.id);

    const rows = await beatRows(door.id);
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0]!.last_seen_at as Date).getTime()).toBeLessThanOrEqual(
      await serverNowMs(),
    );
  });

  it('replaces its own row on the next beat instead of adding one', async () => {
    const door = await openDoor('repeat');

    await gate.beat(door.id);
    const first = await storedBeat(door.id);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await gate.beat(door.id);

    expect(await beatRows(door.id)).toHaveLength(1);
    expect((await storedBeat(door.id)).getTime()).toBeGreaterThan(first.getTime());
  });

  it('gives each door its own moment, so a busy gate cannot date a quiet one', async () => {
    const entrance = await openDoor('entrance');
    const exit = await openDoor('exit');

    await gate.beat(entrance.id);
    const entranceBeat = await storedBeat(entrance.id);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await gate.beat(exit.id);

    expect(await storedBeat(entrance.id)).toEqual(entranceBeat);
    expect((await storedBeat(exit.id)).getTime()).toBeGreaterThan(entranceBeat.getTime());
  });

  it('takes the time from the database and never from the reader', async () => {
    const door = await openDoor('clock');

    // A row left behind by a beat the office believes was filed years ago: the only way to show the
    // write supplies its own instant is to have an instant on the row to contradict it.
    const ancient = new Date(Date.UTC(2000, 0, 1));
    await testKnex('campus_device_heartbeats').insert({
      device_id: door.id,
      last_seen_at: ancient,
    });

    await gate.beat(door.id);

    const heard = await storedBeat(door.id);
    expect(heard.getTime()).toBeGreaterThan(ancient.getTime());
    expect(Math.abs(heard.getTime() - (await serverNowMs()))).toBeLessThan(60_000);
  });

  it('refuses to move the row backwards when a beat lands out of order', async () => {
    const door = await openDoor('backwards');

    // The state a serialized conflict produces: the row already holds a moment newer than the one the
    // queued statement is carrying. `clock_timestamp()` cannot prevent that ordering; the merge can.
    const ahead = new Date((await serverNowMs()) + 3_600_000);
    await testKnex('campus_device_heartbeats').insert({
      device_id: door.id,
      last_seen_at: ahead,
    });

    await gate.beat(door.id);

    expect(await storedBeat(door.id)).toEqual(ahead);
  });

  it('writes no passage and leaves the register alone', async () => {
    const door = await openDoor('quiet');
    const before = await testKnex('campus_devices').where({ id: door.id }).first();
    expect(await countEventsFor(door.id)).toBe(0);

    await gate.beat(door.id);
    await gate.beat(door.id);

    expect(await countEventsFor(door.id)).toBe(0);
    expect(await testKnex('campus_devices').where({ id: door.id }).first()).toEqual(before);
  });
});

describe('the reader list names every door and the last time it spoke', () => {
  /** The door's row in the status read, by the id this test invented for it. */
  async function statusOf(doorId: string) {
    const rows = await gate.listDeviceStatus();

    return { rows, row: rows.find((device) => device.id === doorId) };
  }

  it('carries a door that has never beaten, with no time beside it', async () => {
    const silent = await openDoor('silent');

    const { row } = await statusOf(silent.id);
    expect(row).toMatchObject({
      id: silent.id,
      name: silent.name,
      direction: 'in',
      location: 'Main gate',
      lastSeenAt: null,
    });
  });

  it('reports the moment the beat filed, not one it calculated', async () => {
    const door = await openDoor('listed');
    await gate.beat(door.id);

    const { row } = await statusOf(door.id);
    expect(row?.lastSeenAt).toEqual(await storedBeat(door.id));
  });

  it('returns every registered door, beaten and silent in one list', async () => {
    // The door that beats is the one whose name sorts *later*. A read ordered on recency would put it
    // at the head of the list, so this shape is what makes the next assertion able to fail.
    const silent = await openDoor('alpha');
    const beaten = await openDoor('omega');
    await gate.beat(beaten.id);

    const { rows } = await statusOf(beaten.id);
    const positions = [silent.id, beaten.id].map((id) => rows.findIndex((d) => d.id === id));

    expect(positions[0]).toBeGreaterThanOrEqual(0);
    expect(positions[1]).toBeGreaterThanOrEqual(0);
    // The order the read commits to: by name, so a screen that refreshes does not shuffle the doors
    // under the person looking for one. Both names carry this run's tag, so only the suffix decides.
    expect(positions[0]).toBeLessThan(positions[1]!);
  });

  it('selects the five columns the panel draws and no digest', async () => {
    const door = await openDoor('digest');
    await gate.beat(door.id);

    const { rows } = await statusOf(door.id);
    const mine = rows.find((device) => device.id === door.id);

    expect(Object.keys(mine ?? {}).sort()).toEqual([
      'direction',
      'id',
      'lastSeenAt',
      'location',
      'name',
    ]);
    expect(JSON.stringify(mine)).not.toContain(door.digest);
    expect(JSON.stringify(rows)).not.toContain(door.digest);
  });
});

/**
 * A rival that owns the beat row and has already decided a newer moment for it, and lets go by
 * committing.
 *
 * `gateRows` parks a transaction on a row with `FOR UPDATE` and releases by rolling back, which is right
 * for a lock that must leave no trace and useless here: the claim under test is that an upsert which
 * queued behind a *committed* newer value does not overwrite it, so the holder has to write the value
 * and stand on it. The `UPDATE` is what takes the row lock, so no `FOR UPDATE` is needed beside it.
 *
 * The harness's own two rules are kept: `release` is idempotent and rolls back unless the caller
 * committed first, and the lock is never held past the pool's 30s `statement_timeout`, because the wait
 * it measures is observed through `pg_blocking_pids` rather than slept on.
 */
async function holdBeatRow(
  deviceId: string,
  at: Date,
): Promise<Gate & { commit(): Promise<void> }> {
  const trx = await testKnex.transaction();
  const probe = await trx.raw<{ rows: { pid: string | number }[] }>(
    'SELECT pg_backend_pid() AS pid',
  );
  await trx('campus_device_heartbeats').where({ device_id: deviceId }).update({ last_seen_at: at });

  let held = true;
  return {
    pid: Number(probe.rows[0]?.pid),
    release: async () => {
      if (!held) return;
      held = false;
      await trx.rollback();
    },
    commit: async () => {
      if (!held) throw new Error('The heartbeat rival has already let go of the row.');
      held = false;
      await trx.commit();
    },
  };
}

describe('a beat that queues behind a rival holding its own row', () => {
  it('cannot move last_seen_at backwards when the rival commits a newer moment', async () => {
    const door = await openDoor('contended');

    // The row has to exist already, or the upsert takes its INSERT branch and never meets the rival.
    await gate.beat(door.id);

    // The rival's instant is deliberately ahead of the wall clock, and it is the one fact in this file
    // the write path did not supply: `beat(deviceId)` carries no timestamp, so the only way to give a
    // locked row a newer value than the queued statement is about to compute is to write it from here.
    // It stands for the second beat's `clock_timestamp()` in the interleaving the merge exists for, and
    // the margin is what lets the assertion below tell the two writes a part: a beat that overran the
    // rival would land about a minute earlier, not later.
    const rival = new Date((await serverNowMs()) + 60_000);
    const holder = await holdBeatRow(door.id, rival);

    let queued: Promise<void> | undefined;
    try {
      queued = gate.beat(door.id);

      // Not a sleep: the harness reads `pg_blocking_pids` until this exact statement is provably parked
      // on the rival, and throws with every backend's state if it never was. Without this step the
      // two writes could simply have run one after the other, and a passing test would mean nothing.
      await waitForBlockedBackends(holder.pid, 1, 'INSERT%campus_device_heartbeats%');

      await holder.commit();
      await queued;
    } finally {
      // Release, then drain. A beat abandoned on a lock would otherwise still be holding one of this
      // pool's three connections - and the row its lock - when the next test asks for either.
      await holder.release();
      await queued?.catch(() => undefined);
    }

    // Nothing of this test's making is left standing on the rival: the same queue the coordination step
    // read is empty again, which is the cleanup claim written as an assertion instead of a promise.
    expect(await blockedBehind(holder.pid, '%')).toEqual([]);

    expect(await beatRows(door.id)).toHaveLength(1);
    expect((await storedBeat(door.id)).getTime()).toBeGreaterThanOrEqual(rival.getTime());
  });
});
