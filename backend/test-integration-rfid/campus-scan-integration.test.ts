import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import {
  API,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  verifyStudent,
  type RegisteredStudent,
} from '../test-integration/support/live-app.js';
import {
  assertTestDatabaseForLocks,
  race,
  type Gate,
} from '../test-integration/support/lock-gate.js';
import { issueDeviceCredential } from '../src/modules/campus/credentials.js';
import { DEVICE_ID_HEADER, DEVICE_KEY_HEADER } from '../src/modules/campus/routes.js';
import { jpegBuffer } from '../test/support/image-fixtures.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';
import { expectConstraint, expectRefusal } from './support/rfid-db.js';

/**
 * CM-6 - the gate's data layer, executed by PostgreSQL.
 *
 * `backend/test/campus-gate.test.ts` proves what the service decides. This file proves the four things
 * an in-memory fake cannot model at all, because each is a property of the transaction rather than of the
 * code path:
 *
 * - **the time is the server's.** `occurred_at` comes from `transaction_timestamp()`, so a reader that
 *   believes it is 2020 gets its passage stamped with the school's clock anyway.
 * - **one tap is one transaction.** The card is read under `FOR SHARE` inside the transaction that writes
 *   the event, so a scan queues behind the office's own writer instead of answering from plastic that was
 *   mid-way through being switched off. The queue is measured, not assumed: the test parks a `FOR UPDATE`
 *   on the card row, confirms the application's backend is waiting on it in `pg_stat_activity`, and only
 *   then lets it go.
 * - **the window is read from the ledger.** The fake keeps a list of the taps it served; the gate asks
 *   `campus_events`. A passage written by any other hand still swallows the second tap.
 * - **the refusals belong to PostgreSQL.** The ledger is append-only, refuses a `duplicate` row, refuses
 *   to be truncated while it holds a passage, and lets a visitor's deletion blank the reference while the
 *   record of the visit stays.
 *
 * Like the rest of this project the database is never reset, so every assertion is about a row this test
 * made - by its own device id and its own UID - and never about a count of the table. The three taps a
 * test writes are the three newest rows at the moment it reads them back, because this project runs one
 * file at a time and one test at a time inside it.
 *
 * One fact is supplied by hand rather than earned through a route: the `visitors` row. This phase ships no
 * visitor desk, so the book has no writer in the API, and the brief asks for the model to be prepared
 * rather than for the screen. The device row is inserted rather than provisioned because the command needs
 * a terminal; the digest it stores comes from the same `issueDeviceCredential()` the command prints its
 * key from, so a tap that opens the door proves the firmware's bytes and the column's agree.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();
  await assertTestDatabaseForLocks();
});

type Office = { id: string; email: string; token: string };
type Door = {
  readonly id: string;
  readonly name: string;
  readonly secret: string;
  readonly digest: string;
  readonly direction: 'in' | 'out';
};

async function office(): Promise<Office> {
  return seedAdmin(app, await nextEmail('registrar'));
}

async function learner(admin: Office): Promise<RegisteredStudent> {
  const student = await registerStudent(app, {
    email: await nextEmail('gate'),
    studentNumber: await nextStudentNumber(),
  });
  await verifyStudent(app, admin.token, student.studentId);
  return student;
}

async function register(admin: Office, uid: string, visitorPass = false): Promise<string> {
  const response = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send(visitorPass ? { uid, visitorPass: true } : { uid });

  expect(response.status).toBe(201);
  return response.body.card.id as string;
}

/** Register and hand over - the credential a student walks to a door with. */
async function wornCard(
  admin: Office,
  student: RegisteredStudent,
): Promise<{ uid: string; cardId: string }> {
  const uid = nextUid();
  const cardId = await register(admin, uid);
  const assigned = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ studentNumber: student.studentNumber, uid });

  expect(assigned.status).toBe(201);
  return { uid, cardId };
}

async function openDoor(
  seed: { direction?: 'in' | 'out'; dedupeSeconds?: number } = {},
): Promise<Door> {
  const credential = issueDeviceCredential();
  const name = `gate-${randomUUID()}`;

  const [row] = await testKnex('campus_devices')
    .insert({
      name,
      location: 'Main gate',
      direction: seed.direction ?? 'in',
      secret_digest: credential.secretDigest,
      dedupe_seconds: seed.dedupeSeconds ?? 60,
    })
    .returning(['id', 'direction', 'secret_digest']);

  if (!row) throw new Error('The device row came back with nothing in it.');

  return {
    id: String(row.id),
    name,
    secret: credential.secret,
    digest: String(row.secret_digest),
    direction: String(row.direction) as Door['direction'],
  };
}

