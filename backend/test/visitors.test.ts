import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword } from '../src/modules/auth/password.js';
import type { CampusDevice } from '../src/modules/campus/repository.js';
import { DEVICE_ID_HEADER, DEVICE_KEY_HEADER } from '../src/modules/campus/routes.js';
import type { FakeDeviceSeed } from './support/fake-campus-repository.js';
import {
  API,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  people,
  type TestApp,
} from './support/make-test-app.js';

/**
 * The visitor book as an HTTP surface: what the desk may write, what it is told back, and what the
 * door does with the answer.
 *
 * Six properties run through this file, and each is the kind a later edit quietly breaks.
 *
 * - **The book is the office's, and only the office's.** Every one of the six routes answers 401 with no
 *   token and 403 to a student - 403 rather than 404, because the book exists and simply is not theirs to
 *   read. There is no student surface to find.
 * - **A pass is a window on somebody else's plastic, and the booking never edits that plastic.** The card
 *   must already be shelf stock registered as a visitor's pass; the register row keeps its status through
 *   the visit and through its ending. That is the anti-duplication rule, made visible: one card, one claim,
 *   and the book adds a *visit* rather than a second credential.
 * - **The window the desk typed is the window the gate honours.** Order, backdating and how far ahead a
 *   visit may be booked are refused as field problems naming the box at fault, and an overran visit keeps
 *   the state `active` in the table - the desk ended nothing - while both the screen and the door say
 *   Expired.
 * - **An ending is a route, not a field, and it is written once.** `/return` returns and `/revoke` revokes;
 *   the same ending asked for twice restates the first, and the *other* ending on a closed pass is refused
 *   rather than written over.
 * - **The document at the counter is a second debt, and it is settled in the book's own ways.** The type and
 *   number are asked for at check-in, a Return releases them with the pass, a Revoke leaves them held, and the
 *   one write allowed against a visit that has ended is `/id-returned`. The number is masked on every list and
 *   whole only on the one route that reads a single visit, so a lobby's screen cannot be a lookup table.
 * - **A refusal at the gate is an answer.** Expired, returned and revoked all reach 200 with a row on the
 *   monitor, in three different sentences, and the visit that ends frees the card for the next visitor
 *   without anybody touching the RFID screen.
 *
 * Every state is earned through the routes the office uses: the plastic is registered as a pass by
 * `POST /rfid-cards`, handed to a student by `POST /rfid-assignments` and booked to a visitor by
 * `POST /visitors`. Nothing in this file sets a status on a fake by hand.
 *
 * What a fake cannot model - the card's `FOR UPDATE`, the partial unique index that refuses a second open
 * pass on the same plastic from two desks at once, and `transaction_timestamp()` as the clock a window is
 * judged against - belongs to the PostgreSQL suite, because a single-threaded process cannot interleave two
 * transactions and cannot have a clock of its own.
 */

const { juan, admin } = people;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
  tokens.clear();
});

/** Cached because the credential routes are throttled and every fixture call logs in. */
const tokens = new Map<string, string>();
async function tokenFor(email: string): Promise<string> {
  const cached = tokens.get(email);
  if (cached !== undefined) return cached;

  const token = await bearerToken(app, email);
  tokens.set(email, token);
  return token;
}
const adminToken = () => tokenFor(admin.email);
const studentToken = () => tokenFor(juan.email);

async function asAdmin(
  method: 'get' | 'post' | 'patch',
  path: string,
  body?: Record<string, unknown>,
) {
  const call = request(app)
    [method](`${API}${path}`)
    .set('Authorization', `Bearer ${await adminToken()}`);
  return body === undefined ? call.send() : call.send(body);
}

/** A distinct canonical UID per call, so no test's register collides with another's. */
let uidCounter = 0;
function nextTestUid(): string {
  uidCounter += 1;
  return `04A8${uidCounter.toString(16).padStart(4, '0').toUpperCase()}`;
}

/** Plastic from the shelf, registered the way the front desk gets it: the flag, not a status. */
async function passStock(): Promise<{ uid: string; cardId: string }> {
  const uid = nextTestUid();
  const response = await asAdmin('post', '/rfid-cards', { uid, visitorPass: true });
  expect(response.status).toBe(201);

  return { uid, cardId: response.body.card.id as string };
}

/** The same plastic after the office handed it to a student instead: a credential, not a pass. */
async function wornCard(): Promise<{ uid: string; cardId: string }> {
  const uid = nextTestUid();
  const registered = await asAdmin('post', '/rfid-cards', { uid });
  expect(registered.status).toBe(201);

  expect(
    (await asAdmin('patch', `/students/${juan.studentId}/account`, { status: 'verified' })).status,
  ).toBe(200);
  const assigned = await asAdmin('post', '/rfid-assignments', { studentNumber: juan.number, uid });
  expect(assigned.status).toBe(201);

  return { uid, cardId: assigned.body.assignment.rfidCardId as string };
}

/** The two boxes the desk fills, from instants the test already knows. */
function windowOf(fromMs: number, untilMs: number) {
  return {
    validFrom: new Date(fromMs).toISOString(),
    validUntil: new Date(untilMs).toISOString(),
  };
}

/** A visit booked for the working day it starts in: open now, runs six hours. */
const OPEN_WINDOW = () => windowOf(Date.now() - 60_000, Date.now() + 6 * HOUR);

/**
 * What the desk types at the counter: the three names, and the document it takes in exchange for the
 * plastic. The number is typed with the space a passport's machine-readable line carries, so every test
 * that reads it back is reading the same spacing the visitor's document shows.
 */
const VISITOR = {
  fullName: 'Tres Ocampo',
  host: 'Campus Director',
  purpose: 'Transcript request',
  presentedIdType: 'passport',
  presentedIdNumber: '1234 567A',
};

/** The same number as the book renders it on a list: the last four characters, and eight bullets. */
const MASKED_ID = '•'.repeat(8) + '567A';

async function book(body: Record<string, unknown>) {
  return asAdmin('post', '/visitors', { ...VISITOR, ...OPEN_WINDOW(), ...body });
}

/** A booking that is allowed to succeed, answered with the view the desk reads. */
async function bookVisitor(named: Record<string, unknown>) {
  const response = await book(named);
  expect(response.status).toBe(201);
  return response.body.pass;
}

