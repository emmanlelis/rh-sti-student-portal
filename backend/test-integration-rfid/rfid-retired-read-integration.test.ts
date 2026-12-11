import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import {
  API,
  makeLiveApp,
  registerStudent,
  seedAdmin,
} from '../test-integration/support/live-app.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';

/**
 * The retired shelf of Recently Deleted, against the register PostgreSQL actually holds.
 *
 * `backend/test/rfid.test.ts` proves the route's vocabulary, who may ask, and that a page is a page.
 * What it cannot prove is the three facts this list is *about*, because its repository is an array of
 * objects the test itself pushed:
 *
 * - **the filter is the column.** `WHERE stock_status = 'retired'` runs over rows whose status was
 *   written by the retire, void and lose routes - each of which also decides whether the attribution
 *   trio is written, and that decision is the difference between a card this shelf shows and one it
 *   must not.
 * - **the ordering is the database's.** `retired_at DESC, id DESC` sorts timestamps that came from
 *   `now()` inside each write's transaction, not from a Date a fixture handed over. The card below
 *   that was registered *second* and retired *first* is what makes the assertion discriminate between
 *   the act's order and the plastic's.
 * - **the name is a join, and the join survives a departure.** `retired_by_full_name` is a column of
 *   `users` reached through a LEFT JOIN, and the retirement is committed before the login that made it
 *   is destroyed - the `ON DELETE SET NULL` firing for real, through the register's own write guard.
 *
 * Every state here is earned through a route: the card is registered by `POST /rfid-cards` and the
 * ending is the button's own endpoint, so the shelf is read against evidence the API collected rather
 * than against a status this file wrote.
 *
 * This project never resets, so nothing here counts a table against a number. The two counts it makes
 * are self-comparisons - the list's `total` against the retired rows the database admits to holding, and
 * the same count before and after an act - and the rows other files wrote are inside the window the
 * assertions scan, which is the point: a shelf that only looks right on an empty register is not the
 * shelf the office uses.
 *
 * The disposable administrator in the fourth case is the only row this file removes, and only its own:
 * a login this test seeded through `nextEmail`, which no other file can be holding.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_rfid_test')) {
    throw new Error(`Refusing to retire cards against "${name}".`);
  }
});

type Row = Record<string, unknown>;

function retired(token: string, query = '') {
  return request(app)
    .get(`${API}/rfid-cards/retired${query}`)
    .set('Authorization', `Bearer ${token}`);
}

function act(admin: { token: string }, cardId: string, verb: 'retire' | 'void' | 'lost') {
  return request(app)
    .post(`${API}/rfid-cards/${cardId}/${verb}`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send();
}

/** The whole number as the desk reads it: every two digits joined, nothing withheld. */
function displayUid(uid: string): string {
  return (uid.match(/.{2}/gu) ?? []).join('-');
}

/** The register's own answer to "how many cards are retired", with no route in the way. */
async function retiredInDatabase(): Promise<number> {
  const rows = await testKnex('rfid_cards').where({ stock_status: 'retired' }).count('id as count');
  return Number((rows[0] as { count: string | number }).count);
}