function tap(door: Door, uid: string, body: Record<string, unknown> = { uid }) {
  return request(app)
    .post(`${API}/campus/scans`)
    .set(DEVICE_ID_HEADER, door.id)
    .set(DEVICE_KEY_HEADER, door.secret)
    .send(body);
}

/** The passages this door reported for this card, oldest first. */
async function ledger(deviceId: string, uid: string): Promise<Record<string, unknown>[]> {
  return testKnex('campus_events')
    .where({ device_id: deviceId, uid_normalized: uid })
    .orderBy('occurred_at', 'asc')
    .select('*');
}

async function feed(admin: Office, query: Record<string, string> = {}) {
  return request(app)
    .get(`${API}/campus/events`)
    .query({ limit: '200', ...query })
    .set('Authorization', `Bearer ${admin.token}`);
}

/** The number the screen shows, which is how a feed row is traced back to the tap that made it. */
function displayUid(uid: string): string {
  return (uid.match(/.{2}/gu) ?? []).join('-').toUpperCase();
}

/** A booked visit, written straight to the book because this phase has no desk to write it through. */
async function bookPass(values: {
  cardId: string;
  adminId: string;
  from?: Date;
  until: Date;
}): Promise<string> {
  const [row] = await testKnex('visitors')
    .insert({
      full_name: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfid_card_id: values.cardId,
      valid_from: values.from ?? new Date(Date.now() - 60_000),
      valid_until: values.until,
      issued_by: values.adminId,
      issued_by_role: 'admin',
    })
    .returning('id');

  return String(row?.id);
}

const SIX_HOURS = 6 * 3_600_000;

/**
 * The desk ends a visit the only way the book now allows: the state, the moment and the whole
 * attribution in one statement. A fixture that wrote `status` alone would be refused by
 * `reject_visitor_pass_write`, which is precisely why the rule lives in the database.
 */
async function closePass(values: {
  visitorId: string;
  adminId: string;
  status: 'returned' | 'revoked';
}): Promise<void> {
  await testKnex('visitors').where({ id: values.visitorId }).update({
    status: values.status,
    closed_at: new Date(),
    closed_by: values.adminId,
    closed_by_role: 'admin',
  });
}

describe('a door registered in the table', () => {
  it('answers with its own direction and writes the passage the office reads', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor({ direction: 'in' });

    const response = await tap(door, card.uid, {
      uid: card.uid,
      // A reader that believes it knows the hour, or which way the person went, is answered by the row.
      direction: 'out',
      occurredAt: '2020-01-01T00:00:00.000Z',
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outcome: 'accepted',
      direction: 'in',
      directionLabel: 'IN',
      recorded: true,
      holder: { kind: 'student', name: 'Juan Dela Cruz', number: student.studentNumber },
    });

    const [event] = await ledger(door.id, card.uid);
    expect(event).toMatchObject({
      device_id: door.id,
      direction: 'in',
      outcome: 'accepted',
      refusal: null,
      uid_normalized: card.uid,
      card_id: card.cardId,
      holder_kind: 'student',
      student_id: student.studentId,
      visitor_id: null,
    });

    const stamped = new Date(String(event?.occurred_at));
    const clock = await testKnex.raw<{ rows: { t: Date }[] }>('SELECT now() AS t');
    const serverNow = Date.parse(String(clock.rows[0]?.t));

    // The reader claimed 2020 and a direction of its own; the row carries neither.
    expect(stamped.getFullYear()).toBeGreaterThan(2020);
    expect(Math.abs(stamped.getTime() - serverNow)).toBeLessThan(60_000);
  });

  it('copies the direction the door carried at the moment of the tap', async () => {
    const admin = await office();
    const first = await learner(admin);
    const second = await learner(admin);
    const before = await wornCard(admin, first);
    const after = await wornCard(admin, second);
    const door = await openDoor({ direction: 'in' });

    expect((await tap(door, before.uid)).body.direction).toBe('in');

    await testKnex('campus_devices').where({ id: door.id }).update({ direction: 'out' });

    expect((await tap(door, after.uid)).body.direction).toBe('out');
    expect((await ledger(door.id, before.uid))[0]).toMatchObject({ direction: 'in' });
    expect((await ledger(door.id, after.uid))[0]).toMatchObject({ direction: 'out' });
  });

  it('refuses a key that is not the one its digest holds, and writes nothing', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor();

    const refused = await request(app)
      .post(`${API}/campus/scans`)
      .set(DEVICE_ID_HEADER, door.id)
      .set(DEVICE_KEY_HEADER, issueDeviceCredential().secret)
      .send({ uid: card.uid });

    expect(refused.status).toBe(401);
    expect(refused.body.error.code).toBe('CAMPUS_DEVICE_UNAUTHORIZED');
    expect(await ledger(door.id, card.uid)).toEqual([]);
  });

  it('answers a device id that is not a uuid with a refusal, not a driver error', async () => {
    const door = await openDoor();

    // The column is `uuid`, so a firmware file that says `entrance` would reach PostgreSQL as 22P02 and
    // answer a door that only mistyped its own config with a 500. The shape check is what stands between.
    const response = await request(app)
      .post(`${API}/campus/scans`)
      .set(DEVICE_ID_HEADER, 'entrance')
      .set(DEVICE_KEY_HEADER, door.secret)
      .send({ uid: nextUid() });

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('CAMPUS_DEVICE_UNAUTHORIZED');
  });

  it('keeps the key and its digest out of both answers', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor();

    const scan = await tap(door, card.uid);
    const events = await feed(admin);

    expect(scan.status).toBe(200);
    expect(events.status).toBe(200);
    for (const body of [scan.body, events.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(door.secret);
      expect(text).not.toContain(door.digest);
      expect(text).not.toMatch(/secret/iu);
    }
  });
});

