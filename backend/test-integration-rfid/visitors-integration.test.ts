import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { classifyVisitorWindow, VISITOR_WINDOW_STATES, type VisitorIdType } from '@rh-sti/shared';

import { testKnex } from '../test-integration/support/db.js';
import { API, makeLiveApp, seedAdmin } from '../test-integration/support/live-app.js';
import {
  assertTestDatabaseForLocks,
  gateRows,
  race,
  type Gate,
} from '../test-integration/support/lock-gate.js';
import { issueDeviceCredential } from '../src/modules/campus/credentials.js';
import { DEVICE_ID_HEADER, DEVICE_KEY_HEADER } from '../src/modules/campus/routes.js';
import { nextEmail, nextUid } from './support/ids.js';
import { RFID_DATABASE } from './support/rfid-database-url.js';
import { assertRfidDatabase, expectCode, expectUnique, type Row } from './support/rfid-db.js';

/**
 * VP-6 - the visitor book as PostgreSQL holds it.
 *
 * `backend/test/visitors.test.ts` runs these same six routes on the in-memory repository, and that
 * fake states in its own header what it cannot model: the `FOR UPDATE` a booking takes on the card, the
 * partial unique index behind "one open pass per card", and the fact that the book's moments come from
 * `transaction_timestamp()` rather than from whatever hour the process believes it is. This file is
 * those three, executed by the server, plus the one surface where the book stops being a record and
 * becomes a decision - the gate.
 *
 * Five claims are worth naming, because each is the kind a fake can get wrong in either direction:
 *
 * - **the decision is made under the lock.** A booking reads the plastic twice - once unlocked, to
 *   address it, and once `FOR UPDATE`, to decide on it. The first read is the only one a test on a fake
 *   performs. So the harness parks a transaction on the card, changes what the card *is* while the
 *   application is asleep on it, and checks that the refusal names the new status.
 * - **the index, not the service, holds the line.** Two writers that both skip the pre-check still
 *   produce one open pass, because `visitors_one_active_per_card` refuses the second - and refuses it by
 *   that name, which is the string the repository catches. The route itself never reaches that point: a
 *   booking queues on the card's `FOR UPDATE` behind the key-share mark an uncommitted visit already
 *   holds, which is measured here as its own claim.
 * - **the moments are the server's.** The Node clock is skewed backwards inside the request, so a stamp
 *   taken from `Date.now()` lands hours away from the one taken from the transaction.
 * - **the gate reads the book, not a memory of it.** A tap that arrives while a desk is closing a pass
 *   waits for the close and then refuses in the closed word.
 * - **the document's moments arrive in the statement the guard will accept.** `visitor-presented-id-integration.test.ts`
 *   proves the guard's rules against hand-written SQL; what only the application can prove is that the
 *   statements *it* builds satisfy them - that a Return's release carries the server's instant and lands
 *   on the same microsecond as the close it was written with, that a revoke's UPDATE contains no release
 *   clause at all, and that the recovery is one write two desks cannot both make.
 *
 * Like the rest of this project, `rh_sti_id_rfid_test` is never reset: every assertion is about a row
 * this test wrote, addressed by its own id, and never about a count of a table. Device rows are inserted
 * rather than provisioned - the provisioning command needs a terminal, and no real reader is selected
 * yet - with digests from the same `issueDeviceCredential()` the command prints, exactly as in
 * `campus-scan-integration.test.ts`.
 */

const HOUR = 3_600_000;
const SIX_HOURS = 6 * HOUR;

let app: Express;
let target = 'unknown';

beforeAll(async () => {
  app = makeLiveApp();
  // Twice, and from two directions: the pool's own name, and the name the lock harness refuses to
  // hold an open transaction on anything else for.
  target = await assertRfidDatabase();
  await assertTestDatabaseForLocks();
});

type Office = { id: string; email: string; token: string };
type Door = { readonly id: string; readonly secret: string };
type Card = { readonly id: string; readonly uid: string };

async function office(): Promise<Office> {
  return seedAdmin(app, await nextEmail('desk'));
}

/** Plastic the register keeps as front-desk stock, which is the only kind the book writes on. */
async function passStock(admin: Office): Promise<Card> {
  const uid = nextUid();

  const response = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ uid, visitorPass: true });

  expect(response.status).toBe(201);
  return { id: String(response.body.card.id), uid };
}

/**
 * The document a booking carries by default. Every test that cares about the number passes its own,
 * because this database keeps what it is given and a search claim needs a value no earlier run booked.
 */
const DEFAULT_ID_NUMBER = 'PB 0123456';