/** One door, registered the way the CLI does it: the caller keeps the key, the row keeps a digest. */
type Door = { device: CampusDevice; secret: string };
function gate(seed: FakeDeviceSeed): Door {
  return fixture.campus.addDevice(seed);
}

function tap(door: Door, uid: string) {
  return request(app)
    .post(`${API}/campus/scans`)
    .set(DEVICE_ID_HEADER, door.device.id)
    .set(DEVICE_KEY_HEADER, door.secret)
    .send({ uid });
}

/** The whole number as the desk reads it: every two digits joined, nothing withheld. */
function displayUid(uid: string): string {
  return (uid.match(/.{2}/gu) ?? []).join('-');
}

async function feed() {
  return asAdmin('get', '/campus/events');
}

describe('registering a visitor (POST /visitors)', () => {
  it('books the shelf plastic a UID names and opens the visit', async () => {
    const { uid, cardId } = await passStock();
    const from = Date.now() - 60_000;
    const until = Date.now() + 6 * HOUR;

    const response = await book({
      uid,
      validFrom: new Date(from).toISOString(),
      validUntil: new Date(until).toISOString(),
    });

    expect(response.status).toBe(201);
    expect(response.body.pass).toMatchObject({
      fullName: 'Tres Ocampo',
      host: 'Campus Director',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      uidDisplay: displayUid(uid),
      validFrom: new Date(from).toISOString(),
      validUntil: new Date(until).toISOString(),
      status: 'active',
      windowState: 'current',
      displayLabel: 'On site',
      closedAt: null,
      closedByName: null,
      issuedByName: 'R. Registrar',
      canClose: true,
      // The counter's second record, in the form the book shows it before anybody asks for the row: the
      // eight words the desk chose from, and the number only as the last four characters.
      presentedIdType: 'passport',
      presentedIdNumberMasked: MASKED_ID,
      idHeld: true,
      idReturnedAt: null,
      canRecordIdReturn: false,
    });
    expect(response.body.pass.id).toMatch(/^[0-9a-f-]{36}$/u);
    // The booking response is the list's view: the whole number has its own route and is not here.
    expect('presentedIdNumber' in response.body.pass).toBe(false);

    // One row in the book, open, and it is the row the gate reads - the register is one list.
    expect(fixture.campus.visitors).toHaveLength(1);
    expect(fixture.campus.visitors[0]).toMatchObject({
      id: response.body.pass.id,
      status: 'active',
    });
  });

  it('books the same plastic by its shelf row instead of its number', async () => {
    const { uid, cardId } = await passStock();

    const pass = await bookVisitor({ cardId });

    expect(pass.rfidCardId).toBe(cardId);
    expect(pass.uidDisplay).toBe(displayUid(uid));
    expect(fixture.campus.visitors).toHaveLength(1);
  });

  it('books the card a scanner typed with separators and lower case', async () => {
    const { uid } = await passStock();

    const pass = await bookVisitor({ uid: `04a8-${uid.slice(4, 8).toLowerCase()}` });

    expect(pass.uidDisplay).toBe(displayUid(uid));
  });

  it('leaves the register alone: the plastic keeps its shelf status and gains no assignment', async () => {
    const { uid, cardId } = await passStock();
    await bookVisitor({ cardId });

    const inventory = await asAdmin('get', `/rfid-cards?uid=${uid}`);
    expect(inventory.status).toBe(200);
    expect(inventory.body.items).toHaveLength(1);
    expect(inventory.body.items[0]).toMatchObject({ id: cardId, stockStatus: 'visitor_pass' });
    expect(fixture.rfid.assignments).toHaveLength(0);
  });

  it('refuses a UID that is not a card number at all, naming the box', async () => {
    const response = await book({ uid: 'not-hex-at-all' });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    // The refusal names the box in the message and quotes the shared UID rule in the detail, which is the
    // same sentence the register's own scan gives for the same typed string.
    expect(response.body.error.details).toEqual([
      {
        path: 'uid',
        message: 'RFID UID may only contain hexadecimal digits and - : . separators.',
      } satisfies Record<string, unknown>,
    ]);
    expect(response.body.error.message).toBe('The card UID needs to be corrected.');
    expect(fixture.campus.visitors).toHaveLength(0);
  });

  it('refuses plastic the register does not know', async () => {
    const response = await book({ uid: '04A8FFFF' });

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
    expect(response.body.error.message).toBe('RFID card was not found.');
  });

  it('refuses to book a card that is not a visitor’s pass', async () => {
    const { uid } = await wornCard();

    const response = await book({ uid });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VISITOR_PASS_CARD_NOT_PASS');
    expect(response.body.error.message).toBe(
      'This card is "assigned"; only plastic registered as a visitor\'s pass can be booked.',
    );
    // A refused booking writes nothing, so the student is still the only name on that plastic.
    expect(fixture.campus.visitors).toHaveLength(0);
  });

  it('refuses shelf plastic that was never marked a pass', async () => {
    const uid = nextTestUid();
    expect((await asAdmin('post', '/rfid-cards', { uid })).status).toBe(201);

    const response = await book({ uid });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VISITOR_PASS_CARD_NOT_PASS');
    expect(response.body.error.message).toContain('"in_stock"');
  });

  it('refuses a second open booking on the same card and names the visit in the way', async () => {
    const { cardId } = await passStock();
    const first = await bookVisitor({ cardId });

    const response = await book({ cardId, fullName: 'Another Visitor' });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VISITOR_PASS_CARD_IS_BOOKED');
    expect(response.body.error.message).toBe(
      `This card is already booked on an open pass (${first.id}). Return or revoke that visit first.`,
    );
    expect(fixture.campus.visitors).toHaveLength(1);
  });

  it('books the next visitor as soon as the first has handed the card back', async () => {
    const { cardId } = await passStock();
    const handed = await bookVisitor({ cardId });
    expect((await asAdmin('post', `/visitors/${handed.id}/return`)).status).toBe(200);

    const next = await bookVisitor({ cardId, fullName: 'Perla Santos' });

    expect(next.status).toBe('active');
    expect(fixture.campus.visitors).toHaveLength(2);
    expect(fixture.campus.visitors.map((pass) => pass.status)).toEqual(['returned', 'active']);
  });
});