describe('the tap that arrives while the office is writing', () => {
  it('queues behind the switch and answers the plastic it waited for', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor();

    const trx = await testKnex.transaction();
    const probe = await trx.raw<{ rows: { pid: string | number }[] }>(
      'SELECT pg_backend_pid() AS pid',
    );
    let released = false;

    // A gate that lets go by committing rather than rolling back: the retirement has to be in the
    // database the tap reads once it wins the row, or the answer proves only that the tap woke up.
    const gate: Gate = {
      pid: Number(probe.rows[0]?.pid),
      release: async () => {
        if (released) return;
        released = true;
        await trx.commit();
      },
    };

    try {
      // The register's own write: the card row locked, then switched off inside the same transaction.
      await trx('rfid_cards').where({ id: card.cardId }).forUpdate().select('id');
      await trx('rfid_cards').where({ id: card.cardId }).update({ stock_status: 'disabled' });

      // `race` fires the tap, measures that it is parked on the gate before it is released, and refuses
      // the test when the overlap never happened.
      const [response] = await race(gate, [async () => tap(door, card.uid)], '%for share%');

      if (!response) throw new Error('The gate released a tap that never answered.');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ outcome: 'rejected', refusal: 'card_inactive' });
      expect(await ledger(door.id, card.uid)).toMatchObject([
        { outcome: 'rejected', refusal: 'card_inactive' },
      ]);
    } finally {
      await gate.release();
    }
  });
});

describe('the same card twice', () => {
  it('answers a replay from the row the first tap wrote, and keeps one row', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor();

    const first = await tap(door, card.uid);
    const second = await tap(door, card.uid);

    expect(first.body.recorded).toBe(true);
    expect(second.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'duplicate',
      recorded: false,
    });
    expect(second.body.occurredAt).toBe(first.body.occurredAt);
    expect(await ledger(door.id, card.uid)).toHaveLength(1);
  });

  it('swallows a replay it never saw itself make', async () => {
    // The window is a query against the ledger, not a note this process kept: a passage written by
    // another backend, or by a reader retrying after a response it never got, counts exactly the same.
    const door = await openDoor();
    const uid = nextUid();
    const stampedAt = new Date(Date.now() - 5_000);

    await testKnex('campus_events').insert({
      occurred_at: stampedAt,
      device_id: door.id,
      direction: 'in',
      outcome: 'rejected',
      refusal: 'unknown_card',
      uid_normalized: uid,
      card_id: null,
      holder_kind: null,
    });

    const response = await tap(door, uid);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ refusal: 'duplicate', recorded: false });
    expect(Date.parse(response.body.occurredAt as string)).toBe(stampedAt.getTime());
    expect(await ledger(door.id, uid)).toHaveLength(1);
  });

  it('holds the window the door was given, and no longer', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor({ dedupeSeconds: 1 });

    expect((await tap(door, card.uid)).body.recorded).toBe(true);
    expect((await tap(door, card.uid)).body.refusal).toBe('duplicate');

    await new Promise((resolve) => setTimeout(resolve, 1_600));

    expect((await tap(door, card.uid)).body.recorded).toBe(true);
    expect(await ledger(door.id, card.uid)).toHaveLength(2);
  });
});