/** Books a visit through the desk's own route, with a window the desk could have typed. */
function bookPass(
  admin: Office,
  values: {
    card: Card;
    name: string;
    host?: string;
    from?: Date;
    until?: Date;
    /** The document at the counter, which a booking has not been allowed to omit since G2. */
    idType?: VisitorIdType;
    idNumber?: string;
  },
) {
  return request(app)
    .post(`${API}/visitors`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({
      uid: values.card.uid,
      fullName: values.name,
      host: values.host ?? 'Registrar',
      purpose: 'Transcript request',
      presentedIdType: values.idType ?? 'passport',
      presentedIdNumber: values.idNumber ?? DEFAULT_ID_NUMBER,
      validFrom: (values.from ?? new Date(Date.now() - 60_000)).toISOString(),
      validUntil: (values.until ?? new Date(Date.now() + SIX_HOURS)).toISOString(),
    });
}

function endPass(admin: Office, visitorId: string, ending: 'return' | 'revoke') {
  return request(app)
    .post(`${API}/visitors/${visitorId}/${ending}`)
    .set('Authorization', `Bearer ${admin.token}`);
}

/** The one write the book allows against a visit that has ended. */
function collectId(admin: Office, visitorId: string) {
  return request(app)
    .post(`${API}/visitors/${visitorId}/id-returned`)
    .set('Authorization', `Bearer ${admin.token}`);
}

function readPassView(admin: Office, visitorId: string) {
  return request(app)
    .get(`${API}/visitors/${visitorId}`)
    .set('Authorization', `Bearer ${admin.token}`);
}

/** The book as the office reads it, filtered - a page is a list, so the claims below run off `items`. */
async function bookPage(admin: Office, query: Record<string, string>) {
  return (await readBook(admin, query)).items;
}

/** The same read with the envelope the desk paginates from, because a window changes both. */
async function readBook(
  admin: Office,
  query: Record<string, string>,
): Promise<{
  items: Record<string, unknown>[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}> {
  const response = await request(app)
    .get(`${API}/visitors`)
    .query(query)
    .set('Authorization', `Bearer ${admin.token}`);

  expect(response.status).toBe(200);
  return response.body as {
    items: Record<string, unknown>[];
    total: number;
    page: number;
    perPage: number;
    totalPages: number;
  };
}

/** A filtered page's rows in the order the register returned them. */
function idsOf(items: readonly Record<string, unknown>[]): string[] {
  return items.map((item) => String(item.id));
}

/**
 * A document number the drawer has not seen, in the shape a receptionist reads off a card: four
 * characters, a space the passport itself prints, and four more.
 */
function freshIdNumber(): string {
  const drawn = randomUUID().replace(/-/gu, '').slice(0, 8).toUpperCase();
  return `${drawn.slice(0, 4)} ${drawn.slice(4)}`;
}

/** The book's own columns, read past every view: the claims below are about the row, not the JSON. */
async function passRow(visitorId: string): Promise<Row> {
  const row = await testKnex('visitors').where({ id: visitorId }).first<Row>();
  if (!row) throw new Error(`The book holds no visit ${visitorId}.`);
  return row;
}

async function passesOnCard(cardId: string): Promise<Row[]> {
  return testKnex('visitors').where({ rfid_card_id: cardId }).select('id', 'status', 'closed_at');
}

/** `{ [visitorId]: status }`, because a suite that never resets should not rely on row order. */
async function statesOnCard(cardId: string): Promise<Record<string, string>> {
  const rows = await passesOnCard(cardId);
  return Object.fromEntries(rows.map((row) => [String(row.id), String(row.status)]));
}

async function stockStatusOf(cardId: string): Promise<string> {
  const row = await testKnex('rfid_cards')
    .where({ id: cardId })
    .select('stock_status')
    .first<Row>();
  return String(row?.stock_status);
}

/** A `timestamptz` read back as an instant, without asking this process what hour it thinks it is. */
function ms(value: unknown): number {
  return value instanceof Date ? value.getTime() : Date.parse(String(value));
}

/** The server's clock, from the harness's own connection rather than the one under test. */
async function serverNowMs(): Promise<number> {
  const probe = await testKnex.raw<{ rows: { t: Date }[] }>('SELECT transaction_timestamp() AS t');
  const instant = probe.rows[0]?.t;
  if (!instant) throw new Error('The server returned no transaction timestamp.');
  return instant.getTime();
}

function only<T>(values: readonly T[], what: string): T {
  const value = values[0];
  if (value === undefined) throw new Error(`No ${what} came back.`);
  return value;
}

/**
 * Runs one request with this process's clock moved to `deskNow`.
 *
 * Only `Date` is faked: timers stay real, so supertest, the pool and the harness still run at their own
 * speed. The skew is deliberately backwards - a token read at an earlier instant is still inside its own
 * lifetime, and a window typed against the skewed clock stays inside the backdating ceiling the route
 * enforces - so the request reaches PostgreSQL, which is where the claim is actually decided.
 */
async function withDeskClock<T>(deskNow: number, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(deskNow);
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

/**
 * A gate that lets go by committing.
 *
 * `gateRows` releases by rolling back, which is right for a lock that must leave no trace. These tests
 * need the opposite: a rival whose write vanishes on release proves only that the application woke up,
 * not that it read what the rival decided - and the claim under test is that the booking and the tap
 * answer the committed row. `lockCard` is opt-in, because the point of one of these rivals is that it
 * never touches the register's row at all.
 */
async function committedGate(values: {
  lockCard?: string;
  write: (trx: Knex.Transaction) => Promise<unknown>;
}): Promise<Gate> {
  const trx = await testKnex.transaction();
  const probe = await trx.raw<{ rows: { pid: string | number }[] }>(
    'SELECT pg_backend_pid() AS pid',
  );

  if (values.lockCard !== undefined) {
    await trx('rfid_cards').where({ id: values.lockCard }).forUpdate().select('id');
  }
  await values.write(trx);

  let released = false;
  return {
    pid: Number(probe.rows[0]?.pid),
    release: async () => {
      if (released) return;
      released = true;
      await trx.commit();
    },
  };
}

/** A shared lock on the plastic, which is what a tap in progress holds. */
async function shareCard(cardId: string): Promise<Gate> {
  const trx = await testKnex.transaction();
  const probe = await trx.raw<{ rows: { pid: string | number }[] }>(
    'SELECT pg_backend_pid() AS pid',
  );
  await trx('rfid_cards').where({ id: cardId }).select('id').forShare();

  let released = false;
  return {
    pid: Number(probe.rows[0]?.pid),
    release: async () => {
      if (released) return;
      released = true;
      await trx.rollback();
    },
  };
}

async function openDoor(): Promise<Door> {
  const credential = issueDeviceCredential();
  const [row] = await testKnex('campus_devices')
    .insert({
      name: `vp6-${randomUUID()}`,
      location: 'Main gate',
      direction: 'in',
      secret_digest: credential.secretDigest,
      dedupe_seconds: 60,
    })
    .returning('id');

  return { id: String(row?.id), secret: credential.secret };
}

function tap(door: Door, uid: string) {
  return request(app)
    .post(`${API}/campus/scans`)
    .set(DEVICE_ID_HEADER, door.id)
    .set(DEVICE_KEY_HEADER, door.secret)
    .send({ uid });
}

function ledger(deviceId: string, uid: string) {
  return testKnex('campus_events')
    .where({ device_id: deviceId, uid_normalized: uid })
    .orderBy('occurred_at', 'asc')
    .select('*');
}

/** A direct booking, written past the desk: the index is the thing under test, not the service. */
function insertPass(values: {
  cardId: string;
  adminId: string;
  name: string;
  from?: Date;
  until?: Date;
  id?: string;
}) {
  return testKnex('visitors')
    .insert({
      ...(values.id === undefined ? {} : { id: values.id }),
      full_name: values.name,
      host: 'Registrar',
      purpose: 'Card handover',
      rfid_card_id: values.cardId,
      valid_from: values.from ?? new Date(Date.now() - 60_000),
      valid_until: values.until ?? new Date(Date.now() + SIX_HOURS),
      issued_by: values.adminId,
      issued_by_role: 'admin',
    })
    .returning(['id', 'status']);
}

describe('the book and the database that keeps it', () => {
  it('writes its evidence only to the isolated RFID test database', async () => {
    // Stated as a test rather than left to the harness, because this file writes rows it never deletes
    // and holds row locks open on purpose. `rh_sti_id` - the school's own database - is not it, and the
    // guard in `test-database-url.ts` would have refused the pool before this line ever ran.
    expect(target).toBe(RFID_DATABASE);
    expect(target).not.toBe('rh_sti_id');
    expect(target).not.toBe('rh_sti_id_test');
  });
});

describe('the booking and the register', () => {
  it('decides on the plastic it waited for, not the plastic it read on the way in', async () => {
    const admin = await office();
    const card = await passStock(admin);

    // The retirement is the register's own write, committed on release. The booking's unlocked
    // pre-read has already answered `visitor_pass`, so the only way it can name `retired` is by
    // deciding inside the transaction, on the row it holds.
    const gate = await committedGate({
      lockCard: card.id,
      write: (trx) =>
        trx('rfid_cards').where({ id: card.id }).update({
          stock_status: 'retired',
          retired_at: new Date(),
          retired_by: admin.id,
          retired_by_role: 'admin',
        }),
    });

    try {
      const response = only(
        await race(
          gate,
          [async () => bookPass(admin, { card, name: 'Amparo Rivera' })],
          '%for update%',
        ),
        'the booking',
      );

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('VISITOR_PASS_CARD_NOT_PASS');
      expect(response.body.error.message).toContain('"retired"');

      // And the refusal wrote nothing: a booking that decided on its first read would have booked
      // plastic the register had already retired.
      expect(await passesOnCard(card.id)).toEqual([]);
      expect(await stockStatusOf(card.id)).toBe('retired');
    } finally {
      await gate.release();
    }
  });

  it('queues behind a tap that is still reading the plastic', async () => {
    const admin = await office();
    const card = await passStock(admin);

    // The door holds the card `FOR SHARE` and the booking wants it `FOR UPDATE`: the two halves of the
    // same rule, and the wait is measured in pg_stat_activity rather than assumed.
    const gate = await shareCard(card.id);

    try {
      const response = only(
        await race(
          gate,
          [async () => bookPass(admin, { card, name: 'Bagtas Lim' })],
          '%for update%',
        ),
        'the booking',
      );

      expect(response.status).toBe(201);
      // The write's own answer carries the name the read of the same row carries: `RETURNING visitors.*`
      // sees only the book's columns, and an office told "issued by nobody" cannot sign for the visit.
      expect(response.body.pass).toMatchObject({ status: 'active', canClose: true });
      expect(typeof response.body.pass.issuedByName).toBe('string');
    } finally {
      await gate.release();
    }
  });

  it('gives the card to one desk when two book it at the same moment', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const gate = await gateRows('rfid_cards', [card.id]);

    try {
      const responses = await race(
        gate,
        [
          async () => bookPass(admin, { card, name: 'Cory Aguinaldo' }),
          async () => bookPass(admin, { card, name: 'Delia Marasigan' }),
        ],
        '%for update%',
      );

      const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);

      const winner = responses.find((response) => response.status === 201);
      const loser = responses.find((response) => response.status === 409);
      if (!winner || !loser) throw new Error('The two bookings did not both answer.');

      // The loser is sent to the visit in the way, by its row id: the desk's next move is to close
      // that one, not to guess which clerk was first.
      expect(loser.body.error.code).toBe('VISITOR_PASS_CARD_IS_BOOKED');
      expect(loser.body.error.message).toContain(String(winner.body.pass.id));

      expect(Object.values(await statesOnCard(card.id))).toEqual(['active']);
    } finally {
      await gate.release();
    }
  });
});

describe('one card, one open pass', () => {
  it('queues behind a booking it cannot see yet, and refuses to the one that landed', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const rivalId = randomUUID();

    // A rival that goes straight to the book and never locks the card row. What the measured wait says is
    // the interesting part: the application does not get as far as its `INSERT`. The rival's uncommitted
    // visit holds a `FOR KEY SHARE` mark on the plastic it names, and the booking wants that row `FOR
    // UPDATE`, so the two are put in order by the card's lock long before the index is asked. The index
    // is the backstop the next test proves, not the route's first line.
    const gate = await committedGate({
      write: (trx) =>
        trx('visitors').insert({
          id: rivalId,
          full_name: 'Eduardo Bautista',
          host: 'Registrar',
          purpose: 'Overtime permission',
          rfid_card_id: card.id,
          valid_from: new Date(Date.now() - 60_000),
          valid_until: new Date(Date.now() + SIX_HOURS),
          issued_by: admin.id,
          issued_by_role: 'admin',
        }),
    });

    try {
      const response = only(
        await race(
          gate,
          [async () => bookPass(admin, { card, name: 'Felicidad Tan' })],
          '%for update%',
        ),
        'the booking',
      );

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('VISITOR_PASS_CARD_IS_BOOKED');
      expect(response.body.error.message).toContain(rivalId);

      // One row, and not this test's: the refused booking left nothing behind, and the desk is pointed
      // at the pass that actually holds the plastic.
      expect(await statesOnCard(card.id)).toEqual({ [rivalId]: 'active' });
    } finally {
      await gate.release();
    }
  });

  it('lets one of two open passes land when both writers skip the register', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const rivalId = randomUUID();
    const ownId = randomUUID();

    // Two transactions, neither of which reads the book first, which is the only shape of concurrency
    // where `visitors_one_active_per_card` itself decides. Key-share marks are compatible with each
    // other, so the two inserts do not queue on the plastic: the second queues on the index, on the
    // first transaction's id, and the wait is measured there rather than assumed.
    const gate = await committedGate({
      write: (trx) =>
        trx('visitors').insert({
          id: rivalId,
          full_name: 'Guillermon Cruz',
          host: 'Registrar',
          purpose: 'Gate clearance',
          rfid_card_id: card.id,
          valid_from: new Date(Date.now() - 60_000),
          valid_until: new Date(Date.now() + SIX_HOURS),
          issued_by: admin.id,
          issued_by_role: 'admin',
        }),
    });

    try {
      const [settled] = await race<unknown>(
        gate,
        [
          async () => {
            try {
              await insertPass({
                cardId: card.id,
                adminId: admin.id,
                name: 'Hermenegildo Yap',
                id: ownId,
              });
              return 'accepted';
            } catch (error) {
              return error;
            }
          },
        ],
        '%insert into "visitors"%',
      );

      // The rival committed into the slot first, so the index keeps its refusal by name - 23505 on
      // `visitors_one_active_per_card`, which is exactly the string the repository's catch reads.
      await expectCode(settled, '23505', 'visitors_one_active_per_card');
      expect(await statesOnCard(card.id)).toEqual({ [rivalId]: 'active' });
    } finally {
      await gate.release();
    }
  });

  it('is a rule about open passes and not about the card', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Gaudioso Peña' });
    expect(booked.status).toBe(201);
    const firstId = String(booked.body.pass.id);

    // The same claim, written twice in a row: PostgreSQL refuses it by the index's own name, which is
    // also the proof the rule is a partial unique index rather than a plain unique constraint.
    await expectUnique(
      () => insertPass({ cardId: card.id, adminId: admin.id, name: 'Herminda Ruiz' }),
      'visitors_one_active_per_card',
    );

    // The predicate is what makes the rule survivable: once the desk takes the plastic back, the same
    // card opens a visit again, and the closed row stays as the history it is.
    const returned = await endPass(admin, firstId, 'return');
    expect(returned.status).toBe(200);
    expect(returned.body.pass.status).toBe('returned');

    const next = only(
      await insertPass({ cardId: card.id, adminId: admin.id, name: 'Ildefonso Cruz' }),
      'the next visit',
    );

    await expectUnique(
      () => insertPass({ cardId: card.id, adminId: admin.id, name: 'Josefa Navarro' }),
      'visitors_one_active_per_card',
    );

    expect(await statesOnCard(card.id)).toEqual({
      [firstId]: 'returned',
      [String(next.id)]: 'active',
    });
  });
});