/** A card this test registered, through the desk's own route, under the administrator it was given. */
async function freshCard(admin: {
  token: string;
}): Promise<{ id: string; uid: string; uidDisplay: string }> {
  const uid = nextUid();
  const response = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ uid });

  if (response.status !== 201) {
    throw new Error(
      `Card registration failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }

  return { id: String(response.body.card.id), uid, uidDisplay: displayUid(uid) };
}

/** Distinct moments for the two retirements the ordering reads, since `now()` is millisecond resolution. */
function pause(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

describe('the shelf of plastic that left service', () => {
  it('lists a retirement the route wrote, with the office account that made it', async () => {
    const office = await seedAdmin(app, await nextEmail('registrar'));
    const card = await freshCard(office);

    expect((await act(office, card.id, 'retire')).status).toBe(200);

    const response = await retired(office.token);

    expect(response.status).toBe(200);
    const rows = response.body.items as Row[];
    const mine = rows.find((row) => row.id === card.id);

    // The newest retirement in a register that has been accumulating since 6D G1, so the page is where
    // it belongs - and if the window ever stops holding it, this fails rather than passing quietly.
    expect(mine, 'the retired card is not on the first hundred').toMatchObject({
      uidDisplay: card.uidDisplay,
      stockStatus: 'retired',
      displayState: 'RETIRED',
      retiredByFullName: 'R. Registrar',
    });
    expect(new Date(String(mine?.retiredAt)).toISOString()).toBe(mine?.retiredAt);

    // The rendering, not the column: the office copies this back into the search box.
    expect(JSON.stringify(response.body)).not.toContain(card.uid);

    // The list is the retired rows and exactly the retired rows, counted against the table itself on a
    // database this project never empties.
    expect(response.body.total).toBe(await retiredInDatabase());
  });

  it('takes the retirement and not the other endings', async () => {
    const office = await seedAdmin(app, await nextEmail('registrar'));
    const before = await retiredInDatabase();

    const retiredCard = await freshCard(office);
    const voidedCard = await freshCard(office);
    const lostCard = await freshCard(office);
    const sittingCard = await freshCard(office);

    expect((await act(office, retiredCard.id, 'retire')).status).toBe(200);
    expect((await act(office, voidedCard.id, 'void')).status).toBe(200);
    expect((await act(office, lostCard.id, 'lost')).status).toBe(200);

    const after = await retiredInDatabase();
    const response = await retired(office.token, '?perPage=100');
    const ids = (response.body.items as Row[]).map((row) => row.id);

    // The owner's ruling of 2026-11-30: this shelf is retired plastic only. Three of the four cards
    // left the register's reach, and none of the three left the shelf.
    expect(after).toBe(before + 1);
    expect(response.body.total).toBe(after);
    expect(ids).toContain(retiredCard.id);
    expect(ids).not.toContain(voidedCard.id);
    expect(ids).not.toContain(lostCard.id);
    expect(ids).not.toContain(sittingCard.id);

    // The status of each, read from the column the filter answers to, so the block above is compared
    // against what the register holds rather than against what the same route returned.
    const stored = await testKnex('rfid_cards')
      .whereIn('id', [retiredCard.id, voidedCard.id, lostCard.id, sittingCard.id])
      .select('id', 'stock_status');
    const statusOf = (id: string): unknown =>
      (stored as Row[]).find((row) => row.id === id)?.stock_status;

    expect([
      statusOf(retiredCard.id),
      statusOf(voidedCard.id),
      statusOf(lostCard.id),
      statusOf(sittingCard.id),
    ]).toEqual(['retired', 'voided', 'lost', 'in_stock']);

    // The trio is what makes the other two endings *other*: a void and a loss carry no attribution, so
    // the shelf could not name anybody even if it listed them.
    const unsigned = await testKnex('rfid_cards')
      .whereIn('id', [voidedCard.id, lostCard.id])
      .select('id', 'retired_at', 'retired_by');
    expect(unsigned.map((row: Row) => [row.retired_at, row.retired_by])).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('orders by the act and not by the plastic', async () => {
    const office = await seedAdmin(app, await nextEmail('registrar'));

    const olderPlastic = await freshCard(office);
    await pause();
    const newerPlastic = await freshCard(office);

    // Retired in the opposite order to their registration, so a list sorted by the card - which is
    // what the inventory shelf does, oldest first - answers these two the other way round.
    expect((await act(office, newerPlastic.id, 'retire')).status).toBe(200);
    await pause();
    expect((await act(office, olderPlastic.id, 'retire')).status).toBe(200);

    const response = await retired(office.token, '?perPage=100');
    const rows = response.body.items as Row[];
    const atOlderPlastic = rows.findIndex((row) => row.id === olderPlastic.id);
    const atNewerPlastic = rows.findIndex((row) => row.id === newerPlastic.id);

    expect(
      atOlderPlastic,
      'the second retirement is missing from the window',
    ).toBeGreaterThanOrEqual(0);
    expect(
      atNewerPlastic,
      'the first retirement is missing from the window',
    ).toBeGreaterThanOrEqual(0);
    expect(atOlderPlastic).toBeLessThan(atNewerPlastic);

    // The stamp agrees with the position, which is the same claim made about the column rather than
    // about the array: the row that came first was retired later.
    expect(new Date(String(rows[atOlderPlastic]?.retiredAt)).getTime()).toBeGreaterThan(
      new Date(String(rows[atNewerPlastic]?.retiredAt)).getTime(),
    );
  });

  it('keeps the retirement when the office account behind it is destroyed', async () => {
    const retiree = await seedAdmin(app, await nextEmail('registrar'));
    const witness = await seedAdmin(app, await nextEmail('registrar'));
    const card = await freshCard(retiree);

    expect((await act(retiree, card.id, 'retire')).status).toBe(200);

    // The only row this file removes, and only its own. `rfid-guards-integration` proves the same
    // departure costs the *column* nothing; the claim here is the read's - a card retired by somebody
    // who has left is still on the shelf the office scrolls, with a gap where the name was.
    await testKnex('users').where({ id: retiree.id }).del();

    const response = await retired(witness.token, '?perPage=100');
    const mine = (response.body.items as Row[]).find((row) => row.id === card.id);

    expect(mine, 'the orphaned retirement left the list').toMatchObject({
      retiredByFullName: null,
      stockStatus: 'retired',
    });

    // The capacity the register froze outlives the login, and the LEFT JOIN is what kept the row: an
    // inner one would have made the card unreadable, which is the opposite of a record of an act.
    const stored = await testKnex('rfid_cards')
      .where({ id: card.id })
      .first<Row>('retired_by', 'retired_by_role');
    expect(stored).toEqual({ retired_by: null, retired_by_role: 'admin' });
  });

  it('refuses the student and the anonymous, and a page that cannot exist', async () => {
    const office = await seedAdmin(app, await nextEmail('registrar'));
    const card = await freshCard(office);
    expect((await act(office, card.id, 'retire')).status).toBe(200);

    const student = await registerStudent(app, {
      email: await nextEmail('student'),
      studentNumber: await nextStudentNumber(),
    });

    const asStudent = await retired(student.token);
    const anonymous = await request(app).get(`${API}/rfid-cards/retired`);
    const noSuchPage = await retired(office.token, '?page=0');

    expect(asStudent.status).toBe(403);
    expect(anonymous.status).toBe(401);
    expect(noSuchPage.status).toBe(422);

    // A refusal is a refusal of the whole answer, not a shorter one: the shelf a student was turned
    // away from holds a card the roster does not name them beside.
    expect(JSON.stringify(asStudent.body)).not.toContain(card.uidDisplay);
    expect(JSON.stringify(anonymous.body)).not.toContain(card.uidDisplay);
  });
});