describe('the ledger as PostgreSQL holds it', () => {
  it('refuses an edit, a delete and a truncate of the passage it already recorded', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor();
    await tap(door, card.uid);

    const rows = await ledger(door.id, card.uid);
    expect(rows).toHaveLength(1);
    const id = String(rows[0]?.id);

    await expectRefusal(
      () => testKnex('campus_events').where({ id }).update({ outcome: 'rejected' }),
      '23514',
      'campus_events is append-only; UPDATE is not allowed',
    );
    await expectRefusal(
      () => testKnex('campus_events').where({ id }).del(),
      '23514',
      'campus_events is append-only; DELETE is not allowed',
    );
    await expectRefusal(
      () => testKnex.raw('TRUNCATE campus_events'),
      '23514',
      'cannot be truncated',
    );

    expect(await ledger(door.id, card.uid)).toHaveLength(1);
  });

  it('will not hold a passage the door threw away', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor();

    await expectConstraint(
      () =>
        testKnex('campus_events').insert({
          occurred_at: new Date(),
          device_id: door.id,
          direction: 'in',
          outcome: 'rejected',
          refusal: 'duplicate',
          uid_normalized: card.uid,
          card_id: card.cardId,
        }),
      'campus_events_duplicate_not_recorded',
    );
  });

  it('keeps the passage when the book loses the visit', async () => {
    const admin = await office();
    const passUid = nextUid();
    const cardId = await register(admin, passUid, true);
    const visitorId = await bookPass({
      cardId,
      adminId: admin.id,
      until: new Date(Date.now() + SIX_HOURS),
    });
    const door = await openDoor();

    await tap(door, passUid);
    await testKnex('visitors').where({ id: visitorId }).del();

    // The blanking is a referential action - a trigger running on the deletion's behalf - which is the
    // one write the append-only guard is written to let through: the visit left the book, and the gate
    // still says the passage happened.
    expect(await ledger(door.id, passUid)).toMatchObject([
      { outcome: 'accepted', holder_kind: 'visitor', visitor_id: null },
    ]);
  });
});

describe('the visitor pass in the book', () => {
  it('opens the gate for a visit inside its window', async () => {
    const admin = await office();
    const passUid = nextUid();
    const cardId = await register(admin, passUid, true);
    const visitorId = await bookPass({
      cardId,
      adminId: admin.id,
      until: new Date(Date.now() + SIX_HOURS),
    });
    const door = await openDoor();

    const response = await tap(door, passUid);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outcome: 'accepted',
      message: 'Visitor in: Tres Ocampo.',
      holder: { kind: 'visitor', name: 'Tres Ocampo', number: null },
    });
    expect(await ledger(door.id, passUid)).toMatchObject([
      { holder_kind: 'visitor', visitor_id: visitorId, student_id: null, card_id: cardId },
    ]);
  });

  it('refuses the pass the moment its window closes', async () => {
    const admin = await office();
    const passUid = nextUid();
    const cardId = await register(admin, passUid, true);
    await bookPass({
      cardId,
      adminId: admin.id,
      from: new Date(Date.now() - 7_200_000),
      until: new Date(Date.now() - 60_000),
    });
    const door = await openDoor();

    expect((await tap(door, passUid)).body).toMatchObject({
      outcome: 'rejected',
      refusal: 'pass_expired',
    });

    // The card is still named - the register knows this plastic - but nobody is claimed by the passage.
    expect(await ledger(door.id, passUid)).toMatchObject([
      { refusal: 'pass_expired', card_id: cardId, holder_kind: null },
    ]);
  });

  it('refuses shelf plastic that carries a pass status and no booking', async () => {
    const admin = await office();
    const passUid = nextUid();
    await register(admin, passUid, true);
    const door = await openDoor();

    expect((await tap(door, passUid)).body.refusal).toBe('no_holder');
  });

  it('refuses a pass the desk closed inside its own window', async () => {
    const admin = await office();
    const passUid = nextUid();
    const cardId = await register(admin, passUid, true);
    const visitorId = await bookPass({
      cardId,
      adminId: admin.id,
      until: new Date(Date.now() + SIX_HOURS),
    });
    const door = await openDoor();

    expect((await tap(door, passUid)).body.outcome).toBe('accepted');

    await closePass({ visitorId, adminId: admin.id, status: 'returned' });

    const refusal = await tap(await openDoor({ direction: 'out' }), passUid);

    expect(refusal.body).toMatchObject({ outcome: 'rejected', refusal: 'pass_closed' });
    expect(refusal.body.message).not.toBe('This visitor pass has expired.');

    // The visit is still the passage's own reason: the row that closed the pass is not the row the
    // gate named, because a refusal claims nobody (`campus_events_accepted_has_holder`).
    expect(await ledger(door.id, passUid)).toMatchObject([
      { outcome: 'accepted', holder_kind: 'visitor', visitor_id: visitorId },
    ]);
  });

  it('gives returned plastic to the next visitor and opens for them', async () => {
    const admin = await office();
    const passUid = nextUid();
    const cardId = await register(admin, passUid, true);
    const handed = await bookPass({
      cardId,
      adminId: admin.id,
      from: new Date(Date.now() - 3 * 86_400_000),
      until: new Date(Date.now() - 2 * 86_400_000),
    });

    await closePass({ visitorId: handed, adminId: admin.id, status: 'returned' });

    // `visitors_one_active_per_card` is what lets the same plastic go out again at all, and the newest
    // booking is the one the gate answers for - the closed row behind it is history, not a veto.
    await testKnex('visitors')
      .insert({
        full_name: 'Perla Santos',
        host: 'Campus Director',
        purpose: 'Meeting',
        rfid_card_id: cardId,
        valid_from: new Date(Date.now() - 60_000),
        valid_until: new Date(Date.now() + SIX_HOURS),
        issued_by: admin.id,
        issued_by_role: 'admin',
      })
      .returning('id');

    const door = await openDoor();
    const response = await tap(door, passUid);

    expect(response.body).toMatchObject({
      outcome: 'accepted',
      message: 'Visitor in: Perla Santos.',
      holder: { kind: 'visitor', name: 'Perla Santos' },
    });
  });
});