describe("the moments are the server's", () => {
  it("stamps the visit on the school's clock when the desk's is six hours early", async () => {
    const admin = await office();
    const card = await passStock(admin);
    const realNow = Date.now();
    const deskNow = realNow - SIX_HOURS;
    const from = new Date(deskNow - 5 * 60_000);
    const until = new Date(deskNow + HOUR);

    const response = await withDeskClock(deskNow, () =>
      bookPass(admin, { card, name: 'Lucinio Domingo', from, until }),
    );
    expect(response.status).toBe(201);

    const created = ms((await passRow(String(response.body.pass.id))).created_at);
    const readAt = Date.parse(String(response.body.pass.readAt));

    // A stamp taken from the process would sit six hours behind the school's, inside the desk's own
    // hour rather than the one the gate classifies a tap against.
    expect(Math.abs(created - realNow)).toBeLessThan(60_000);
    expect(created - deskNow).toBeGreaterThan(5 * HOUR);

    // The read instant handed to the desk is the write's own transaction, to the millisecond: the row
    // and the judgement of its window came from one statement, not from a second look at the clock.
    expect(readAt).toBe(created);

    // The desk believed this visit was current; the book, judging against the server's instant, says
    // the window ran out - which is the answer the gate would have given at the door.
    expect(
      classifyVisitorWindow(deskNow, { fromMs: from.getTime(), untilMs: until.getTime() }),
    ).toBe('current');
    expect(response.body.pass).toMatchObject({
      status: 'active',
      windowState: 'lapsed',
      displayLabel: 'Expired',
    });
  });

  it('stamps the ending at the write and not at the booking', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Marisol Enriquez' });
    const visitorId = String(booked.body.pass.id);
    const opened = ms((await passRow(visitorId)).created_at);

    const deskNow = Date.now() - 2 * HOUR;
    const response = await withDeskClock(deskNow, () => endPass(admin, visitorId, 'return'));
    expect(response.status).toBe(200);

    const row = await passRow(visitorId);
    const closed = ms(row.closed_at);

    expect(Math.abs(closed - (await serverNowMs()))).toBeLessThan(60_000);
    expect(closed - deskNow).toBeGreaterThan(HOUR);
    expect(closed).toBeGreaterThan(opened);

    // The write and its own read are one transaction, and the answer the desk holds carries both.
    expect(Date.parse(String(response.body.pass.closedAt))).toBe(closed);
    expect(Date.parse(String(response.body.pass.readAt))).toBe(closed);
  });

  it('judges a whole page of the book against one instant', async () => {
    const admin = await office();
    // One host, two visits: the search keeps this test's own rows on a database that keeps every visit
    // ever booked.
    const host = `VP-6 desk ${randomUUID().slice(0, 8)}`;
    const overran = await passStock(admin);
    const onSite = await passStock(admin);

    await bookPass(admin, {
      card: overran,
      name: 'Nicasio Salgado',
      host,
      from: new Date(Date.now() - 3 * HOUR),
      until: new Date(Date.now() - HOUR),
    });
    await bookPass(admin, {
      card: onSite,
      name: 'Ophelia Mendoza',
      host,
      from: new Date(Date.now() - 60_000),
      until: new Date(Date.now() + SIX_HOURS),
    });

    const page = await request(app)
      .get(`${API}/visitors`)
      .query({ search: host, perPage: '20' })
      .set('Authorization', `Bearer ${admin.token}`);

    expect(page.status).toBe(200);
    const items = page.body.items as Record<string, unknown>[];
    expect(items.map((item) => item.fullName).sort()).toEqual([
      'Nicasio Salgado',
      'Ophelia Mendoza',
    ]);

    // One statement, so one `transaction_timestamp()`, so one answer about who is in the building. A
    // per-row read of the clock would let two rows on the same page disagree about the same moment.
    expect(new Set(items.map((item) => String(item.readAt))).size).toBe(1);
    expect(
      Math.abs(Date.parse(String(only(items, 'a row').readAt)) - (await serverNowMs())),
    ).toBeLessThan(60_000);

    expect(items.find((item) => item.fullName === 'Nicasio Salgado')).toMatchObject({
      status: 'active',
      windowState: 'lapsed',
      displayLabel: 'Expired',
    });
    expect(items.find((item) => item.fullName === 'Ophelia Mendoza')).toMatchObject({
      status: 'active',
      windowState: 'current',
      displayLabel: 'On site',
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    const again = await request(app)
      .get(`${API}/visitors`)
      .query({ search: host, perPage: '20' })
      .set('Authorization', `Bearer ${admin.token}`);

    const later = Date.parse(
      String(only(again.body.items as Record<string, unknown>[], 'a row').readAt),
    );
    expect(later).toBeGreaterThan(Date.parse(String(only(items, 'a row').readAt)));
  });

  it('keeps the window the desk typed down to the millisecond', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const from = new Date(Date.now() - 90_000);
    const until = new Date(Date.now() + 2 * HOUR + 741);

    const response = await bookPass(admin, { card, name: 'Pio Regala', from, until });
    expect(response.status).toBe(201);

    const row = await passRow(String(response.body.pass.id));

    // Typed instants are stored rather than re-read off a clock: only the row's own moments are the
    // server's, and a book that rounded the desk's window would move the hours a visitor is claimed
    // to have been inside.
    expect(ms(row.valid_from)).toBe(from.getTime());
    expect(ms(row.valid_until)).toBe(until.getTime());
    expect(response.body.pass.validFrom).toBe(from.toISOString());
    expect(response.body.pass.validUntil).toBe(until.toISOString());
  });
});