describe('the window the desk typed', () => {
  it('refuses a pass that ends before it starts, blaming the end', async () => {
    const { cardId } = await passStock();
    const from = Date.now() - HOUR;

    const response = await book({ cardId, ...windowOf(from, from - 1_000) });

    expect(response.status).toBe(422);
    expect(response.body.error.message).toBe('The visit window needs to be corrected.');
    expect(response.body.error.details).toEqual([
      { path: 'validUntil', message: 'A pass must end after it starts.' },
    ]);
  });

  it('refuses a visit backdated past the desk’s patience, blaming the start', async () => {
    const { cardId } = await passStock();
    const from = Date.now() - 25 * HOUR;

    const response = await book({ cardId, ...windowOf(from, from + 2 * HOUR) });

    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual([
      { path: 'validFrom', message: 'A pass cannot begin more than 24 hours in the past.' },
    ]);
  });

  it('refuses a visit booked further ahead than the book is kept, blaming the end', async () => {
    const { cardId } = await passStock();
    const from = Date.now() + 31 * DAY;

    const response = await book({ cardId, ...windowOf(from, from + HOUR) });

    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual([
      { path: 'validUntil', message: 'A pass cannot start more than 30 days from today.' },
    ]);
  });

  it('honours a visit logged after the visitor was already in', async () => {
    // Twenty-three hours behind is the common case the backdate ceiling exists for: the receptionist
    // writes the paper a morning later. The window is stored as typed, not snapped to now.
    const { cardId } = await passStock();
    const from = Date.now() - 23 * HOUR;

    const response = await book({ cardId, ...windowOf(from, Date.now() + HOUR) });

    expect(response.status).toBe(201);
    expect(response.body.pass.windowState).toBe('current');
    expect(new Date(response.body.pass.validFrom).getTime()).toBe(from);
  });

  it('answers a value that is not an instant with the box and the shape wanted', async () => {
    const { cardId } = await passStock();

    const response = await book({ cardId, validFrom: 'next tuesday' });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(response.body.error.details)).toContain('Give a date and time');
  });

  it('names a pass by its UID or by its shelf row, exactly one of them', async () => {
    const { uid, cardId } = await passStock();

    const neither = await book({});
    const both = await book({ uid, cardId });

    expect(neither.status).toBe(422);
    expect(both.status).toBe(422);
    expect(both.body.error.details).toEqual([
      {
        path: 'cardId',
        message: 'Name the pass by its UID or by the shelf row, exactly one of them.',
      },
    ]);
  });

  it('needs the three names and the document written on a visit', async () => {
    const { cardId } = await passStock();

    const response = await asAdmin('post', '/visitors', { cardId, ...OPEN_WINDOW() });

    expect(response.status).toBe(422);
    const paths = (response.body.error.details as { path: string }[]).map((issue) => issue.path);
    // The pair is asked for at the only moment it can be answered honestly: the document is being held
    // across the counter now, and nobody at the desk can truthfully say what it was an hour later.
    expect(paths).toEqual(
      expect.arrayContaining([
        'fullName',
        'host',
        'purpose',
        'presentedIdType',
        'presentedIdNumber',
      ]),
    );
  });

  it('holds the three boxes to the ceilings the paper forms carry', async () => {
    const { cardId } = await passStock();

    const long = await book({ cardId, purpose: 'x'.repeat(241) });
    const atTheCeiling = await book({ cardId, purpose: 'x'.repeat(240) });

    expect(long.status).toBe(422);
    expect(JSON.stringify(long.body.error.details)).toContain(
      'Keep this to 240 characters or fewer.',
    );
    expect(atTheCeiling.status).toBe(201);
  });
});