describe('the feed the monitor polls', () => {
  it('reads newest first, names the holder the joins reach, and answers its filter', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const entrance = await openDoor({ direction: 'in' });
    const exit = await openDoor({ direction: 'out' });
    const passUid = nextUid();
    const passCardId = await register(admin, passUid, true);
    await bookPass({
      cardId: passCardId,
      adminId: admin.id,
      until: new Date(Date.now() + 3_600_000),
    });

    await tap(entrance, card.uid);
    await tap(exit, card.uid);
    await tap(entrance, passUid);

    const events = await feed(admin);
    expect(events.status).toBe(200);

    const items = events.body.items as Record<string, unknown>[];
    const times = items.map((item) => Date.parse(String(item.occurredAt)));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(typeof events.body.latestAt).toBe('string');

    expect(items.slice(0, 3).map((item) => item.uidDisplay)).toEqual([
      displayUid(passUid),
      displayUid(card.uid),
      displayUid(card.uid),
    ]);

    expect(items[0]).toMatchObject({
      direction: 'in',
      holderKind: 'visitor',
      holderLabel: 'Visitor',
      // The name a visitor row carries comes out of the student-name expression's failure: the join
      // reaches no roster row, `concat_ws` returns the empty string rather than null, and only the
      // `NULLIF` lets the book's own name answer. Without it the monitor shows a visitor with no name.
      holderName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      studentNumber: null,
      hasPhotograph: false,
      photoStudentId: null,
    });
    expect(items[1]).toMatchObject({
      direction: 'out',
      directionLabel: 'OUT',
      deviceName: exit.name,
      deviceLocation: 'Main gate',
      holderKind: 'student',
      holderName: 'Juan Dela Cruz',
      studentNumber: student.studentNumber,
      refusal: null,
    });

    const leaving = await feed(admin, { direction: 'out' });
    expect((leaving.body.items as { direction: string }[]).length).toBeGreaterThan(0);
    expect(
      (leaving.body.items as { direction: string }[]).every((item) => item.direction === 'out'),
    ).toBe(true);

    const booked = await feed(admin, { holderKind: 'visitor' });
    const rows = booked.body.items as { id: string; uidDisplay: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((item) => item.uidDisplay)).toContain(displayUid(passUid));

    // The filter is checked against the column it narrows rather than the field it renders, because on
    // this database the two legitimately differ: a visit deleted from the book keeps its `holder_kind`
    // tag with a blanked reference, and then names nobody. `toEvent` maps that to `holderKind: null`,
    // which an `.every()` over the items would read as a broken filter.
    const tags = await testKnex('campus_events')
      .whereIn(
        'id',
        rows.map((item) => item.id),
      )
      .pluck('holder_kind');

    expect(new Set(tags)).toEqual(new Set(['visitor']));
  });

  it('offers the picture the roster row holds, and none before it exists', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const entrance = await openDoor({ direction: 'in' });

    await tap(entrance, card.uid);
    expect((await feed(admin)).body.items[0]).toMatchObject({
      hasPhotograph: false,
      photoStudentId: null,
    });

    const upload = await request(app)
      .post(`${API}/students/${student.studentId}/profile-photo`)
      .set('Authorization', `Bearer ${student.token}`)
      .attach('file', jpegBuffer(180, 240), {
        filename: 'portrait.jpg',
        contentType: 'image/jpeg',
      });

    expect(upload.status).toBe(200);

    // A second door rather than a second tap: the same card twice at one reader is the same passage.
    const exit = await openDoor({ direction: 'out' });
    await tap(exit, card.uid);

    expect((await feed(admin)).body.items[0]).toMatchObject({
      uidDisplay: displayUid(card.uid),
      direction: 'out',
      holderKind: 'student',
      studentNumber: student.studentNumber,
      hasPhotograph: true,
      photoStudentId: student.studentId,
    });
  });

  it('caps the page at the limit it was given', async () => {
    const admin = await office();
    const door = await openDoor();
    const uid = nextUid();

    await testKnex('campus_events').insert(
      [0, 1, 2].map((index) => ({
        occurred_at: new Date(Date.now() - index * 60_000),
        device_id: door.id,
        direction: 'in',
        outcome: 'rejected',
        refusal: 'unknown_card',
        uid_normalized: uid,
        card_id: null,
      })),
    );

    const events = await request(app)
      .get(`${API}/campus/events`)
      .query({ limit: '2' })
      .set('Authorization', `Bearer ${admin.token}`);

    expect(events.status).toBe(200);
    expect(events.body.items).toHaveLength(2);
  });
});