describe('the document the school holds', () => {
  it('refuses to book a visit it cannot attribute a document to', async () => {
    const admin = await office();
    const card = await passStock(admin);

    const response = await request(app)
      .post(`${API}/visitors`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({
        uid: card.uid,
        fullName: 'Ermita Buenaventura',
        host: 'Registrar',
        purpose: 'Transcript request',
        validFrom: new Date(Date.now() - 60_000).toISOString(),
        validUntil: new Date(Date.now() + SIX_HOURS).toISOString(),
      });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    const paths = (response.body.error.details as { path: string }[])
      .map((issue) => issue.path)
      .sort();
    expect(paths).toEqual(['presentedIdNumber', 'presentedIdType']);

    // Refused at the door, so the plastic is still free: the custody pair is asked for at the one
    // moment it can be answered honestly, and no later write is allowed to supply it.
    expect(await passesOnCard(card.id)).toEqual([]);
    expect(await stockStatusOf(card.id)).toBe('visitor_pass');
  });

  it('hands the pass and the document back in the statement that ends the visit', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Sotero Lacsamana' });
    expect(booked.status).toBe(201);
    const visitorId = String(booked.body.pass.id);

    const deskNow = Date.now() - 2 * HOUR;
    const response = await withDeskClock(deskNow, () => endPass(admin, visitorId, 'return'));
    expect(response.status).toBe(200);

    const row = await passRow(visitorId);
    const closed = ms(row.closed_at);

    // One statement, so one instant. A release written after the ending would give the visit two
    // timestamps, and the book could no longer say how long the passport lay on the counter.
    expect(ms(row.id_returned_at)).toBe(closed);
    expect(row.id_returned_by).toBe(admin.id);
    expect(row.id_returned_by_role).toBe('admin');

    // Both moments are the school's, read from the transaction the Return ran in: a stamp taken from
    // the desk's clock would place the hand-back two hours before the visitor arrived.
    expect(Math.abs(closed - (await serverNowMs()))).toBeLessThan(60_000);
    expect(closed - deskNow).toBeGreaterThan(HOUR);

    expect(response.body.pass).toMatchObject({
      status: 'returned',
      idHeld: false,
      canRecordIdReturn: false,
      idReturnedByName: 'R. Registrar',
    });
    expect(response.body.pass.idReturnedAt).toBe(response.body.pass.closedAt);
  });

  it('gives a revoked visit its document back as its own act, and never twice', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Milagros Tubalon' });
    const visitorId = String(booked.body.pass.id);

    const revoked = await endPass(admin, visitorId, 'revoke');
    expect(revoked.status).toBe(200);

    const ended = await passRow(visitorId);
    // A refusal is not a departure. The pass is taken off the visitor and the document stays in the
    // drawer, so the revoke's UPDATE carries no release clause at all - which is also the rule the
    // guard enforces in the statement that would add one.
    expect(ended.status).toBe('revoked');
    expect(ended.id_returned_at).toBeNull();
    expect(ended.id_returned_by).toBeNull();
    expect(revoked.body.pass).toMatchObject({ idHeld: true, canRecordIdReturn: true });

    const collected = await collectId(admin, visitorId);
    expect(collected.status).toBe(200);

    const row = await passRow(visitorId);
    // The visit keeps the moment it was refused, and the document keeps the moment it came back.
    expect(ms(row.closed_at)).toBe(ms(ended.closed_at));
    expect(row.status).toBe('revoked');
    expect(ms(row.id_returned_at)).toBeGreaterThan(ms(row.closed_at));
    expect(Math.abs(ms(row.id_returned_at) - (await serverNowMs()))).toBeLessThan(60_000);
    expect(row.id_returned_by).toBe(admin.id);
    expect(row.id_returned_by_role).toBe('admin');
    expect(collected.body.pass).toMatchObject({
      status: 'revoked',
      idHeld: false,
      canRecordIdReturn: false,
    });

    // A replay restates the collection instead of writing a second one: the desk pressed the button
    // because the screen had not answered, and the book already says the passport went back.
    const replay = await collectId(admin, visitorId);
    expect(replay.status).toBe(200);
    expect(replay.body.pass.idReturnedAt).toBe(collected.body.pass.idReturnedAt);
    expect(ms((await passRow(visitorId)).id_returned_at)).toBe(ms(row.id_returned_at));
  });

  it('records one release when two desks collect the same passport', async () => {
    const admin = await office();
    const other = await office();
    // Seeded administrators share a name, and the claim below is about which of them the book says
    // took the document back, so the second desk is given its own.
    await testKnex('users').where({ id: other.id }).update({ full_name: 'D. Drawer' });

    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Felomino Catamora' });
    const visitorId = String(booked.body.pass.id);
    await endPass(admin, visitorId, 'revoke');

    const gate = await gateRows('rfid_cards', [card.id]);

    try {
      const responses = await race(
        gate,
        [async () => collectId(admin, visitorId), async () => collectId(other, visitorId)],
        '%for update%',
      );

      expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([
        200, 200,
      ]);

      const [first, second] = responses;
      // Both desks are told the same thing, because the loser read the release the winner committed
      // rather than writing its own: one passport, one date, one name.
      expect(first?.body.pass.idReturnedAt).toBe(second?.body.pass.idReturnedAt);

      const row = await passRow(visitorId);
      expect([admin.id, other.id]).toContain(row.id_returned_by);
      const winner = row.id_returned_by === admin.id ? 'R. Registrar' : 'D. Drawer';
      expect(first?.body.pass.idReturnedByName).toBe(winner);
      expect(second?.body.pass.idReturnedByName).toBe(winner);
      expect(ms(row.id_returned_at)).toBe(Date.parse(String(first?.body.pass.idReturnedAt)));
    } finally {
      await gate.release();
    }
  });

  it('masks the number on every page and writes it whole on one visit', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const name = `VP-ID ${randomUUID().slice(0, 8)}`;
    const number = freshIdNumber();
    const mask = '•'.repeat(8) + number.slice(-4);

    const booked = await bookPass(admin, { card, name, idNumber: number });
    expect(booked.status).toBe(201);
    const visitorId = String(booked.body.pass.id);

    const row = await passRow(visitorId);
    // Stored the way the desk read it: the fold belongs to the search box, not to the book, and a
    // number rewritten on its way in is a number the passport in the tray no longer matches.
    expect(row.presented_id_number).toBe(number);
    expect(row.presented_id_type).toBe('passport');

    const listed = only(await bookPage(admin, { search: name }), 'a row');
    expect(listed.fullName).toBe(name);
    expect(listed.presentedIdNumberMasked).toBe(mask);
    // Not merely a mask in the field: the whole number never crosses the wire on a list, so a lobby
    // screen that keeps its responses is not a drawer.
    expect('presentedIdNumber' in listed).toBe(false);
    expect(listed.idHeld).toBe(true);

    const detail = await readPassView(admin, visitorId);
    expect(detail.status).toBe(200);
    expect(detail.body.pass).toMatchObject({
      fullName: name,
      presentedIdNumber: number,
      presentedIdNumberMasked: mask,
      idReturnedAt: null,
    });
  });

  it('finds the visit by a document number typed in another spelling', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const name = `VP-ID ${randomUUID().slice(0, 8)}`;
    const number = freshIdNumber();
    const folded = number.replace(' ', '');

    const booked = await bookPass(admin, { card, name, idNumber: number });
    expect(booked.status).toBe(201);

    // The same passport answers to every way a desk retypes it, because the fold happens inside the
    // statement on both sides of the comparison.
    const spellings = [
      number,
      folded,
      number.toLowerCase(),
      `${folded.slice(0, 4)}-${folded.slice(4)}`,
    ];

    for (const query of spellings) {
      const hits = await bookPage(admin, { idNumber: query, perPage: '5' });
      expect(
        hits.map((hit) => hit.fullName),
        `a search for "${query}"`,
      ).toEqual([name]);
    }

    // A fragment answers with nothing, and so does the mask off the screen: a number is asked for
    // whole, which is what stops the custody list from being walked a character at a time.
    expect(await bookPage(admin, { idNumber: folded.slice(0, 4) })).toEqual([]);
    expect(await bookPage(admin, { idNumber: '•'.repeat(8) + folded.slice(-4) })).toEqual([]);
  });

  it('leaves a visit booked before the book kept documents unstamped', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const visitorId = randomUUID();

    // Written past the desk, in the shape the book used to write: no document recorded, because none
    // was taken across the counter.
    await insertPass({
      id: visitorId,
      cardId: card.id,
      adminId: admin.id,
      name: 'Anastacio Rivera',
    });
    expect((await passRow(visitorId)).presented_id_number).toBeNull();

    const response = await endPass(admin, visitorId, 'return');
    expect(response.status).toBe(200);

    const row = await passRow(visitorId);
    expect(row.status).toBe('returned');
    expect(row.closed_at).not.toBeNull();
    // The `CASE` in the Return statement is what keeps a legacy row honest: it ends the visit and
    // says nothing about a document it cannot see, rather than stamping a release the drawer cannot
    // confirm - a claim the guard would refuse in the statement that made it.
    expect(row.id_returned_at).toBeNull();
    expect(row.id_returned_by).toBeNull();
    expect(response.body.pass).toMatchObject({
      presentedIdType: null,
      presentedIdNumberMasked: null,
      idHeld: false,
      canRecordIdReturn: false,
    });

    const refused = await collectId(admin, visitorId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('VISITOR_PASS_ID_NOT_RECORDED');
    expect(ms((await passRow(visitorId)).closed_at)).toBe(ms(row.closed_at));
  });
});