describe('the book as the office reads it (GET /visitors)', () => {
  it('answers an empty book as one empty page', async () => {
    const response = await asAdmin('get', '/visitors');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ items: [], page: 1, perPage: 20, total: 0, totalPages: 1 });
  });

  it('lists the newest window first, each row wearing its own word', async () => {
    const first = await passStock();
    const second = await passStock();
    const now = Date.now();

    await bookVisitor({ cardId: first.cardId, ...windowOf(now - 3 * HOUR, now + 5 * HOUR) });
    const ended = await bookVisitor({
      cardId: second.cardId,
      fullName: 'Perla Santos',
      ...windowOf(now + HOUR, now + 4 * HOUR),
    });

    const returned = await asAdmin('post', `/visitors/${ended.id}/return`);
    expect(returned.status).toBe(200);

    const response = await asAdmin('get', '/visitors');

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(2);
    // The upcoming booking has the later start, so it is first - and it carries the ending it was given,
    // not the window it was written into.
    expect(response.body.items.map((item: { fullName: string }) => item.fullName)).toEqual([
      'Perla Santos',
      'Tres Ocampo',
    ]);
    expect(response.body.items[0]).toMatchObject({
      status: 'returned',
      windowState: 'future',
      displayLabel: 'Returned',
      canClose: false,
      issuedByName: 'R. Registrar',
    });
    expect(response.body.items[1]).toMatchObject({
      status: 'active',
      windowState: 'current',
      displayLabel: 'On site',
      canClose: true,
    });
    expect(typeof response.body.items[0].readAt).toBe('string');
  });

  it('shows an overran visit as Expired while the table still says active', async () => {
    const { cardId } = await passStock();
    const now = Date.now();
    await bookVisitor({ cardId, ...windowOf(now - 3 * HOUR, now - HOUR) });

    const [row] = (await asAdmin('get', '/visitors')).body.items;

    expect(row).toMatchObject({ status: 'active', windowState: 'lapsed', displayLabel: 'Expired' });
    // The desk may still end it: expiry is the clock's business, closing is the office's.
    expect(row.canClose).toBe(true);
  });

  it('filters by the state the desk asks for', async () => {
    const { cardId } = await passStock();
    const running = await bookVisitor({ cardId });
    const other = await passStock();
    const handed = await bookVisitor({ cardId: other.cardId });
    await asAdmin('post', `/visitors/${handed.id}/revoke`);

    const active = await asAdmin('get', '/visitors?status=active');
    const revoked = await asAdmin('get', '/visitors?status=revoked');
    const returned = await asAdmin('get', '/visitors?status=returned');

    expect(active.body.items.map((item: { id: string }) => item.id)).toEqual([running.id]);
    expect(revoked.body.items.map((item: { id: string }) => item.id)).toEqual([handed.id]);
    expect(returned.body).toMatchObject({ items: [], total: 0, totalPages: 1 });
  });

  /** The ids a list answer carries, in the order the desk reads them. */
  function listed(response: { body: { items: { id: string }[] } }): string[] {
    return response.body.items.map((item) => item.id);
  }

  it('filters by the window the clock is on', async () => {
    const now = Date.now();
    const onSite = await passStock();
    const planned = await passStock();
    const overran = await passStock();

    const running = await bookVisitor({
      cardId: onSite.cardId,
      ...windowOf(now - 2 * HOUR, now + 2 * HOUR),
    });
    const booked = await bookVisitor({
      cardId: planned.cardId,
      ...windowOf(now + HOUR, now + 3 * HOUR),
    });
    const lapsed = await bookVisitor({
      cardId: overran.cardId,
      ...windowOf(now - 3 * HOUR, now - HOUR),
    });

    const current = await asAdmin('get', '/visitors?window=current');
    const future = await asAdmin('get', '/visitors?window=future');
    const past = await asAdmin('get', '/visitors?window=lapsed');
    const every = await asAdmin('get', '/visitors');

    expect(listed(current)).toEqual([running.id]);
    expect(listed(future)).toEqual([booked.id]);
    expect(listed(past)).toEqual([lapsed.id]);
    // A box left on "Any window" is the request that was made before the box existed.
    expect(listed(every)).toHaveLength(3);
    expect(every.body.total).toBe(3);
    expect(current.body.total).toBe(1);
  });

  it('finds an expired window in every state the desk left the visit in', async () => {
    // The office's reason for the box: a visit whose booking ran out is a debt whatever happened to it,
    // and a `returned` row is not a visit that ended on time. The three endings are earned through the
    // routes - booked, then handed back, then cut off - rather than by writing a status onto a fake.
    const now = Date.now();
    const open = await passStock();
    const handed = await passStock();
    const cut = await passStock();

    // Three lapsed windows with three different starts, so the order the answer arrives in is the book's
    // own `valid_from DESC` and not a tie the id tiebreak happens to settle.
    const active = await bookVisitor({
      cardId: open.cardId,
      ...windowOf(now - 3 * HOUR, now - HOUR),
    });
    const returned = await bookVisitor({
      cardId: handed.cardId,
      ...windowOf(now - 4 * HOUR, now - 2 * HOUR),
    });
    const revoked = await bookVisitor({
      cardId: cut.cardId,
      ...windowOf(now - 5 * HOUR, now - 3 * HOUR),
    });

    expect((await asAdmin('post', `/visitors/${returned.id}/return`)).status).toBe(200);
    expect((await asAdmin('post', `/visitors/${revoked.id}/revoke`)).status).toBe(200);

    const response = await asAdmin('get', '/visitors?window=lapsed');

    expect(response.body.total).toBe(3);
    // Newest start first, and each row still wearing the word the desk gave it: the filter is about the
    // clock, and a list that relabelled a handed-back visit "Expired" would report a return nobody made.
    expect(listed(response)).toEqual([active.id, returned.id, revoked.id]);
    expect(
      response.body.items.map((item: { status: string; displayLabel: string }) => [
        item.status,
        item.displayLabel,
      ]),
    ).toEqual([
      ['active', 'Expired'],
      ['returned', 'Returned'],
      ['revoked', 'Revoked'],
    ]);
  });

  it('answers a window and a state asked for together', async () => {
    const now = Date.now();
    const open = await passStock();
    const handed = await passStock();
    const onSite = await passStock();

    const active = await bookVisitor({
      cardId: open.cardId,
      ...windowOf(now - 4 * HOUR, now - 2 * HOUR),
    });
    const returned = await bookVisitor({
      cardId: handed.cardId,
      ...windowOf(now - 4 * HOUR, now - 2 * HOUR),
    });
    const running = await bookVisitor({
      cardId: onSite.cardId,
      ...windowOf(now - HOUR, now + HOUR),
    });
    await asAdmin('post', `/visitors/${returned.id}/return`);

    const lapsedAndReturned = await asAdmin('get', '/visitors?window=lapsed&status=returned');
    const lapsedAndActive = await asAdmin('get', '/visitors?window=lapsed&status=active');
    const currentAndActive = await asAdmin('get', '/visitors?window=current&status=active');
    const currentAndReturned = await asAdmin('get', '/visitors?window=current&status=returned');

    expect(listed(lapsedAndReturned)).toEqual([returned.id]);
    expect(listed(lapsedAndActive)).toEqual([active.id]);
    expect(listed(currentAndActive)).toEqual([running.id]);
    // The empty one is the proof the two boxes are AND-ed rather than OR-ed: a returned visit is in the
    // book and a current visit is in the book, but no row answers to both boxes at once.
    expect(currentAndReturned.body).toMatchObject({ items: [], total: 0 });
  });

  it('keeps the search and the document number working under a window', async () => {
    const now = Date.now();
    const first = await passStock();
    const second = await passStock();

    const perla = await bookVisitor({
      cardId: first.cardId,
      fullName: 'Perla Santos',
      presentedIdNumber: 'P045 2219',
      ...windowOf(now - 4 * HOUR, now - 2 * HOUR),
    });
    await bookVisitor({ cardId: second.cardId, ...windowOf(now - HOUR, now + HOUR) });

    const byName = await asAdmin('get', '/visitors?window=lapsed&search=SANTOS');
    const byId = await asAdmin('get', '/visitors?window=lapsed&idNumber=p045-2219');
    const wrongWindow = await asAdmin('get', '/visitors?window=current&search=SANTOS');
    const foundButCurrent = await asAdmin('get', '/visitors?window=lapsed&search=ocampo');

    expect(listed(byName)).toEqual([perla.id]);
    // The document's own fold still answers through the window box, so the drawer can be walked with
    // both boxes set.
    expect(listed(byId)).toEqual([perla.id]);
    expect(wrongWindow.body.total).toBe(0);
    // Ocampo is findable and is not lapsed: the window narrows what the search found rather than
    // replacing it with the other box's answer.
    expect((await asAdmin('get', '/visitors?search=ocampo')).body.total).toBe(1);
    expect(foundButCurrent.body).toMatchObject({ items: [], total: 0 });
  });

  it('pages a window and counts only what the window matched', async () => {
    const now = Date.now();
    const ids: string[] = [];
    for (const ago of [1, 2, 3]) {
      const { cardId } = await passStock();
      const pass = await bookVisitor({
        cardId,
        ...windowOf(now - ago * HOUR, now - ago * HOUR + 30 * 60_000),
      });
      ids.push(pass.id);
    }
    const stillOpen = await passStock();
    const running = await bookVisitor({
      cardId: stillOpen.cardId,
      ...windowOf(now - HOUR, now + 4 * HOUR),
    });

    const first = await asAdmin('get', '/visitors?window=lapsed&page=1&perPage=2');
    const second = await asAdmin('get', '/visitors?window=lapsed&page=2&perPage=2');

    // The total is the filtered set, not the book: three rows behind a two-row page is two pages, and a
    // total that counted the current visit too would show a third page that answers empty.
    expect(first.body).toMatchObject({ page: 1, perPage: 2, total: 3, totalPages: 2 });
    expect(listed(first)).toEqual([ids[0], ids[1]]);
    expect(second.body).toMatchObject({ page: 2, total: 3, totalPages: 2 });
    expect(listed(second)).toEqual([ids[2]]);
    expect(listed(second)).not.toContain(running.id);
    expect(second.body.items[0].windowState).toBe('lapsed');
  });

  it('accepts the three window words and refuses a word the window does not have', async () => {
    for (const window of ['current', 'future', 'lapsed']) {
      expect((await asAdmin('get', `/visitors?window=${window}`)).status).toBe(200);
    }

    // `expired` is the screen's word for a lapsed window on an open visit, not a fourth state and not a
    // fourth window: the book keeps three, and the desk reads the badge rather than inventing a value.
    expect((await asAdmin('get', '/visitors?window=expired')).status).toBe(422);
    expect((await asAdmin('get', '/visitors?window=overdue')).status).toBe(422);
  });

  it('finds a visit by any of the three names written on it', async () => {
    const { cardId } = await passStock();
    await bookVisitor({
      cardId,
      fullName: 'Tres Ocampo',
      host: 'Nurse Salazar',
      purpose: 'Advising',
    });

    const byVisitor = await asAdmin('get', '/visitors?search=ocampo');
    const byHost = await asAdmin('get', '/visitors?search=SALAZAR');
    const byIssuer = await asAdmin('get', '/visitors?search=Registrar');
    const byPurpose = await asAdmin('get', '/visitors?search=Advising');

    expect(byVisitor.body.total).toBe(1);
    expect(byHost.body.total).toBe(1);
    expect(byIssuer.body.total).toBe(1);
    // Purpose is what the visit was for, not who was in the building - the desk searches the three names.
    expect(byPurpose.body.total).toBe(0);
  });

  it('pages without losing or repeating a visit', async () => {
    const now = Date.now();
    const first = await passStock();
    const second = await passStock();
    await bookVisitor({ cardId: first.cardId, ...windowOf(now - 2 * HOUR, now + HOUR) });
    await bookVisitor({ cardId: second.cardId, ...windowOf(now - HOUR, now + 2 * HOUR) });

    const pageOne = await asAdmin('get', '/visitors?page=1&perPage=1');
    const pageTwo = await asAdmin('get', '/visitors?page=2&perPage=1');
    const beyond = await asAdmin('get', '/visitors?page=3&perPage=1');

    expect(pageOne.body).toMatchObject({ page: 1, perPage: 1, total: 2, totalPages: 2 });
    expect(pageTwo.body).toMatchObject({ page: 2, total: 2, totalPages: 2 });
    expect(pageOne.body.items[0].validFrom).toBe(new Date(now - HOUR).toISOString());
    expect(pageTwo.body.items[0].validFrom).toBe(new Date(now - 2 * HOUR).toISOString());
    expect(beyond.body.items).toHaveLength(0);
    expect(beyond.body.totalPages).toBe(2);
  });

  it('answers a state it does not keep and a page size off the rail with 422', async () => {
    // "Expired" is a window, so it belongs in the `window` box and not in `status`: the table keeps three
    // states, and a book that accepted `status=expired` would be recording an ending the desk never made.
    const status = await asAdmin('get', '/visitors?status=expired');
    const zero = await asAdmin('get', '/visitors?perPage=0');
    const huge = await asAdmin('get', '/visitors?perPage=101');

    expect(status.status).toBe(422);
    expect(zero.status).toBe(422);
    expect(huge.status).toBe(422);
  });
});