/**
 * The gate log, asked of the ledger PostgreSQL actually holds.
 *
 * `backend/test/campus-gate.test.ts` decides what the service does with a question. This decides what the
 * question costs against a real table, for the four parts of the read only SQL has:
 *
 * - **the escaped `ILIKE`.** A search box is not a way to ask for everybody: a wildcard that survives into
 *   the pattern widens a name search to the whole ledger, and the sheet then prints strangers' passages
 *   under the name at its top.
 * - **`concat_ws` over real NULLs.** Two learners sharing a surname is why the sheet is one page per
 *   person, and a learner with no middle name is why the name is joined and trimmed rather than
 *   concatenated.
 * - **the day boundaries,** `>= since` and `< until` against `timestamptz`, measured with rows written at a
 *   local midnight and at the last millisecond before the next one.
 * - **the ceiling,** which is read one row past so the sheet can say "there were earlier ones" without a
 *   second query.
 *
 * The database keeps every row from every run, so no test below counts the table or a name it invented:
 * each draws a UID no earlier run tapped, searches for that, and confines its assertions to its own rows.
 * Where a surname is the thing under test, the surname is drawn fresh too.
 */

type LogItem = {
  id: string;
  occurredAt: string;
  holderId: string | null;
  holderKind: string | null;
  holderName: string | null;
  studentNumber: string | null;
  uidDisplay: string;
  direction: string;
  outcome: string;
  refusalMessage: string | null;
  course: string | null;
  yearLevel: string | null;
};

function gateLog(admin: Office, query: Record<string, string>) {
  return request(app)
    .get(`${API}/campus/timeline`)
    .query(query)
    .set('Authorization', `Bearer ${admin.token}`);
}

function logged(response: { body: { items: LogItem[] } }): LogItem[] {
  return response.body.items;
}

/** A learner the office handed a card, named for this run rather than for every run before it. */
async function learnerNamed(admin: Office, given: string, family: string) {
  const student = await registerStudent(app, {
    email: await nextEmail('gate'),
    studentNumber: await nextStudentNumber(),
    firstName: given,
    lastName: family,
  });
  await verifyStudent(app, admin.token, student.studentId);
  const card = await wornCard(admin, student);

  return { ...student, uid: card.uid };
}

function familyForRun(): string {
  return `Villanueva-${randomUUID().slice(0, 8)}`;
}

/**
 * A passage written by hand at a moment of the test's choosing.
 *
 * A tap cannot reach these instants - `occurred_at` is the server's clock and the server's clock is now -
 * so a window that has to be measured across a midnight is filled by the same insert the feed's ceiling
 * test uses. The card is nobody's and the tap was refused, which is the one shape that needs no holder
 * row behind it.
 */
async function recordPassage(door: Door, uid: string, at: Date): Promise<void> {
  await testKnex('campus_events').insert({
    occurred_at: at,
    device_id: door.id,
    direction: door.direction,
    outcome: 'rejected',
    refusal: 'unknown_card',
    uid_normalized: uid,
    card_id: null,
  });
}

/** The local calendar day the sheet would print for a passage. */
function localDay(iso: string): string {
  const at = new Date(iso);
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `${at.getFullYear()}-${month}-${day}`;
}