describe("the desk's pass at the door", () => {
  it('opens for a visit the route wrote and names it in the ledger', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Queenie Alvarez', host: 'Librarian' });
    const door = await openDoor();

    const response = await tap(door, card.uid);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outcome: 'accepted',
      message: 'Visitor in: Queenie Alvarez.',
      holder: { kind: 'visitor', name: 'Queenie Alvarez' },
    });
    expect(await ledger(door.id, card.uid)).toMatchObject([
      {
        outcome: 'accepted',
        holder_kind: 'visitor',
        visitor_id: String(booked.body.pass.id),
        student_id: null,
        card_id: card.id,
      },
    ]);
  });

  it('waits for a close in progress and refuses in the closed word', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Rosalinda Ferrer' });
    const visitorId = String(booked.body.pass.id);
    const entrance = await openDoor();
    // A second door rather than a second tap at the first: the debounce window belongs to the pair.
    const exit = await openDoor();

    expect((await tap(entrance, card.uid)).body.outcome).toBe('accepted');

    // Another desk ends the visit while this tap is on its way. The tap reads the card `FOR SHARE` and
    // the close holds it `FOR UPDATE`, so the passage is written against the book as it stood after the
    // ending - not against the open pass the tap set out to read.
    const gate = await committedGate({
      lockCard: card.id,
      write: (trx) =>
        trx('visitors').where({ id: visitorId }).update({
          status: 'returned',
          closed_at: new Date(),
          closed_by: admin.id,
          closed_by_role: 'admin',
        }),
    });

    try {
      const response = only(
        await race(gate, [async () => tap(exit, card.uid)], '%for share%'),
        'the tap',
      );

      expect(response.body).toMatchObject({ outcome: 'rejected', refusal: 'pass_closed' });
      expect(response.body.message).not.toBe('This visitor pass has expired.');

      // A refusal claims nobody, so the gate names the plastic and leaves the visit to the book.
      expect(await ledger(exit.id, card.uid)).toMatchObject([
        { outcome: 'rejected', refusal: 'pass_closed', visitor_id: null, card_id: card.id },
      ]);
    } finally {
      await gate.release();
    }

    expect(await passRow(visitorId)).toMatchObject({ status: 'returned' });
  });

  it('tells an overran visit from an ended one, and closes neither by itself', async () => {
    const admin = await office();
    const overran = await passStock(admin);
    const revoked = await passStock(admin);
    const door = await openDoor();

    const late = await bookPass(admin, {
      card: overran,
      name: 'Sotero Baltazar',
      from: new Date(Date.now() - 5 * HOUR),
      until: new Date(Date.now() - HOUR),
    });
    const taken = await bookPass(admin, { card: revoked, name: 'Tomas Ocampo' });

    const expired = await tap(door, overran.uid);
    expect(expired.body).toMatchObject({ outcome: 'rejected', refusal: 'pass_expired' });

    expect((await endPass(admin, String(taken.body.pass.id), 'revoke')).status).toBe(200);
    const closed = await tap(await openDoor(), revoked.uid);
    expect(closed.body).toMatchObject({ outcome: 'rejected', refusal: 'pass_closed' });
    expect(closed.body.message).not.toBe(expired.body.message);

    // The gate refuses; it does not decide the book's state. A visit that overran is still open, and
    // an ended one keeps the ending the desk wrote rather than the gate's word for it.
    const lateRow = await passRow(String(late.body.pass.id));
    expect(lateRow.status).toBe('active');
    expect(lateRow.closed_at).toBeNull();
    expect(await passRow(String(taken.body.pass.id))).toMatchObject({ status: 'revoked' });
  });

  it('gives returned plastic to the next visitor and opens for them', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const first = await bookPass(admin, {
      card,
      name: 'Amparo Rivera',
      from: new Date(Date.now() - 3 * HOUR),
      until: new Date(Date.now() - 2 * HOUR),
    });

    expect((await endPass(admin, String(first.body.pass.id), 'return')).status).toBe(200);

    const second = await bookPass(admin, { card, name: 'Bagtas Lim' });
    expect(second.status).toBe(201);

    const door = await openDoor();
    const response = await tap(door, card.uid);

    expect(response.body).toMatchObject({
      outcome: 'accepted',
      holder: { kind: 'visitor', name: 'Bagtas Lim' },
    });
    expect(await ledger(door.id, card.uid)).toMatchObject([
      { visitor_id: String(second.body.pass.id), holder_kind: 'visitor' },
    ]);
  });
});