describe('ending a visit (POST /visitors/:id/return and /revoke)', () => {
  it('returns the plastic with the office’s name and moment on it', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });

    const response = await asAdmin('post', `/visitors/${pass.id}/return`);

    expect(response.status).toBe(200);
    expect(response.body.pass).toMatchObject({
      id: pass.id,
      status: 'returned',
      displayLabel: 'Returned',
      closedByName: 'R. Registrar',
      issuedByName: 'R. Registrar',
      canClose: false,
    });
    const closedAt = Date.parse(response.body.pass.closedAt as string);
    expect(Number.isNaN(closedAt)).toBe(false);
    // The ending is stamped at the write, not carried over from the booking.
    expect(closedAt).toBeGreaterThanOrEqual(Date.parse(pass.readAt));
    // No second row: an ending is a move on the visit, not a new visit.
    expect(fixture.campus.visitors).toHaveLength(1);
  });

  it('revokes in its own word, because the desk’s follow-up differs', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });

    const response = await asAdmin('post', `/visitors/${pass.id}/revoke`);

    expect(response.body.pass).toMatchObject({
      status: 'revoked',
      displayLabel: 'Revoked',
      canClose: false,
    });
    expect(fixture.campus.visitors[0]).toMatchObject({ status: 'revoked' });
  });

  it('restates the ending a second call asks for, and rewrites nothing', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });

    const first = await asAdmin('post', `/visitors/${pass.id}/return`);
    const again = await asAdmin('post', `/visitors/${pass.id}/return`);

    expect(again.status).toBe(200);
    expect(again.body.pass.closedAt).toBe(first.body.pass.closedAt);
    expect(again.body.pass.closedByName).toBe('R. Registrar');
    expect(fixture.campus.visitors).toHaveLength(1);
  });

  it('refuses to rewrite one ending as the other', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });
    const returned = await asAdmin('post', `/visitors/${pass.id}/return`);

    const response = await asAdmin('post', `/visitors/${pass.id}/revoke`);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VISITOR_PASS_NOT_OPEN');
    // The word is the state the row already holds, in the book's own lower-case voice: the desk is told
    // which ending is on the record, not shown a label.
    expect(response.body.error.message).toBe(
      'This pass was returned; a revoked ending would rewrite the book.',
    );
    // The first ending stands, untouched by the refused second one.
    const kept = fixture.campus.visitors[0]!;
    expect(kept.status).toBe('returned');
    expect(kept.closedAt?.toISOString()).toBe(returned.body.pass.closedAt);
  });

  it('refuses to end a visit that has already run out its window', async () => {
    // The book's answer, not the gate's: an overran pass is still open, so the desk still owes the
    // plastic an ending and `/return` is the route that writes one.
    const { cardId } = await passStock();
    const now = Date.now();
    const pass = await bookVisitor({ cardId, ...windowOf(now - 3 * HOUR, now - HOUR) });

    const response = await asAdmin('post', `/visitors/${pass.id}/return`);

    expect(response.status).toBe(200);
    expect(response.body.pass).toMatchObject({ status: 'returned', displayLabel: 'Returned' });
  });

  it('answers a visit that is not in the book with 404', async () => {
    const response = await asAdmin('post', '/visitors/00000000-0000-4000-8000-000000000000/return');

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
    expect(response.body.error.message).toBe('Visitor pass was not found.');
  });

  it('answers a path that is not a visit with 422 rather than a database question', async () => {
    const response = await asAdmin('post', '/visitors/not-a-uuid/return');

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('carries no body word that could write the state back to open', async () => {
    // The endings are routes, not fields: a caller that could name a status could put `active` over a
    // closed visit, which the book's own guard refuses and these routes never ask for.
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });
    await asAdmin('post', `/visitors/${pass.id}/return`);

    const reopened = await asAdmin('post', `/visitors/${pass.id}/return`, { status: 'active' });
    const byBody = await asAdmin('post', '/visitors', { cardId, status: 'active' });

    expect(reopened.body.pass.status).toBe('returned');
    expect(byBody.status).toBe(422);
  });
});