describe('the gate log out of the ledger', () => {
  it('reads what the office typed as text, never as a way to ask for everybody', async () => {
    const admin = await office();
    const student = await learnerNamed(admin, 'Juan', 'Dela Cruz');
    const door = await openDoor({ direction: 'in' });
    await tap(door, student.uid);

    // Run past the escaping and each of these reaches the tap above: `uan%` matches "Juan", `dela cr_z`
    // matches "Dela Cruz" with any letter in the gap, and the last two match every row in the building.
    // Escaped, they ask for a name that carries a percent sign or an underscore, and nobody's does.
    for (const term of ['uan%', 'dela cr_z', '%', '_']) {
      const wild = await gateLog(admin, { q: term });

      expect(wild.status, term).toBe(200);
      expect(logged(wild), term).toEqual([]);
    }
  });

  it('separates two learners who answer to one surname', async () => {
    const admin = await office();
    const family = familyForRun();
    const one = await learnerNamed(admin, 'Jhoan', family);
    const other = await learnerNamed(admin, 'John', family);
    const door = await openDoor({ direction: 'in' });

    await tap(door, one.uid);
    await tap(door, other.uid);

    const shared = await gateLog(admin, { q: family });
    expect(shared.status).toBe(200);
    expect(new Set(logged(shared).map((item) => item.holderId))).toEqual(
      new Set([one.studentId, other.studentId]),
    );
    expect(
      logged(shared)
        .map((item) => item.holderName)
        .sort(),
    ).toEqual([`Jhoan ${family}`, `John ${family}`].sort());

    // `ILIKE`, so the caps the office left on the caps-lock travel the same distance as the name.
    const caps = await gateLog(admin, { q: family.toUpperCase() });
    expect(
      logged(caps)
        .map((item) => item.holderId)
        .sort(),
    ).toEqual(
      logged(shared)
        .map((item) => item.holderId)
        .sort(),
    );

    // And the name is matched as the whole joined string the sheet prints, which is what keeps the two
    // pages apart: a column-by-column match would let "John" answer for both of them.
    const oneOnly = await gateLog(admin, { q: `jhoan ${family}` });
    expect(logged(oneOnly).map((item) => item.holderId)).toEqual([one.studentId]);
    expect(logged(oneOnly)[0]).toMatchObject({
      uidDisplay: displayUid(one.uid),
      direction: 'in',
      outcome: 'accepted',
    });
  });

  it('prints a name with no middle name as one name, not a name and a gap', async () => {
    const admin = await office();
    const family = familyForRun();
    const ana = await learnerNamed(admin, 'Ana', family);
    const door = await openDoor({ direction: 'out' });
    await tap(door, ana.uid);

    const joined = await gateLog(admin, { q: `Ana ${family}` });

    expect(logged(joined)).toHaveLength(1);
    // Sign-up sent no middle name, so the column is NULL and `concat_ws` skips it while `btrim` takes the
    // slack. A plain `||` would have made the roster's name "Ana  <family>" - two spaces, which is not the
    // string the office reads off the screen and therefore not the string a search for it finds.
    expect(logged(joined)[0]).toMatchObject({
      holderName: `Ana ${family}`,
      holderKind: 'student',
      studentNumber: ana.studentNumber,
      direction: 'out',
      outcome: 'accepted',
      refusalMessage: null,
    });
  });

  it('keeps the refused tap, names nobody behind it, and knows its plastic in any spelling', async () => {
    const admin = await office();
    const door = await openDoor({ direction: 'in' });
    const stranger = nextUid();

    expect((await tap(door, stranger)).status).toBe(200);

    const found = await gateLog(admin, { q: stranger });
    expect(logged(found)).toHaveLength(1);
    expect(logged(found)[0]).toMatchObject({
      outcome: 'rejected',
      refusalMessage: 'This card is not in the register.',
      holderId: null,
      holderKind: null,
      holderName: null,
      studentNumber: null,
      course: null,
      yearLevel: null,
      uidDisplay: displayUid(stranger),
    });

    // The equality is against `uid_normalized`, so the term is canonicalised on the way in and the same
    // plastic answers however the reader, the label or the office's notes spelled it.
    for (const spelling of [stranger.toLowerCase(), displayUid(stranger)]) {
      const again = await gateLog(admin, { q: spelling });

      expect(again.status, spelling).toBe(200);
      expect(
        logged(again).map((item) => item.id),
        spelling,
      ).toEqual(logged(found).map((item) => item.id));
    }
  });

  it('reaches the visit the front desk booked by the name in the book', async () => {
    const admin = await office();
    const uid = nextUid();
    const cardId = await register(admin, uid, true);
    await bookPass({ cardId, adminId: admin.id, until: new Date(Date.now() + SIX_HOURS) });
    const door = await openDoor({ direction: 'in' });
    await tap(door, uid);

    const booked = await gateLog(admin, { q: 'Tres Ocampo' });
    const mine = logged(booked).filter((item) => item.uidDisplay === displayUid(uid));

    // The visitor branch of the OR group, and the only name a pass carries: without `visitors.full_name`
    // in the search, a log for a person who signed in at the desk answers with nothing.
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      holderKind: 'visitor',
      holderName: 'Tres Ocampo',
      outcome: 'accepted',
      course: null,
      yearLevel: null,
    });
  });

  it('counts a day whole, from its own midnight to the midnight after it', async () => {
    const admin = await office();
    const door = await openDoor({ direction: 'in' });
    const uid = nextUid();

    await recordPassage(door, uid, new Date(2026, 0, 15, 0, 0, 0, 0));
    await recordPassage(door, uid, new Date(2026, 0, 15, 23, 59, 59, 999));
    await recordPassage(door, uid, new Date(2026, 0, 16, 0, 0, 0, 0));

    const all = await gateLog(admin, { q: uid });
    expect(logged(all)).toHaveLength(3);
    expect(logged(all).map((item) => localDay(item.occurredAt))).toEqual([
      '2026-01-16',
      '2026-01-15',
      '2026-01-15',
    ]);

    const oneDay = await gateLog(admin, { q: uid, from: '2026-01-15', to: '2026-01-15' });
    expect(logged(oneDay).map((item) => localDay(item.occurredAt))).toEqual([
      '2026-01-15',
      '2026-01-15',
    ]);

    const since = await gateLog(admin, { q: uid, from: '2026-01-16' });
    expect(logged(since).map((item) => localDay(item.occurredAt))).toEqual(['2026-01-16']);

    const until = await gateLog(admin, { q: uid, to: '2026-01-15' });
    expect(logged(until).map((item) => localDay(item.occurredAt))).toEqual([
      '2026-01-15',
      '2026-01-15',
    ]);

    // The day before the first passage, and the sheet is empty rather than "everything up to some hour
    // on the 15th": `to` names a whole day, and the row that lives at the next midnight is not in it.
    const before = await gateLog(admin, { q: uid, to: '2026-01-14' });
    expect(before.status).toBe(200);
    expect(logged(before)).toEqual([]);
  });

  it('reads one row past the ceiling and says the log was cut', async () => {
    const admin = await office();
    const door = await openDoor({ direction: 'in' });
    const uid = nextUid();
    const now = Date.now();

    await recordPassage(door, uid, new Date(now));
    await recordPassage(door, uid, new Date(now - 60_000));
    await recordPassage(door, uid, new Date(now - 120_000));

    const cut = await gateLog(admin, { q: uid, limit: '2' });
    expect(logged(cut)).toHaveLength(2);
    expect(cut.body.truncated).toBe(true);

    const whole = await gateLog(admin, { q: uid, limit: '5' });
    expect(logged(whole)).toHaveLength(3);
    expect(whole.body.truncated).toBe(false);

    // The dropped row is the oldest one, not whichever the scan happened to reach first.
    expect(logged(cut).map((item) => item.id)).toEqual(
      logged(whole)
        .slice(0, 2)
        .map((item) => item.id),
    );
  });

  it('carries the class the roster holds today, not the class the tap remembered', async () => {
    const admin = await office();
    const student = await learner(admin);
    const card = await wornCard(admin, student);
    const door = await openDoor({ direction: 'in' });
    await tap(door, card.uid);

    expect(logged(await gateLog(admin, { q: card.uid }))[0]).toMatchObject({
      course: null,
      yearLevel: null,
    });

    // The student's own profile route, because a class is a fact about the account and no fixture of mine
    // is allowed to invent one - and the read joins `students` live, so the sheet printed the morning's
    // answer rather than the one that was true when the card was worn.
    const edited = await request(app)
      .patch(`${API}/students/${student.studentId}/profile`)
      .set('Authorization', `Bearer ${student.token}`)
      .send({
        firstName: 'Juan',
        lastName: 'Dela Cruz',
        email: student.email,
        course: 'BSIT',
        yearLevel: '2',
      });

    expect(edited.status).toBe(200);
    expect(logged(await gateLog(admin, { q: card.uid }))[0]).toMatchObject({
      course: 'BSIT',
      yearLevel: '2',
    });
  });
});