describe('two desks end the same visit', () => {
  it('answers the second click with the ending the first wrote', async () => {
    const admin = await office();
    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Cory Aguinaldo' });
    const visitorId = String(booked.body.pass.id);

    // Both clicks read the pass as open before either takes the card's lock, which is exactly the
    // double press the route's own comment says the desk makes because the screen had not answered.
    const gate = await gateRows('rfid_cards', [card.id]);

    try {
      const responses = await race(
        gate,
        [
          async () => endPass(admin, visitorId, 'return'),
          async () => endPass(admin, visitorId, 'return'),
        ],
        '%for update%',
      );

      const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
      expect(statuses).toEqual([200, 200]);

      const [first, second] = responses;
      // Both answers are the same ending, down to the name the winner wrote: the second click is told
      // who closed the visit and when, rather than being shown a row the book cannot attribute.
      expect(typeof first?.body.pass.closedByName).toBe('string');
      expect(second?.body.pass.closedAt).toBe(first?.body.pass.closedAt);
      expect(second?.body.pass.closedByName).toBe(first?.body.pass.closedByName);

      const row = await passRow(visitorId);
      expect(row.status).toBe('returned');
      expect(ms(row.closed_at)).toBe(Date.parse(String(first?.body.pass.closedAt)));
    } finally {
      await gate.release();
    }
  });

  it("refuses to rewrite the other desk's ending as its own", async () => {
    const admin = await office();
    const other = await office();
    const card = await passStock(admin);
    const booked = await bookPass(admin, { card, name: 'Delia Marasigan' });
    const visitorId = String(booked.body.pass.id);

    const gate = await gateRows('rfid_cards', [card.id]);

    try {
      const [returned, revoked] = await race(
        gate,
        [
          async () => endPass(admin, visitorId, 'return'),
          async () => endPass(other, visitorId, 'revoke'),
        ],
        '%for update%',
      );

      const statuses = [returned?.status, revoked?.status].sort((a, b) => (a ?? 0) - (b ?? 0));
      expect(statuses).toEqual([200, 409]);

      const winner = returned?.status === 200 ? returned : revoked;
      const loser = returned?.status === 200 ? revoked : returned;
      if (!winner || !loser) throw new Error('The two endings did not both answer.');

      expect(loser.body.error.code).toBe('VISITOR_PASS_NOT_OPEN');

      // The book keeps the ending that won, and the loser is told which one that was.
      const row = await passRow(visitorId);
      expect(row.status).toBe(winner.body.pass.status);
      expect(ms(row.closed_at)).toBe(Date.parse(String(winner.body.pass.closedAt)));
    } finally {
      await gate.release();
    }
  });
});