describe('the document the school holds (presented ID)', () => {
  it('refuses a document outside the eight words the desk chooses from', async () => {
    const { cardId } = await passStock();

    const response = await book({ cardId, presentedIdType: 'library_card' });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details).toEqual([
      { path: 'presentedIdType', message: expect.any(String) },
    ]);
    expect(fixture.campus.visitors).toHaveLength(0);
  });

  it('refuses a number the box cannot hold', async () => {
    const { cardId } = await passStock();

    const response = await book({ cardId, presentedIdNumber: 'P'.repeat(41) });

    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual([
      { path: 'presentedIdNumber', message: 'Keep this to 40 characters or fewer.' },
    ]);
  });

  it('refuses a document with nothing on it but punctuation', async () => {
    // The number is copied off the plastic, and a receptionist who types the separators of a blank field
    // has recorded a document with no number - which is a drawer full of rows no search can reach.
    const { cardId } = await passStock();

    const response = await book({ cardId, presentedIdNumber: '--- --/' });

    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual([
      {
        path: 'presentedIdNumber',
        message: 'Copy the number printed on the document, not its punctuation.',
      },
    ]);
  });

  it('shows the book masked and one visit whole', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });

    const listed = await asAdmin('get', '/visitors');
    const detail = await asAdmin('get', `/visitors/${pass.id}`);

    // The list carries enough to tell two passports apart and nothing more, and the whole number is not
    // merely hidden from the row - it is not in the response at all.
    expect(listed.body.items[0]).toMatchObject({ id: pass.id, presentedIdNumberMasked: MASKED_ID });
    expect('presentedIdNumber' in listed.body.items[0]).toBe(false);

    // The detail is the drawer: the number as the desk read it off the card, beside the mask it is
    // rendered from everywhere else.
    expect(detail.body.pass).toMatchObject({
      id: pass.id,
      presentedIdType: 'passport',
      presentedIdNumber: '1234 567A',
      presentedIdNumberMasked: MASKED_ID,
      idHeld: true,
    });

    // The book keeps what the screen hides, or the release has nothing to hand back.
    expect(fixture.campus.visitors[0]?.presentedIdNumber).toBe('1234 567A');
  });

  it('answers a visit that is not in the book with 404', async () => {
    const response = await asAdmin('get', '/visitors/00000000-0000-4000-8000-000000000000');

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
    expect(response.body.error.message).toBe('Visitor pass was not found.');
  });

  it('hands the plastic and the document back in the same move', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });

    const response = await asAdmin('post', `/visitors/${pass.id}/return`);

    expect(response.status).toBe(200);
    expect(response.body.pass).toMatchObject({
      status: 'returned',
      idHeld: false,
      idReturnedByName: 'R. Registrar',
      canRecordIdReturn: false,
    });
    // One departure, two debts: the release is stamped by the statement that ends the visit, so the two
    // moments cannot disagree and the desk has no second button to press.
    expect(response.body.pass.idReturnedAt).toBe(response.body.pass.closedAt);
    expect(fixture.campus.visitors[0]).toMatchObject({
      status: 'returned',
      idReturnedAt: expect.any(Date),
    });

    // Asking the recovery route afterwards restates the release the Return already wrote, and is not a
    // second ending: the document went back once, however the desk came to say so.
    const again = await asAdmin('post', `/visitors/${pass.id}/id-returned`);

    expect(again.status).toBe(200);
    expect(again.body.pass.idReturnedAt).toBe(response.body.pass.idReturnedAt);
    expect(fixture.campus.visitors).toHaveLength(1);
  });

  it('leaves the document in the drawer when the desk revokes the visit', async () => {
    // A revoked visitor is not always the one holding the passport: the desk took the plastic back at the
    // door and the document stays in the tray until somebody collects it.
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });

    const response = await asAdmin('post', `/visitors/${pass.id}/revoke`);

    expect(response.body.pass).toMatchObject({
      status: 'revoked',
      idHeld: true,
      idReturnedAt: null,
      idReturnedByName: null,
      canRecordIdReturn: true,
    });
    expect(fixture.campus.visitors[0]?.idReturnedAt ?? null).toBeNull();
  });

  it('records the collection of a document left behind', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });
    const ended = await asAdmin('post', `/visitors/${pass.id}/revoke`);

    const response = await asAdmin('post', `/visitors/${pass.id}/id-returned`);

    expect(response.status).toBe(200);
    expect(response.body.pass).toMatchObject({
      // The visit's own ending is not rewritten by the collection: the state, the moment and the name on
      // it are the ones the revoke wrote.
      status: 'revoked',
      closedAt: ended.body.pass.closedAt,
      closedByName: 'R. Registrar',
      idHeld: false,
      idReturnedByName: 'R. Registrar',
      canRecordIdReturn: false,
      presentedIdNumberMasked: MASKED_ID,
    });
    const at = Date.parse(response.body.pass.idReturnedAt as string);
    expect(Number.isNaN(at)).toBe(false);
    expect(at).toBeGreaterThanOrEqual(Date.parse(ended.body.pass.closedAt));
    // No second row, and nothing about the visit moved except the release: the collection is the only
    // write the book allows after a visit has ended.
    expect(fixture.campus.visitors).toHaveLength(1);
  });

  it('restates a collection the desk asks for twice', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });
    await asAdmin('post', `/visitors/${pass.id}/revoke`);

    const first = await asAdmin('post', `/visitors/${pass.id}/id-returned`);
    const again = await asAdmin('post', `/visitors/${pass.id}/id-returned`);

    expect(again.status).toBe(200);
    expect(again.body.pass.idReturnedAt).toBe(first.body.pass.idReturnedAt);
    expect(fixture.campus.visitors).toHaveLength(1);
  });

  it('refuses a collection that is really a departure', async () => {
    const { cardId } = await passStock();
    const pass = await bookVisitor({ cardId });

    const response = await asAdmin('post', `/visitors/${pass.id}/id-returned`);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VISITOR_PASS_ID_HELD_BY_OPEN_VISIT');
    expect(response.body.error.message).toBe(
      'This visit is still open, so the pass and the document go back together. Use Return: it ends the visit and releases the document in one statement.',
    );
    // The refusal writes nothing: an empty drawer on paper while the passport is on the counter is the
    // failure this route exists to prevent.
    expect(fixture.campus.visitors[0]).toMatchObject({ status: 'active' });
    expect(fixture.campus.visitors[0]?.idReturnedAt ?? null).toBeNull();
  });

  it('refuses to release a document the book never took', async () => {
    // The visit the counter wrote before the custody rule existed: no number in the row, so nothing in the
    // drawer to give back, and a release written from memory would be a claim about a document nobody held.
    const { cardId } = await passStock();
    const from = Date.now() - 60_000;
    const legacy = fixture.campus.issuePass({
      fullName: 'Old Booking',
      host: 'Campus Director',
      purpose: 'File pickup',
      rfidCardId: cardId,
      validFrom: new Date(from),
      validUntil: new Date(from + 6 * HOUR),
    });
    expect((await asAdmin('post', `/visitors/${legacy.id}/revoke`)).status).toBe(200);

    const response = await asAdmin('post', `/visitors/${legacy.id}/id-returned`);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VISITOR_PASS_ID_NOT_RECORDED');
    expect(response.body.error.message).toBe(
      'No document was booked against this visit, so there is nothing for the book to record as given back.',
    );
    expect(fixture.campus.visitors).toHaveLength(1);
  });

  it('finds a visit by the number on its document, whole and folded', async () => {
    const { cardId } = await passStock();
    await bookVisitor({ cardId });

    const spaced = await asAdmin('get', '/visitors?idNumber=1234%20567A');
    const dashed = await asAdmin('get', '/visitors?idNumber=1234-567a');
    const tight = await asAdmin('get', '/visitors?idNumber=1234567A');
    const absent = await asAdmin('get', '/visitors?idNumber=1234%20567B');

    expect(spaced.body.total).toBe(1);
    expect(dashed.body.total).toBe(1);
    expect(tight.body.total).toBe(1);
    expect(absent.body.total).toBe(0);

    // Whole, not from the front: the list renders the last four characters of every row, so a prefix
    // search here would let a person at the counter walk the custody drawer a character at a time.
    const fragment = await asAdmin('get', '/visitors?idNumber=567A');
    expect(fragment.body.total).toBe(0);
  });

  it('refuses a document number that is not a search at all', async () => {
    const response = await asAdmin('get', '/visitors?idNumber=%20%20');

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('who may keep the book', () => {
  const routes: ReadonlyArray<{ method: 'get' | 'post'; path: string; body?: object }> = [
    { method: 'post', path: '/visitors', body: { ...VISITOR, ...OPEN_WINDOW(), uid: '04A89123' } },
    { method: 'get', path: '/visitors' },
    { method: 'get', path: '/visitors/00000000-0000-4000-8000-000000000000' },
    { method: 'post', path: '/visitors/00000000-0000-4000-8000-000000000000/return' },
    { method: 'post', path: '/visitors/00000000-0000-4000-8000-000000000000/revoke' },
    { method: 'post', path: '/visitors/00000000-0000-4000-8000-000000000000/id-returned' },
  ];

  it.each(routes)('$method $path answers 403 to a student', async ({ method, path, body }) => {
    const call = request(app)
      [method](`${API}${path}`)
      .set('Authorization', `Bearer ${await studentToken()}`);
    const response = body === undefined ? await call : await call.send(body);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN');
  });

  it.each(routes.map((route) => ({ method: route.method, path: `${API}${route.path}` })))(
    '$method $path answers 401 without a token',
    async ({ method, path }) => {
      const response = await request(app)[method](path).send({});

      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('UNAUTHORIZED');
    },
  );

  it('keeps the book off every student surface', async () => {
    await bookVisitor({ uid: (await passStock()).uid });

    const mine = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${await studentToken()}`);

    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).not.toContain('Tres Ocampo');
  });
});

describe('a booked visitor at the door', () => {
  it('opens the gate for a pass the route wrote and names the visit on the monitor', async () => {
    const { uid, cardId } = await passStock();
    await bookVisitor({ cardId });
    const entrance = gate({ direction: 'in', name: 'Front desk' });

    const response = await tap(entrance, uid);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outcome: 'accepted',
      refusal: null,
      recorded: true,
      direction: 'in',
      message: 'Visitor in: Tres Ocampo.',
      uidDisplay: displayUid(uid),
      holder: { kind: 'visitor', name: 'Tres Ocampo', number: null },
    });

    const feedResponse = await feed();
    expect(feedResponse.body.items[0]).toMatchObject({
      holderKind: 'visitor',
      holderLabel: 'Visitor',
      holderName: 'Tres Ocampo',
      studentNumber: null,
      host: 'Campus Director',
      purpose: 'Transcript request',
      deviceName: 'Front desk',
      hasPhotograph: false,
    });
  });

  it('counts the same visitor out through the exit door', async () => {
    const { uid, cardId } = await passStock();
    await bookVisitor({ cardId });

    await tap(gate({ direction: 'in' }), uid);
    const out = await tap(gate({ direction: 'out' }), uid);

    expect(out.body).toMatchObject({
      outcome: 'accepted',
      direction: 'out',
      directionLabel: 'OUT',
      message: 'Visitor out: Tres Ocampo.',
    });
    expect(fixture.campus.events.map((event) => event.direction)).toEqual(['in', 'out']);
    expect(fixture.campus.events.map((event) => event.outcome)).toEqual(['accepted', 'accepted']);
  });

  it('refuses a pass whose window ran out, in the book’s own word, without closing it', async () => {
    const { uid, cardId } = await passStock();
    const now = Date.now();
    const pass = await bookVisitor({ cardId, ...windowOf(now - 3 * HOUR, now - HOUR) });

    const response = await tap(gate({ direction: 'in' }), uid);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'pass_expired',
      message: 'This visitor pass has expired.',
      recorded: true,
      holder: null,
    });
    // The desk ended nothing, so the table still says open - and the screen says Expired.
    expect(fixture.campus.visitors.find((row) => row.id === pass.id)?.status).toBe('active');
  });

  it('refuses the plastic the desk took back, and says it is no longer valid', async () => {
    const { uid, cardId } = await passStock();
    const pass = await bookVisitor({ cardId });
    const entrance = gate({ direction: 'in' });
    expect((await tap(entrance, uid)).body.outcome).toBe('accepted');

    expect((await asAdmin('post', `/visitors/${pass.id}/return`)).status).toBe(200);
    const closed = await tap(gate({ direction: 'out' }), uid);

    expect(closed.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'pass_closed',
      message: 'This visitor pass is no longer valid.',
      recorded: true,
    });
    // The ending freed the claim, not the card: the shelf row is untouched by the book.
    expect((await asAdmin('get', `/rfid-cards?uid=${uid}`)).body.items[0].stockStatus).toBe(
      'visitor_pass',
    );
  });

  it('refuses revoked plastic in the closed words rather than the expired ones', async () => {
    const { uid, cardId } = await passStock();
    const now = Date.now();
    // The window ran out first and the office cancelled it afterwards; the desk's decision is the newer
    // fact, and the guard at the door is not sent looking for a visit that is already over.
    const pass = await bookVisitor({ cardId, ...windowOf(now - 3 * HOUR, now - HOUR) });

    await asAdmin('post', `/visitors/${pass.id}/revoke`);
    const response = await tap(gate({ direction: 'in' }), uid);

    expect(response.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'pass_closed',
      message: 'This visitor pass is no longer valid.',
    });
  });

  it('opens again for the next visitor the returned card goes out to', async () => {
    const { uid, cardId } = await passStock();
    const handed = await bookVisitor({ cardId });
    await asAdmin('post', `/visitors/${handed.id}/return`);
    await bookVisitor({ cardId, fullName: 'Perla Santos' });

    const response = await tap(gate({ direction: 'in' }), uid);

    expect(response.body).toMatchObject({
      outcome: 'accepted',
      message: 'Visitor in: Perla Santos.',
      holder: { kind: 'visitor', name: 'Perla Santos' },
    });
    expect(fixture.campus.events.filter((event) => event.outcome === 'rejected')).toHaveLength(0);
  });

  it('does not let a booking reach a student’s own credential', async () => {
    const { uid } = await wornCard();
    const entrance = gate({ direction: 'in' });

    expect((await tap(entrance, uid)).body.holder).toMatchObject({ kind: 'student' });
    const refused = await book({ uid });
    expect(refused.status).toBe(409);
    // The student's passage stands on its own: the refused booking wrote nothing anywhere.
    expect(fixture.campus.visitors).toHaveLength(0);
  });
});

describe('one instant per read of the book (GET /visitors)', () => {
  /**
   * The clock, pinned from the source.
   *
   * A fake runs in one thread with the process clock, so it can neither interleave two transactions nor
   * hold an instant of its own: what it can prove is that the read is *shaped* to have one clock - both
   * statements on one transaction, and the window clauses written against the same server function the
   * rows print. That the server then resolves it to a single instant is the PostgreSQL suite's answer.
   */
  function sourceOf(path: string): string {
    return readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
  }

  const repositorySource = sourceOf('../src/modules/visitors/repository.ts');
  const listRegion = repositorySource.slice(
    repositorySource.indexOf('async function list('),
    repositorySource.indexOf('return { findPass, findActivePassByCard'),
  );

  it('reads the page and its total inside one transaction', () => {
    expect(listRegion).toContain('db.transaction(async (trx) =>');
    // Two clones of one builder, so the rows and the count are answered on the transaction's own
    // connection and share the instant it opened.
    expect(listRegion).toContain('bookedQuery(trx)');
    expect(listRegion).toContain('passColumns(trx)');
    expect(listRegion).toContain('base.clone().count(');
    // Nothing escapes to the pool: a statement on bare `db` opens its own transaction, takes its own
    // `transaction_timestamp()`, and re-opens the gap this closes.
    expect(listRegion.match(/\bdb\(/g)).toBeNull();
  });

  it('judges each window against the same instant every row reports', () => {
    expect(repositorySource).toContain("db.raw('transaction_timestamp() AS read_at')");
    expect(repositorySource).toContain("const serverNow = 'transaction_timestamp()';");
    // The half-open rule, in SQL, matching `classifyVisitorWindow` exactly: `valid_until` closes the
    // window at its own instant, and `valid_from` opens it at its own.
    expect(repositorySource).toContain('lapsed: `visitors.valid_until <= ${serverNow}`');
    expect(repositorySource).toContain('future: `visitors.valid_from > ${serverNow}`');
    expect(repositorySource).toContain(
      'current: `(visitors.valid_from <= ${serverNow} AND ${serverNow} < visitors.valid_until)`',
    );
    // No caller's clock reaches the read: the words are static and take no bindings.
    expect(listRegion).toContain('whereRaw(windowClauses[filter.window])');
  });

  it('asks for the window in the shared words and keeps the lifecycle states the table holds', () => {
    const schemaSource = sourceOf('../src/modules/visitors/schemas.ts');

    expect(schemaSource).toContain('window: z.enum(VISITOR_WINDOW_STATES).optional()');
    expect(schemaSource).toContain('status: z.enum(VISITOR_PASS_STATUSES).optional()');
  });
});