/**
 * D3 - the window the desk filters on, in the one place the filter is real SQL.
 *
 * `backend/test/visitors.test.ts` settles what a desk is *told* when it asks the book about a window, and
 * the contract test in that file pins the words the repository writes into its WHERE clause. Two ways the
 * filter can still be wrong are only visible to PostgreSQL:
 *
 * - **the clause and the shared classifier drift apart.** The filter compares `valid_from` and
 *   `valid_until` against `transaction_timestamp()` in SQL; the word beside the row comes from
 *   `classifyVisitorWindow` in JavaScript over the same three instants. A `<` where the function means `<=`
 *   is invisible to the in-memory book, which never runs the SQL, and it surfaces as a list that filters a
 *   visit into one window and labels it in another. So every row filtered here is re-judged by the function
 *   it is supposed to agree with, and the two answers are required to be the same.
 * - **the clause reads the wrong clock.** The in-memory book classifies with the process clock, which is
 *   precisely the instant the real server does not use. A read taken with this process six hours early
 *   still has to find the visit the school put in the past - and refuse to list it under the window the
 *   desk's own clock would name.
 *
 * The count is a second statement, so it is checked against the rows it claims to describe: a `total` that
 * dropped the window predicate would keep the pagination alive while offering a desk a third page of
 * nothing. The document fold is a third clause in the same statement, so it is composed with the window
 * rather than tested beside it.
 *
 * The boundary itself - `valid_until` belonging to `lapsed` from the instant it is reached - cannot be
 * landed on from across a round trip, so it is pinned where it can be: the exact-instant cases in
 * `shared/test/campus.test.ts` and the clause literals the repository contract test reads off the source.
 */
describe('the window the desk filters on', () => {
  it('finds each visit in the window its own row is labelled with', async () => {
    const admin = await office();
    // One host, three visits: the search keeps this run's rows on a database that keeps every visit
    // ever booked.
    const host = `window book ${randomUUID().slice(0, 8)}`;
    const now = Date.now();

    const overran = await passStock(admin);
    const inside = await passStock(admin);
    const ahead = await passStock(admin);

    const booked = [
      await bookPass(admin, {
        card: overran,
        name: 'Erna Villanueva',
        host,
        from: new Date(now - 4 * HOUR),
        until: new Date(now - 2 * HOUR),
      }),
      await bookPass(admin, {
        card: inside,
        name: 'Florentino Yap',
        host,
        from: new Date(now - HOUR),
        until: new Date(now + HOUR),
      }),
      await bookPass(admin, {
        card: ahead,
        name: 'Genoveva Ruiz',
        host,
        from: new Date(now + 2 * HOUR),
        until: new Date(now + 4 * HOUR),
      }),
    ];
    for (const response of booked) expect(response.status).toBe(201);

    const everything = await readBook(admin, { search: host, perPage: '20' });
    expect(idsOf(everything.items).sort()).toEqual(
      booked.map((response) => String(response.body.pass.id)).sort(),
    );
    // The unfiltered read is the request that was made before the box existed, and it answers the same
    // three rows it always did.
    expect(everything.total).toBe(3);

    // Each row's own three instants, judged by the shared function rather than by this file's
    // expectation - which is what makes the comparison below a claim about two implementations instead
    // of a restatement of one.
    const byWindow = new Map<string, string[]>();
    for (const item of everything.items) {
      const judged = classifyVisitorWindow(Date.parse(String(item.readAt)), {
        fromMs: Date.parse(String(item.validFrom)),
        untilMs: Date.parse(String(item.validUntil)),
      });

      expect(item.windowState).toBe(judged);
      byWindow.set(judged, [...(byWindow.get(judged) ?? []), String(item.id)]);
    }
    expect([...byWindow.keys()].sort()).toEqual(['current', 'future', 'lapsed']);

    for (const window of VISITOR_WINDOW_STATES) {
      const page = await readBook(admin, { search: host, window, perPage: '20' });
      const expected = (byWindow.get(window) ?? []).sort();

      // The rows the clause chose are the rows the label chose, one apiece.
      expect(idsOf(page.items).sort(), `window=${window}`).toEqual(expected);
      expect(page.total, `window=${window}`).toBe(1);
      for (const item of page.items) {
        expect(item.windowState).toBe(window);
      }
    }
  });

  it('judges the window on the school’s clock and not the desk’s', async () => {
    const admin = await office();
    const host = `skewed window ${randomUUID().slice(0, 8)}`;
    const card = await passStock(admin);
    const now = Date.now();

    // A visit the office wrote after the fact: it ran from seven hours ago to five hours ago, so the
    // school has already closed the window.
    const booked = await bookPass(admin, {
      card,
      name: 'Honorata Bello',
      host,
      from: new Date(now - 7 * HOUR),
      until: new Date(now - 5 * HOUR),
    });
    expect(booked.status).toBe(201);
    const visitorId = String(booked.body.pass.id);

    // A desk whose process is six hours early sees the same two dates as a visit in progress. That
    // inversion is the whole point: a filter handed an instant from this process would answer the box
    // the desk believes in, and the book would disagree with its own label.
    const deskNow = now - SIX_HOURS;
    expect(
      classifyVisitorWindow(deskNow, { fromMs: now - 7 * HOUR, untilMs: now - 5 * HOUR }),
    ).toBe('current');
    expect(
      classifyVisitorWindow(await serverNowMs(), {
        fromMs: now - 7 * HOUR,
        untilMs: now - 5 * HOUR,
      }),
    ).toBe('lapsed');

    const lapsed = await withDeskClock(deskNow, () =>
      readBook(admin, { search: host, window: 'lapsed', perPage: '20' }),
    );
    expect(idsOf(lapsed.items)).toEqual([visitorId]);
    expect(lapsed.items[0]).toMatchObject({ windowState: 'lapsed', displayLabel: 'Expired' });

    const inside = await withDeskClock(deskNow, () =>
      readBook(admin, { search: host, window: 'current', perPage: '20' }),
    );
    expect(inside.items).toEqual([]);
    expect(inside.total).toBe(0);
  });

  it('finds an expired window in every state the desk left the visit in', async () => {
    const admin = await office();
    const host = `lapsed endings ${randomUUID().slice(0, 8)}`;
    const now = Date.now();

    // Three visits whose hours ran out, each left differently: still open, handed back, cut off. The
    // office's reason for the box is the first and third of these, but a returned row is not a visit
    // that ended on time either - it is a plastic in the drawer and a debt in the book.
    const open = await passStock(admin);
    const handed = await passStock(admin);
    const cut = await passStock(admin);

    const active = await bookPass(admin, {
      card: open,
      name: 'Imelda Bautista',
      host,
      from: new Date(now - 3 * HOUR),
      until: new Date(now - 2 * HOUR),
    });
    const returned = await bookPass(admin, {
      card: handed,
      name: 'Josefa Aquino',
      host,
      from: new Date(now - 4 * HOUR),
      until: new Date(now - 3 * HOUR),
    });
    const revoked = await bookPass(admin, {
      card: cut,
      name: 'Patricio Lim',
      host,
      from: new Date(now - 5 * HOUR),
      until: new Date(now - 4 * HOUR),
    });
    const ids = [active, returned, revoked].map((response) => {
      expect(response.status).toBe(201);
      return String(response.body.pass.id);
    });
    const [activeId, returnedId, revokedId] = ids as [string, string, string];

    expect((await endPass(admin, returnedId, 'return')).status).toBe(200);
    expect((await endPass(admin, revokedId, 'revoke')).status).toBe(200);

    const page = await readBook(admin, { search: host, window: 'lapsed', perPage: '20' });
    expect(page.total).toBe(3);
    // The register's own comparator survives the window clause, so a filtered page is still the book
    // read newest booking first.
    expect(idsOf(page.items)).toEqual([activeId, returnedId, revokedId]);

    // The filter is about the clock, so the word the desk wrote travels with the row: a list that
    // relabelled a handed-back visit `Expired` would report a return nobody made.
    expect(page.items.map((item) => [item.status, item.displayLabel] as const)).toEqual([
      ['active', 'Expired'],
      ['returned', 'Returned'],
      ['revoked', 'Revoked'],
    ]);
    for (const item of page.items) expect(item.windowState).toBe('lapsed');

    // Two boxes, one statement: the window narrows the states rather than replacing them.
    const returnedOnly = await readBook(admin, {
      search: host,
      window: 'lapsed',
      status: 'returned',
      perPage: '20',
    });
    expect(idsOf(returnedOnly.items)).toEqual([returnedId]);
    expect(returnedOnly.total).toBe(1);

    // And a question with no answer stays empty instead of falling back to the unfiltered book.
    expect(
      idsOf((await readBook(admin, { search: host, window: 'future', status: 'revoked' })).items),
    ).toEqual([]);
    expect(
      (await readBook(admin, { search: host, window: 'current', status: 'active' })).total,
    ).toBe(0);
  });

  it('pages and counts only what the window matched', async () => {
    const admin = await office();
    const host = `paged windows ${randomUUID().slice(0, 8)}`;
    const now = Date.now();

    // Three visits out of hours and one still inside them, on a page of two: the count is the read's
    // second statement, so it is the half that can quietly keep describing the whole book.
    const lapsedIds: string[] = [];
    for (const [index, name] of ['Aling Pabelo', 'Bernardo Sanda', 'Cecilia Driz'].entries()) {
      const card = await passStock(admin);
      const response = await bookPass(admin, {
        card,
        name,
        host,
        from: new Date(now - (index + 3) * HOUR),
        until: new Date(now - (index + 2) * HOUR),
      });
      expect(response.status).toBe(201);
      lapsedIds.push(String(response.body.pass.id));
    }
    const runningCard = await passStock(admin);
    const running = await bookPass(admin, {
      card: runningCard,
      name: 'Delfin Torres',
      host,
      from: new Date(now - HOUR),
      until: new Date(now + HOUR),
    });
    expect(running.status).toBe(201);
    const runningId = String(running.body.pass.id);

    const first = await readBook(admin, {
      search: host,
      window: 'lapsed',
      perPage: '2',
      page: '1',
    });
    // `total` of four here is the shape of the bug: the predicate reached the rows and not the count.
    expect(first).toMatchObject({ page: 1, perPage: 2, total: 3, totalPages: 2 });
    expect(idsOf(first.items)).toEqual([lapsedIds[0], lapsedIds[1]]);

    const second = await readBook(admin, {
      search: host,
      window: 'lapsed',
      perPage: '2',
      page: '2',
    });
    expect(second).toMatchObject({ page: 2, total: 3, totalPages: 2 });
    expect(idsOf(second.items)).toEqual([lapsedIds[2]]);
    expect(idsOf(second.items)).not.toContain(runningId);

    // The visit the window excluded is reachable by the box that describes it, and the two pages of a
    // lapsed book together are exactly the lapsed book.
    const inside = await readBook(admin, { search: host, window: 'current', perPage: '2' });
    expect(idsOf(inside.items)).toEqual([runningId]);
    expect([...idsOf(first.items), ...idsOf(second.items)].sort()).toEqual(
      lapsedIds.slice().sort(),
    );
  });

  it('keeps the document fold working inside a window', async () => {
    const admin = await office();
    const host = `windowed drawer ${randomUUID().slice(0, 8)}`;
    const number = freshIdNumber();
    const other = freshIdNumber();
    const now = Date.now();

    // The desk uses both boxes at once: the passport opens the drawer, the clock says which visits in it
    // are still a debt. The fold is a `regexp_replace` over a column the window clause never touches.
    const held = await passStock(admin);
    const inside = await passStock(admin);

    const debt = await bookPass(admin, {
      card: held,
      name: 'Evaristo Nardo',
      host,
      idNumber: number,
      from: new Date(now - 4 * HOUR),
      until: new Date(now - 2 * HOUR),
    });
    const present = await bookPass(admin, {
      card: inside,
      name: 'Felicia Moro',
      host,
      idNumber: other,
      from: new Date(now - HOUR),
      until: new Date(now + 3 * HOUR),
    });
    expect(debt.status).toBe(201);
    expect(present.status).toBe(201);

    const byNumber = await readBook(admin, { window: 'lapsed', idNumber: number, perPage: '20' });
    expect(idsOf(byNumber.items)).toEqual([String(debt.body.pass.id)]);
    expect(byNumber.total).toBe(1);

    // Typed in another spelling, which is the fold rather than the column doing the work.
    const mangled = await readBook(admin, {
      window: 'lapsed',
      idNumber: `  ${number.toLowerCase().replace(' ', '-')}  `,
      perPage: '20',
    });
    expect(idsOf(mangled.items)).toEqual([String(debt.body.pass.id)]);

    // A number the book holds, in a window it does not: the clauses are joined, not offered.
    expect(idsOf((await readBook(admin, { window: 'current', idNumber: number })).items)).toEqual(
      [],
    );
    expect(idsOf((await readBook(admin, { window: 'lapsed', idNumber: other })).items)).toEqual([]);
    expect(idsOf((await readBook(admin, { window: 'current', idNumber: other })).items)).toEqual([
      String(present.body.pass.id),
    ]);
  });

  it('refuses a window word the book does not have', async () => {
    const admin = await office();

    // `expired` is the word on the box and not the word in the column: the schema's enum is the shared
    // list, so a desk that typed the label instead of the value gets a refusal rather than a silent
    // unfiltered page. A bare `window=` refuses too - the enum has no empty member, which is why the
    // "Any window" option sends no parameter at all.
    for (const window of ['expired', 'overdue', 'CURRENT', '']) {
      const response = await request(app)
        .get(`${API}/visitors`)
        .query({ window })
        .set('Authorization', `Bearer ${admin.token}`);

      expect(response.status, `window=${window}`).toBe(422);
    }
  });
});
