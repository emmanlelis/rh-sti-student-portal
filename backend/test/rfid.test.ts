import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword } from '../src/modules/auth/password.js';
import { DEVICE_ID_HEADER, DEVICE_KEY_HEADER } from '../src/modules/campus/routes.js';
import { userRow } from './support/fake-auth-repository.js';
import {
  API,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  people,
  studentIdOf,
  type TestApp,
} from './support/make-test-app.js';

/**
 * The RFID surface: registration, inventory, assignment, replacement, the two endings and the erase.
 *
 * Every state these tests assert on is earned through a real route - a card is registered, handed
 * over, replaced or ended by the same calls the office makes, and a verified account comes from the
 * account route. The one fact supplied by hand is a withdrawn roster row
 * (`fixture.auth.deleteStudent`), because no implemented route writes `students.deleted_at`.
 *
 * What is under test here is who may ask, what each refusal costs, what a replay restates, and what
 * a response is allowed to contain - above all, that a UID reaches the office whole and byte-paired. The row-level
 * guarantees - the named unique constraint under a concurrent duplicate, the partial unique indexes,
 * the lock ladder, the all-or-nothing commit of a loss - belong to the dedicated PostgreSQL suite,
 * because a fake process cannot interleave two transactions.
 */

const { juan, maria, admin } = people;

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

/**
 * The admin's bearer token, logged in once per app.
 *
 * Every write this screen offers is a route call, and each call the support helper makes costs a
 * log-in of its own; the credential endpoints are throttled to ten per window, so a test that walks
 * the four buttons across four statuses would be refused by its own fixture rather than by the
 * register. A token is a token, and one per person per app says the same thing the eleventh login
 * would have.
 */
const tokens = new Map<string, string>();
async function tokenFor(email: string): Promise<string> {
  const cached = tokens.get(email);
  if (cached !== undefined) return cached;

  const token = await bearerToken(app, email);
  tokens.set(email, token);
  return token;
}
const adminToken = () => tokenFor(admin.email);

/** The support helper re-logs in, which is the one thing a register test cannot afford twice. */
async function verify(studentId: string): Promise<void> {
  const response = await request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send({ status: 'verified' });
  expect(response.status).toBe(200);
}

/** The roster number of one of the two fixture students, by the email they log in with. */
function numberFor(email: string): string {
  const person = [juan, maria].find((row) => row.email === email);
  if (!person) throw new Error(`No fixture student answers to ${email}.`);
  return person.number;
}

/** A distinct canonical UID per call, so no test's register collides with another's. */
let uidCounter = 0;
function nextTestUid(): string {
  uidCounter += 1;
  return `04A8${uidCounter.toString(16).padStart(4, '0').toUpperCase()}`;
}

async function registerCard(uid: string): Promise<{ id: string; body: Record<string, unknown> }> {
  const response = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send({ uid });
  expect(response.status).toBe(201);
  return { id: response.body.card.id as string, body: response.body };
}

/** Register, verify the student through the real route, assign - the live credential fixture. */
async function liveAssignment(
  email = juan.email,
): Promise<{ uid: string; cardId: string; assignmentId: string }> {
  const uid = nextTestUid();
  const { id: cardId } = await registerCard(uid);
  await verify(studentIdOf(email));
  const response = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send({ studentNumber: numberFor(email), uid });
  expect(response.status).toBe(201);
  return { uid, cardId, assignmentId: response.body.assignment.id as string };
}

async function postAsAdmin(path: string, body?: Record<string, unknown>) {
  const call = request(app)
    .post(`${API}${path}`)
    .set('Authorization', `Bearer ${await adminToken()}`);
  return body === undefined ? call.send() : call.send(body);
}

/** The whole number as the desk reads it: every two digits joined, nothing withheld. */
function displayUid(uid: string): string {
  return (uid.match(/.{2}/gu) ?? []).join('-');
}

/**
 * An answer carries the rendering, never the storage form - which is the difference between a number
 * the office can copy back into the search box and the bare column value it was derived from.
 */
function expectNoCanonicalUidEcho(body: unknown, uid: string): void {
  expect(JSON.stringify(body)).not.toContain(uid);
}

describe('RFID registration', () => {
  it('registers a card as fresh stock and answers with its whole UID', async () => {
    const uid = nextTestUid();
    const response = await request(app)
      .post(`${API}/rfid-cards`)
      .set('Authorization', `Bearer ${await adminToken()}`)
      .send({ uid: `04:a8:${uid.slice(4, 6)}:${uid.slice(6)}`.toLowerCase() });

    expect(response.status).toBe(201);
    expect(response.body.card).toMatchObject({
      uidDisplay: displayUid(uid),
      stockStatus: 'in_stock',
      displayState: 'UNASSIGNED',
    });
    expectNoCanonicalUidEcho(response.body, uid);
  });

  it('answers 200 with the same card when a different spelling names fresh stock', async () => {
    const uid = nextTestUid();
    const first = await registerCard(uid);
    const replay = await postAsAdmin('/rfid-cards', {
      uid: `rfid-${uid.slice(0, 2)}-${uid.slice(2, 4)}-${uid.slice(4, 6)}-${uid.slice(6)}`.toLowerCase(),
    });

    expect(replay.status).toBe(200);
    expect(replay.body.card.id).toBe(first.id);
    expect(replay.body.card.registeredAt).toBe(
      (first.body.card as { registeredAt: string }).registeredAt,
    );
    expect(fixture.rfid.cards).toHaveLength(1);
  });

  it("registers a visitor's pass, said at the register and nowhere else", async () => {
    // The owner's ruling of 2026-11-23: the school keeps a few cards for the front desk, and the pass
    // is a status on the register rather than a second column beside it.
    const uid = nextTestUid();
    const response = await postAsAdmin('/rfid-cards', { uid, visitorPass: true });

    expect(response.status).toBe(201);
    expect(response.body.card).toMatchObject({
      uidDisplay: displayUid(uid),
      stockStatus: 'visitor_pass',
      displayState: 'VISITOR_PASS',
    });
    expectNoCanonicalUidEcho(response.body, uid);
  });

  it('replays a pass as the pass it already is, and does not let a second scan re-label it', async () => {
    // The checkbox is said once. A card that comes back under the scanner a week later, without the
    // flag, is the same plastic on the same shelf - so the answer is the existing row and its status,
    // not a fresh `in_stock` card and not the 409 an ended card earns.
    const uid = nextTestUid();
    const pass = await postAsAdmin('/rfid-cards', { uid, visitorPass: true });
    expect(pass.status).toBe(201);

    const replay = await postAsAdmin('/rfid-cards', { uid: uid.toLowerCase() });
    expect(replay.status).toBe(200);
    expect(replay.body.card.id).toBe(pass.body.card.id);
    expect(replay.body.card.stockStatus).toBe('visitor_pass');
    expect(fixture.rfid.cards).toHaveLength(1);
  });

  it.each([
    ['04A8-912Z', 'invalid_characters'],
    ['04A', 'too_short'],
  ])('refuses %s with a 422 naming the uid field', async (uid) => {
    const response = await postAsAdmin('/rfid-cards', { uid });
    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'uid' })]),
    );
    expect(fixture.rfid.cards).toHaveLength(0);
  });

  it('refuses an empty uid at the schema boundary', async () => {
    const response = await postAsAdmin('/rfid-cards', { uid: '   ' });
    expect(response.status).toBe(422);
  });

  it.each(['lost', 'retired', 'voided'] as const)(
    'refuses to reuse the UID of a %s card with 409 RFID_UID_NOT_REUSABLE',
    async (ending) => {
      let uid: string;
      if (ending === 'lost') {
        // A card only becomes lost through an assignment's loss, so earn it that way.
        const live = await liveAssignment();
        uid = live.uid;
        expect(
          (await postAsAdmin(`/rfid-assignments/${live.assignmentId}/report-lost`)).status,
        ).toBe(200);
      } else {
        uid = nextTestUid();
        const { id } = await registerCard(uid);
        const action = ending === 'retired' ? 'retire' : 'void';
        expect((await postAsAdmin(`/rfid-cards/${id}/${action}`)).status).toBe(200);
      }

      const refused = await postAsAdmin('/rfid-cards', { uid });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('RFID_UID_NOT_REUSABLE');
    },
  );

  it('refuses to reuse the UID of an assigned card', async () => {
    const live = await liveAssignment();
    const refused = await postAsAdmin('/rfid-cards', { uid: live.uid });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('RFID_UID_NOT_REUSABLE');
  });
});

describe('RFID inventory', () => {
  it('lists cards with pagination and prints every UID whole', async () => {
    const firstUid = nextTestUid();
    const secondUid = nextTestUid();
    await registerCard(firstUid);
    const second = await registerCard(secondUid);

    const response = await request(app)
      .get(`${API}/rfid-cards?perPage=1&page=2`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ page: 2, perPage: 1, total: 2, totalPages: 2 });
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0].id).toBe(second.id);
    expectNoCanonicalUidEcho(response.body, firstUid);
    expectNoCanonicalUidEcho(response.body, secondUid);
  });

  it('finds a card by exact UID in any spelling, and only that card', async () => {
    const uid = nextTestUid();
    const { id } = await registerCard(uid);
    await registerCard(nextTestUid());

    const response = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ uid: `04-${uid.slice(2, 4)}-${uid.slice(4)}`.toLowerCase() })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);
    expect(response.body.items[0].id).toBe(id);
  });

  it('answers an unknown UID with an empty page, not a 404', async () => {
    const response = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ uid: nextTestUid() })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ total: 0, items: [] });
  });

  it('refuses a malformed search UID with the same 422 registration gives', async () => {
    const response = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ uid: 'not-a-uid' })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(response.status).toBe(422);
  });

  it('filters by stock status', async () => {
    const { id } = await registerCard(nextTestUid());
    await registerCard(nextTestUid());
    expect((await postAsAdmin(`/rfid-cards/${id}/void`)).status).toBe(200);

    const response = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ stockStatus: 'voided' })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);
    expect(response.body.items[0]).toMatchObject({
      id,
      stockStatus: 'voided',
      displayState: 'VOIDED',
    });
  });

  it('reads the register by stock status, pass included', async () => {
    // The dropdown's axis and the assign drawer's axis are the same parameter, which is the point of
    // the owner's ruling of 2026-11-23: `in_stock` alone is plastic the office may hand to a name, so
    // the shelf asks for it and nothing else, and every other status - the front desk's pass, the
    // card switched off on a student's neck, the row written off last term - stays where it is.
    const pass = await postAsAdmin('/rfid-cards', { uid: nextTestUid(), visitorPass: true });
    expect(pass.status).toBe(201);
    const stockUid = nextTestUid();
    const { id: stockId } = await registerCard(stockUid);

    const shelf = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ stockStatus: 'in_stock' })
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(shelf.status).toBe(200);
    expect(shelf.body.total).toBe(1);
    expect(shelf.body.items[0]?.id).toBe(stockId);

    const passes = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ stockStatus: 'visitor_pass' })
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(passes.status).toBe(200);
    expect(passes.body.total).toBe(1);
    expect(passes.body.items[0]).toMatchObject({
      id: pass.body.card.id,
      stockStatus: 'visitor_pass',
    });
  });

  it('keeps every card the office cannot hand out off the assign shelf', async () => {
    // The ruling of 2026-11-23 is about what the drawer shows, so the shelf query is the thing under
    // test rather than a helper: fresh stock answers, and the four kinds of plastic the office must
    // not give a student to - the name it already gave, the name it switched off, the front desk's
    // pass and the row it wrote off - do not.
    const shelfUid = nextTestUid();
    const { id: shelfId } = await registerCard(shelfUid);
    const live = await liveAssignment();
    const disabled = await liveAssignment(maria.email);
    expect((await postAsAdmin(`/rfid-cards/${disabled.cardId}/disable`)).status).toBe(200);
    const pass = await postAsAdmin('/rfid-cards', { uid: nextTestUid(), visitorPass: true });
    expect(pass.status).toBe(201);
    const voidedUid = nextTestUid();
    const { id: voidedId } = await registerCard(voidedUid);
    expect((await postAsAdmin(`/rfid-cards/${voidedId}/void`)).status).toBe(200);

    const shelf = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ stockStatus: 'in_stock' })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(shelf.status).toBe(200);
    expect(shelf.body.items.map((card: { id: string }) => card.id)).toEqual([shelfId]);
    expectNoCanonicalUidEcho(shelf.body, live.uid);
    expectNoCanonicalUidEcho(shelf.body, shelfUid);
  });

  it('answers a stock status the register does not use with 422', async () => {
    const response = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ stockStatus: 'unassigned' })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(response.status).toBe(422);
  });
});

describe('RFID card endings', () => {
  it('retires fresh stock with attribution, and a replay restates the first retirement', async () => {
    const { id } = await registerCard(nextTestUid());
    const first = await postAsAdmin(`/rfid-cards/${id}/retire`);
    expect(first.status).toBe(200);
    expect(first.body.card).toMatchObject({ stockStatus: 'retired', displayState: 'RETIRED' });
    expect(first.body.card.retiredAt).not.toBeNull();

    const replay = await postAsAdmin(`/rfid-cards/${id}/retire`);
    expect(replay.status).toBe(200);
    expect(replay.body.card.retiredAt).toBe(first.body.card.retiredAt);

    const row = fixture.rfid.cards.find((card) => card.id === id);
    expect(row?.retiredBy).toBe(admin.id);
    expect(row?.retiredByRole).toBe('admin');
  });

  it('voids fresh stock without attribution, and a replay restates it', async () => {
    const { id } = await registerCard(nextTestUid());
    const first = await postAsAdmin(`/rfid-cards/${id}/void`);
    expect(first.status).toBe(200);
    expect(first.body.card).toMatchObject({ stockStatus: 'voided', displayState: 'VOIDED' });

    const replay = await postAsAdmin(`/rfid-cards/${id}/void`);
    expect(replay.status).toBe(200);

    const row = fixture.rfid.cards.find((card) => card.id === id);
    expect(row?.retiredAt).toBeNull();
    expect(row?.retiredBy).toBeNull();
  });

  it.each(['lost', 'retire', 'disable', 'void'] as const)(
    'offers %s on a card nobody is holding',
    async (action) => {
      // The office's ruling of 2026-11-24. Spare plastic is not a card with one button on it: the
      // drawer's stock answers the same four writes as the plastic in a student's pocket, because the
      // question is about the card and not about who was named on it.
      const { id } = await registerCard(nextTestUid());
      const response = await postAsAdmin(`/rfid-cards/${id}/${action}`);

      expect(response.status).toBe(200);
      expect(response.body.card).toMatchObject({
        stockStatus: { lost: 'lost', retire: 'retired', disable: 'disabled', void: 'voided' }[
          action
        ],
      });
      // Nothing is written to the ledger for a credential that was never made.
      expect(fixture.rfid.assignments).toHaveLength(0);
    },
  );

  it.each(['lost', 'retire', 'void'] as const)(
    'ends a held credential as retired when the office presses %s on its card',
    async (action) => {
      // The ruling's own words about the ledger: the card takes the button's word and the assignment
      // takes one word for what the office did to a credential, whichever button came first. So the
      // row is a retirement, attributed and timed, and the `lost` button writes no loss metadata -
      // the assignment-level `report-lost` route is the only writer of that trio.
      const live = await liveAssignment();
      const response = await postAsAdmin(`/rfid-cards/${live.cardId}/${action}`);
      expect(response.status).toBe(200);
      expect(response.body.card).toMatchObject({
        stockStatus: { lost: 'lost', retire: 'retired', void: 'voided' }[action],
      });

      const row = fixture.rfid.assignments.find((candidate) => candidate.id === live.assignmentId);
      expect(row?.status).toBe('retired');
      expect(row?.retiredBy).toBe(admin.id);
      expect(row?.retiredByRole).toBe('admin');
      expect(row?.retiredAt).not.toBeNull();
      expect(row?.lostAt).toBeNull();
    },
  );

  it.each(['lost', 'retire', 'disable', 'void'] as const)(
    "offers %s on a visitor's pass like the spare stock it is",
    async (action) => {
      // Plastic the office kept back still leaves the office, and the register would trap it
      // otherwise: a status with no exit is a card that can only be lost. The button's word lands on
      // the card alone - a pass has no credential behind it to end.
      const pass = await postAsAdmin('/rfid-cards', { uid: nextTestUid(), visitorPass: true });
      const id = pass.body.card.id as string;

      const first = await postAsAdmin(`/rfid-cards/${id}/${action}`);
      expect(first.status).toBe(200);
      expect(first.body.card).toMatchObject({
        stockStatus: {
          lost: 'lost',
          retire: 'retired',
          disable: 'disabled',
          void: 'voided',
        }[action],
      });

      expect((await postAsAdmin(`/rfid-cards/${id}/${action}`)).status).toBe(200);
    },
  );

  it('refuses the four buttons on plastic the office has already closed', async () => {
    // The three statuses with one door each and the one with no door at all. A lost card is
    // recovered, a disabled or voided card is re-instated, a retired card is history: none of them is
    // a card the office is deciding about today, so none of them takes a button it did not press.
    const lost = await liveAssignment();
    expect((await postAsAdmin(`/rfid-assignments/${lost.assignmentId}/report-lost`)).status).toBe(
      200,
    );
    const disabled = await liveAssignment(maria.email);
    expect((await postAsAdmin(`/rfid-cards/${disabled.cardId}/disable`)).status).toBe(200);
    const voided = await registerCard(nextTestUid());
    expect((await postAsAdmin(`/rfid-cards/${voided.id}/void`)).status).toBe(200);
    const retired = await registerCard(nextTestUid());
    expect((await postAsAdmin(`/rfid-cards/${retired.id}/retire`)).status).toBe(200);

    const codes = {
      lost: 'RFID_CARD_NOT_LOSABLE',
      retire: 'RFID_CARD_NOT_RETIRABLE',
      disable: 'RFID_CARD_NOT_DISABLEABLE',
      void: 'RFID_CARD_NOT_VOIDABLE',
    } as const;
    const produced = { lost: 'lost', retire: 'retired', disable: 'disabled', void: 'voided' };

    const closed = [
      { cardId: lost.cardId, as: 'lost' },
      { cardId: disabled.cardId, as: 'disabled' },
      { cardId: voided.id, as: 'voided' },
      { cardId: retired.id, as: 'retired' },
    ];

    for (const target of closed) {
      for (const action of Object.keys(codes) as (keyof typeof codes)[]) {
        // The button whose own word the row already carries is a restatement rather than a refusal -
        // the office pressed it because the screen had not answered - so it is skipped here and
        // asserted on its own below.
        if (produced[action] === target.as) continue;

        const response = await postAsAdmin(`/rfid-cards/${target.cardId}/${action}`);
        expect(response.status).toBe(409);
        expect(response.body.error.code).toBe(codes[action]);
        expect(response.body.error.message).toContain('a future');
      }
    }

    for (const [cardId, action] of [
      [lost.cardId, 'lost'],
      [disabled.cardId, 'disable'],
      [voided.id, 'void'],
      [retired.id, 'retire'],
    ] as const) {
      expect((await postAsAdmin(`/rfid-cards/${cardId}/${action}`)).status).toBe(200);
    }
  });

  it('answers 404 for a card that is not in the register', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    expect((await postAsAdmin(`/rfid-cards/${missing}/retire`)).status).toBe(404);
    expect((await postAsAdmin(`/rfid-cards/${missing}/void`)).status).toBe(404);
  });
});

describe('RFID switch-offs and the two doors back to the shelf', () => {
  // One switch and two ways back (the rulings of 2026-11-23 and of 2026-11-24): a card the office
  // switches off keeps the name it was given, and the two writes that end its service put the plastic
  // on the shelf rather than back in a pocket. None of the three writes the card's own `retired_*`
  // trio, which the register reserves for a retirement of the plastic itself - but Re-instate closes a
  // live assignment, and that row is a retirement and does carry it.
  it('switches off a card a student holds and leaves the assignment live', async () => {
    const live = await liveAssignment();
    const first = await postAsAdmin(`/rfid-cards/${live.cardId}/disable`);

    expect(first.status).toBe(200);
    expect(first.body.card).toMatchObject({
      id: live.cardId,
      stockStatus: 'disabled',
      displayState: 'DISABLED',
    });
    expectNoCanonicalUidEcho(first.body, live.uid);

    const ledger = await request(app)
      .get(`${API}/rfid-assignments`)
      .query({ studentId: juan.studentId, status: 'assigned' })
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(ledger.status).toBe(200);
    expect(ledger.body.total).toBe(1);

    const replay = await postAsAdmin(`/rfid-cards/${live.cardId}/disable`);
    expect(replay.status).toBe(200);
    expect(replay.body.card).toMatchObject({ stockStatus: 'disabled' });

    const row = fixture.rfid.cards.find((card) => card.id === live.cardId);
    expect(row?.retiredAt).toBeNull();
    expect(row?.retiredBy).toBeNull();
  });

  it('switches off spare plastic and a visitor’s pass too', async () => {
    // The owner's ruling of 2026-11-24 reverses the one from 2026-11-23 that let only a worn card be
    // switched off: Disable is a statement about the plastic, so the office can put a card it has
    // decided not to hand out out of service. Nothing lands in the ledger, because a card nobody holds
    // has no credential to leave live.
    const spare = await registerCard(nextTestUid());
    const pass = await postAsAdmin('/rfid-cards', { uid: nextTestUid(), visitorPass: true });

    for (const cardId of [spare.id, pass.body.card.id as string]) {
      const response = await postAsAdmin(`/rfid-cards/${cardId}/disable`);
      expect(response.status).toBe(200);
      expect(response.body.card).toMatchObject({
        stockStatus: 'disabled',
        displayState: 'DISABLED',
      });
    }

    expect(fixture.rfid.assignments).toHaveLength(0);
  });

  it('re-instates a switched-off card onto the shelf and ends the credential it left live', async () => {
    // The way out of `disabled` is the drawer, not the pocket: the plastic comes back available to
    // somebody, and the row that named this holder closes as a retirement in the same write, so the
    // move cannot leave a credential pointing at spare stock.
    const live = await liveAssignment();
    expect((await postAsAdmin(`/rfid-cards/${live.cardId}/disable`)).status).toBe(200);

    const back = await postAsAdmin(`/rfid-cards/${live.cardId}/reinstate`);
    expect(back.status).toBe(200);
    expect(back.body.card).toMatchObject({
      id: live.cardId,
      stockStatus: 'in_stock',
      displayState: 'UNASSIGNED',
    });
    expectNoCanonicalUidEcho(back.body, live.uid);

    const ended = fixture.rfid.assignments.find((row) => row.id === live.assignmentId);
    expect(ended?.status).toBe('retired');
    expect(ended?.retiredBy).toBe(admin.id);
    expect(ended?.retiredByRole).toBe('admin');
    expect(ended?.retiredAt).not.toBeNull();

    // Only the card's status moved, and no trio was written on it: the register attributes a
    // retirement of the plastic, and this write retired a credential rather than the card.
    const card = fixture.rfid.cards.find((row) => row.id === live.cardId);
    expect(card?.retiredAt).toBeNull();
    expect(card?.retiredBy).toBeNull();

    const replay = await postAsAdmin(`/rfid-cards/${live.cardId}/reinstate`);
    expect(replay.status).toBe(200);
    expect(replay.body.card.stockStatus).toBe('in_stock');

    // The old holder is free of the plastic and of the row, so the office can hand them a card again.
    const spareUid = nextTestUid();
    await registerCard(spareUid);
    const next = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      uid: spareUid,
    });
    expect(next.status).toBe(201);
  });

  it('re-instates a voided card, and the register still knows the UID', async () => {
    // The second door, and the reversal `20261123000007` refused as final. A void is the office losing
    // confidence in plastic it wrote off, and the correction is the same row put away again rather
    // than a new one claiming a second card with the same UID exists.
    const uid = nextTestUid();
    const { id } = await registerCard(uid);
    expect((await postAsAdmin(`/rfid-cards/${id}/void`)).status).toBe(200);

    const back = await postAsAdmin(`/rfid-cards/${id}/reinstate`);
    expect(back.status).toBe(200);
    expect(back.body.card).toMatchObject({ stockStatus: 'in_stock' });

    // Back on the shelf means the UID reads as unissued plastic again: the register answers the scan
    // with the card it already holds instead of refusing it as spent.
    const rescan = await postAsAdmin('/rfid-cards', { uid });
    expect(rescan.status).toBe(200);
    expect(rescan.body.card.id).toBe(id);
    expect(fixture.rfid.cards).toHaveLength(1);
  });

  it('refuses to re-instate plastic the office has not switched off or written off', async () => {
    // Three refusals, one sentence: Re-instate is the door out of `disabled` and `voided` only. A lost
    // card has Recover, a retired card has nothing, and a worn card has never left to come back from.
    const spare = await registerCard(nextTestUid());
    const live = await liveAssignment();
    const lost = await liveAssignment(maria.email);
    expect((await postAsAdmin(`/rfid-assignments/${lost.assignmentId}/report-lost`)).status).toBe(
      200,
    );
    const retired = await registerCard(nextTestUid());
    expect((await postAsAdmin(`/rfid-cards/${retired.id}/retire`)).status).toBe(200);

    for (const cardId of [live.cardId, lost.cardId, retired.id]) {
      const response = await postAsAdmin(`/rfid-cards/${cardId}/reinstate`);
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('RFID_CARD_NOT_REINSTATEABLE');
      expect(response.body.error.message).toContain('disabled or voided');
    }

    // Stock is the one other answer, and it is the same answer the button gave a moment ago: the row
    // already sits where the write would put it, so the office is told so rather than refused.
    const restated = await postAsAdmin(`/rfid-cards/${spare.id}/reinstate`);
    expect(restated.status).toBe(200);
    expect(restated.body.card).toMatchObject({ stockStatus: 'in_stock' });
  });

  it('keeps a switched-off card off the shelf and its holder off a second card', async () => {
    // The point of the ruling: `disabled` is the credential off, not the plastic free. The student
    // still holds it, so the partial unique index the assign write leans on still has their name on
    // it, and the drawer cannot offer it out again.
    const live = await liveAssignment();
    expect((await postAsAdmin(`/rfid-cards/${live.cardId}/disable`)).status).toBe(200);

    const spareUid = nextTestUid();
    await registerCard(spareUid);
    const second = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      uid: spareUid,
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('RFID_STUDENT_HAS_LIVE_ASSIGNMENT');

    const shelf = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ stockStatus: 'in_stock' })
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(shelf.status).toBe(200);
    expect(shelf.body.total).toBe(1);
    expect(shelf.body.items[0]).toMatchObject({ stockStatus: 'in_stock' });
  });

  it('ends the assignment of a switched-off card and takes the card with it', async () => {
    // A credential the office switched off is still a credential: reporting the loss of that card, or
    // retiring it, ends the ledger row as it would for one that kept working. The guard lets
    // `disabled` reach `lost` and `retired` for exactly this reason.
    const lost = await liveAssignment();
    expect((await postAsAdmin(`/rfid-cards/${lost.cardId}/disable`)).status).toBe(200);
    const loss = await postAsAdmin(`/rfid-assignments/${lost.assignmentId}/report-lost`);
    expect(loss.status).toBe(200);
    expect(loss.body.assignment).toMatchObject({ status: 'lost' });
    expect(loss.body.card).toMatchObject({ stockStatus: 'lost', displayState: 'LOST' });

    const retired = await liveAssignment(maria.email);
    expect((await postAsAdmin(`/rfid-cards/${retired.cardId}/disable`)).status).toBe(200);
    const ending = await postAsAdmin(`/rfid-assignments/${retired.assignmentId}/retire`);
    expect(ending.status).toBe(200);
    expect(ending.body.card).toMatchObject({ stockStatus: 'retired' });
  });

  it('returns a found card to the shelf and keeps the ended assignment ended', async () => {
    const live = await liveAssignment();
    expect((await postAsAdmin(`/rfid-assignments/${live.assignmentId}/report-lost`)).status).toBe(
      200,
    );

    const found = await postAsAdmin(`/rfid-cards/${live.cardId}/mark-found`);
    expect(found.status).toBe(200);
    expect(found.body.card).toMatchObject({
      id: live.cardId,
      stockStatus: 'in_stock',
      displayState: 'UNASSIGNED',
    });
    expectNoCanonicalUidEcho(found.body, live.uid);

    const replay = await postAsAdmin(`/rfid-cards/${live.cardId}/mark-found`);
    expect(replay.status).toBe(200);
    expect(replay.body.card.stockStatus).toBe('in_stock');

    // A return is not a reactivation: the loss stays in the ledger, attributed to the officer who
    // reported it, and the plastic is on the shelf with nobody's name on it.
    const ledger = await request(app)
      .get(`${API}/rfid-assignments`)
      .query({ studentId: juan.studentId })
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(ledger.body.total).toBe(1);
    expect(ledger.body.items[0]).toMatchObject({ id: live.assignmentId, status: 'lost' });
  });

  it('hands a found card to the next student as a fresh assignment', async () => {
    const live = await liveAssignment();
    expect((await postAsAdmin(`/rfid-assignments/${live.assignmentId}/report-lost`)).status).toBe(
      200,
    );
    expect((await postAsAdmin(`/rfid-cards/${live.cardId}/mark-found`)).status).toBe(200);
    await verify(maria.studentId);

    const response = await postAsAdmin('/rfid-assignments', {
      studentNumber: maria.number,
      uid: live.uid,
    });
    expect(response.status).toBe(201);
    expect(response.body.assignment).toMatchObject({
      cardId: live.cardId,
      studentId: maria.studentId,
      status: 'assigned',
      replacementOfAssignmentId: null,
    });
  });

  it('refuses to mark found a card the office never reported lost', async () => {
    const live = await liveAssignment();
    const { id: spareId } = await registerCard(nextTestUid());
    expect((await postAsAdmin(`/rfid-cards/${spareId}/retire`)).status).toBe(200);

    for (const cardId of [live.cardId, spareId]) {
      const response = await postAsAdmin(`/rfid-cards/${cardId}/mark-found`);
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('RFID_CARD_NOT_LOST');
    }
  });

  it('answers 404 on each of the status writes for a card that is not in the register', async () => {
    // The id travels in the URL and nothing else, so a row the register never held has to be refused
    // before any lifecycle question is asked about it.
    const missing = '00000000-0000-4000-8000-000000000000';
    for (const action of ['disable', 'lost', 'reinstate', 'mark-found']) {
      expect((await postAsAdmin(`/rfid-cards/${missing}/${action}`)).status).toBe(404);
    }
  });
});

describe('RFID assignment', () => {
  it('assigns fresh stock to a verified student and reports the pair', async () => {
    const uid = nextTestUid();
    const { id: cardId } = await registerCard(uid);
    await verify(juan.studentId);

    const response = await postAsAdmin('/rfid-assignments', { studentNumber: juan.number, uid });
    expect(response.status).toBe(201);
    expect(response.body.assignment).toMatchObject({
      cardId,
      studentId: juan.studentId,
      status: 'assigned',
      displayState: 'ACTIVE',
      uidDisplay: displayUid(uid),
      replacementOfAssignmentId: null,
    });
    expect(response.body.card).toMatchObject({ id: cardId, stockStatus: 'assigned' });
    expectNoCanonicalUidEcho(response.body, uid);

    const row = fixture.rfid.assignments.find((row) => row.id === response.body.assignment.id);
    expect(row?.assignedBy).toBe(admin.id);
    expect(row?.assignedByRole).toBe('admin');
  });

  it('assigns a card named by its inventory row, which is how the shelf reaches the write', async () => {
    // The owner's ruling of 2026-11-23 puts every unassigned card in the assign panel, and the row
    // carries its own id as well as its number - so either way of naming it is offered. Both paths land
    // on the same locked row and the same decision, which is what the identical 201 below has to show.
    const uid = nextTestUid();
    const { id: cardId } = await registerCard(uid);
    await verify(juan.studentId);

    const response = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      cardId,
    });
    expect(response.status).toBe(201);
    expect(response.body.assignment).toMatchObject({
      cardId,
      studentId: juan.studentId,
      status: 'assigned',
      uidDisplay: displayUid(uid),
    });
    expect(response.body.card).toMatchObject({ id: cardId, stockStatus: 'assigned' });
    expectNoCanonicalUidEcho(response.body, uid);
  });

  it('answers 404 for an inventory row that is not in the register', async () => {
    const response = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      cardId: '00000000-0000-4000-8000-000000000000',
    });
    expect(response.status).toBe(404);
  });

  it('refuses a body that names the card both by UID and by row', async () => {
    // One piece of plastic, two ways to point at it. A body that does both asks the server to choose
    // between two claims, so it answers 422 and writes nothing.
    const uid = nextTestUid();
    const { id: cardId } = await registerCard(uid);

    const response = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      uid,
      cardId,
    });
    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'cardId' })]),
    );
    expect(fixture.rfid.assignments).toHaveLength(0);
  });

  it('refuses a body that names the card neither way', async () => {
    const response = await postAsAdmin('/rfid-assignments', { studentNumber: juan.number });
    expect(response.status).toBe(422);
    expect(fixture.rfid.assignments).toHaveLength(0);
  });

  it("refuses a visitor's pass: plastic on the visitor shelf does not go out to a name", async () => {
    const uid = nextTestUid();
    const pass = await postAsAdmin('/rfid-cards', { uid, visitorPass: true });
    expect(pass.status).toBe(201);
    await verify(juan.studentId);

    const byUid = await postAsAdmin('/rfid-assignments', { studentNumber: juan.number, uid });
    expect(byUid.status).toBe(409);
    expect(byUid.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');

    const byRow = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      cardId: pass.body.card.id,
    });
    expect(byRow.status).toBe(409);
    expect(byRow.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
    expect(fixture.rfid.assignments).toHaveLength(0);
  });

  it('refuses a student whose account is not verified', async () => {
    const uid = nextTestUid();
    await registerCard(uid);
    const response = await postAsAdmin('/rfid-assignments', { studentNumber: juan.number, uid });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_STUDENT_NOT_ELIGIBLE');
  });

  it('refuses a withdrawn roster row', async () => {
    const uid = nextTestUid();
    await registerCard(uid);
    await verify(maria.studentId);
    // No implemented route writes `students.deleted_at`; the harness hook stands in for it.
    fixture.auth.deleteStudent(maria.studentId);

    const response = await postAsAdmin('/rfid-assignments', { studentNumber: maria.number, uid });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_STUDENT_NOT_ELIGIBLE');
  });

  it('refuses a second live assignment for the same student', async () => {
    await liveAssignment();
    const second = nextTestUid();
    await registerCard(second);

    const response = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      uid: second,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_STUDENT_HAS_LIVE_ASSIGNMENT');
    expect(fixture.rfid.assignments.filter((row) => row.status === 'assigned')).toHaveLength(1);
  });

  it('refuses a card another student is already holding', async () => {
    const live = await liveAssignment();
    await verify(maria.studentId);

    const response = await postAsAdmin('/rfid-assignments', {
      studentNumber: maria.number,
      uid: live.uid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
  });

  it.each(['lost', 'retired', 'voided'] as const)(
    'refuses a %s card with RFID_CARD_NOT_ASSIGNABLE',
    async (ending) => {
      const uid = nextTestUid();
      const { id } = await registerCard(uid);
      if (ending === 'lost') {
        // A card only becomes lost through an assignment's loss, so earn it that way.
        await verify(maria.studentId);
        const assigned = await postAsAdmin('/rfid-assignments', {
          studentNumber: maria.number,
          uid,
        });
        expect(assigned.status).toBe(201);
        const lost = await postAsAdmin(
          `/rfid-assignments/${assigned.body.assignment.id}/report-lost`,
        );
        expect(lost.status).toBe(200);
      } else {
        const action = ending === 'retired' ? 'retire' : 'void';
        expect((await postAsAdmin(`/rfid-cards/${id}/${action}`)).status).toBe(200);
      }

      await verify(juan.studentId);
      const response = await postAsAdmin('/rfid-assignments', { studentNumber: juan.number, uid });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
    },
  );

  it('answers 404 for an unregistered UID and for a number the roster does not hold', async () => {
    const unknownUid = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      uid: nextTestUid(),
    });
    expect(unknownUid.status).toBe(404);

    const uid = nextTestUid();
    await registerCard(uid);
    const unknownStudent = await postAsAdmin('/rfid-assignments', {
      studentNumber: '2026-99999',
      uid,
    });
    expect(unknownStudent.status).toBe(404);
    expect(fixture.rfid.assignments).toHaveLength(0);
  });

  it('answers a mistyped student number with the roster format sentence, not a 404', async () => {
    // The office types this at the counter, so the number being wrong is a typo rather than a
    // missing record: the shared format rule fires before any row is looked up, which is what keeps
    // a transposed digit from reading as "this student does not exist".
    const uid = nextTestUid();
    await registerCard(uid);

    const response = await postAsAdmin('/rfid-assignments', {
      studentNumber: '20260-0001',
      uid,
    });
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain('YYYY-NNNNN');
    expect(fixture.rfid.assignments).toHaveLength(0);
  });

  it('lists assignments newest first, with the student and the card’s number', async () => {
    const live = await liveAssignment();
    const response = await request(app)
      .get(`${API}/rfid-assignments`)
      .query({ studentId: juan.studentId, status: 'assigned' })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);
    expect(response.body.items[0]).toMatchObject({
      id: live.assignmentId,
      studentNumber: juan.number,
      studentName: 'Juan Dela Cruz',
      status: 'assigned',
      // The holder's account, live: the RFID list marks the name beside it, and an assignment can
      // outlive the login behind it.
      accountStatus: 'verified',
    });
    expectNoCanonicalUidEcho(response.body, live.uid);
  });

  it('finds a credential by the student wearing it, by number or by part of a name', async () => {
    // The card inventory is read by UID because a UID names plastic; this ledger names people, and
    // the office at the counter has a student in front of it, not a number on the back of a card.
    const juanLive = await liveAssignment();
    await liveAssignment(maria.email);

    const byNumber = await request(app)
      .get(`${API}/rfid-assignments`)
      .query({ search: juan.number })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(byNumber.status).toBe(200);
    expect(byNumber.body.total).toBe(1);
    expect(byNumber.body.items[0].id).toBe(juanLive.assignmentId);
    expectNoCanonicalUidEcho(byNumber.body, juanLive.uid);

    // Partly typed and in lower case: the search is a substring of the name the row prints, and the
    // case the office types is not the case the roster holds.
    const byName = await request(app)
      .get(`${API}/rfid-assignments`)
      .query({ search: 'sant' })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(byName.status).toBe(200);
    expect(byName.body.items).toHaveLength(1);
    expect(byName.body.items[0].studentName).toBe('Maria Santos');

    const nobody = await request(app)
      .get(`${API}/rfid-assignments`)
      .query({ search: 'Del Pilar' })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(nobody.status).toBe(200);
    expect(nobody.body).toMatchObject({ items: [], total: 0 });
  });
});

describe('RFID replacement', () => {
  it('keeps the predecessor, retires its card, and links the successor', async () => {
    const live = await liveAssignment();
    const newUid = nextTestUid();
    const { id: newCardId } = await registerCard(newUid);

    const response = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: juan.studentId,
      uid: newUid,
    });

    expect(response.status).toBe(200);
    expect(response.body.assignment).toMatchObject({
      cardId: newCardId,
      studentId: juan.studentId,
      status: 'assigned',
      replacementOfAssignmentId: live.assignmentId,
    });
    expect(response.body.predecessor).toMatchObject({
      id: live.assignmentId,
      status: 'replaced',
      displayState: 'REPLACED',
    });
    expect(response.body.predecessorCard).toMatchObject({
      id: live.cardId,
      stockStatus: 'retired',
    });
    expect(response.body.card).toMatchObject({ id: newCardId, stockStatus: 'assigned' });
    expectNoCanonicalUidEcho(response.body, live.uid);
    expectNoCanonicalUidEcho(response.body, newUid);

    // History is preserved: both rows exist, and the predecessor keeps its own attribution.
    const predecessor = fixture.rfid.assignments.find((row) => row.id === live.assignmentId);
    expect(predecessor?.status).toBe('replaced');
    expect(predecessor?.assignedBy).toBe(admin.id);
    expect(fixture.rfid.assignments).toHaveLength(2);
    expect(fixture.rfid.assignments.filter((row) => row.status === 'assigned')).toHaveLength(1);
  });

  it('refuses a body that names a different student than the assignment holds', async () => {
    const live = await liveAssignment();
    const newUid = nextTestUid();
    await registerCard(newUid);
    // Verified, so the refusal under test is the identity precondition and not the eligibility gate
    // that is checked first under the student lock.
    await verify(maria.studentId);

    const response = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: maria.studentId,
      uid: newUid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_ASSIGNMENT_IDENTITY_MISMATCH');
    expect(fixture.rfid.assignments).toHaveLength(1);
  });

  it('refuses the card already in the student’s hands', async () => {
    const live = await liveAssignment();
    const response = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: juan.studentId,
      uid: live.uid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_SAME_CARD');
  });

  it('refuses to replace an assignment that already ended', async () => {
    const live = await liveAssignment();
    expect((await postAsAdmin(`/rfid-assignments/${live.assignmentId}/retire`)).status).toBe(200);

    const newUid = nextTestUid();
    await registerCard(newUid);
    const response = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: juan.studentId,
      uid: newUid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_ASSIGNMENT_NOT_ACTIVE');
  });

  it('refuses a replacement card that is not fresh stock', async () => {
    const live = await liveAssignment();
    const spareUid = nextTestUid();
    const { id: spareId } = await registerCard(spareUid);
    expect((await postAsAdmin(`/rfid-cards/${spareId}/void`)).status).toBe(200);

    const response = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: juan.studentId,
      uid: spareUid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
  });

  it("refuses a visitor's pass as the replacement card", async () => {
    // `in_stock` alone is assignable plastic, and the replacement path is an assignment wearing
    // another hat: a pass that swapped onto a student would leave the front desk short of a card it
    // was told to keep back.
    const live = await liveAssignment();
    const passUid = nextTestUid();
    const pass = await postAsAdmin('/rfid-cards', { uid: passUid, visitorPass: true });
    expect(pass.status).toBe(201);

    const response = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: juan.studentId,
      uid: passUid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
  });

  it('answers 404 for an unknown assignment and for an unregistered replacement UID', async () => {
    const missing = await postAsAdmin(
      '/rfid-assignments/00000000-0000-4000-8000-000000000000/replace',
      { studentId: juan.studentId, uid: nextTestUid() },
    );
    expect(missing.status).toBe(404);

    const live = await liveAssignment();
    const unknownCard = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: juan.studentId,
      uid: nextTestUid(),
    });
    expect(unknownCard.status).toBe(404);
  });
});

describe('RFID assignment endings', () => {
  it('reports a loss on the assignment and the card together, and replays as a restatement', async () => {
    const live = await liveAssignment();
    const first = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/report-lost`);

    expect(first.status).toBe(200);
    expect(first.body.assignment).toMatchObject({ status: 'lost', displayState: 'LOST' });
    expect(first.body.assignment.lostAt).not.toBeNull();
    expect(first.body.card).toMatchObject({
      id: live.cardId,
      stockStatus: 'lost',
      displayState: 'LOST',
    });

    const replay = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/report-lost`);
    expect(replay.status).toBe(200);
    expect(replay.body.assignment.lostAt).toBe(first.body.assignment.lostAt);

    // W-3: the loss metadata lives on the assignment; the card row has no loss columns at all.
    const assignment = fixture.rfid.assignments.find((row) => row.id === live.assignmentId);
    expect(assignment?.lostBy).toBe(admin.id);
    expect(assignment?.lostByRole).toBe('admin');
    const card = fixture.rfid.cards.find((row) => row.id === live.cardId);
    expect(card).not.toHaveProperty('lostAt');
    expect(card?.retiredAt).toBeNull();
  });

  it('retires an assignment and its card with attribution, and replays as a restatement', async () => {
    const live = await liveAssignment();
    const first = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/retire`);

    expect(first.status).toBe(200);
    expect(first.body.assignment).toMatchObject({ status: 'retired', displayState: 'RETIRED' });
    expect(first.body.card).toMatchObject({ stockStatus: 'retired' });

    const replay = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/retire`);
    expect(replay.status).toBe(200);
    expect(replay.body.assignment.retiredAt).toBe(first.body.assignment.retiredAt);

    const card = fixture.rfid.cards.find((row) => row.id === live.cardId);
    expect(card?.retiredBy).toBe(admin.id);
  });

  it('refuses to report lost on a retired assignment and to retire a lost one', async () => {
    const a = await liveAssignment();
    expect((await postAsAdmin(`/rfid-assignments/${a.assignmentId}/retire`)).status).toBe(200);
    const lostOnRetired = await postAsAdmin(`/rfid-assignments/${a.assignmentId}/report-lost`);
    expect(lostOnRetired.status).toBe(409);
    expect(lostOnRetired.body.error.code).toBe('RFID_ASSIGNMENT_NOT_ACTIVE');

    // A fresh student earns a second live credential; juan's ended one is no obstacle.
    const b = await liveAssignment(maria.email);
    expect((await postAsAdmin(`/rfid-assignments/${b.assignmentId}/report-lost`)).status).toBe(200);
    const retireOnLost = await postAsAdmin(`/rfid-assignments/${b.assignmentId}/retire`);
    expect(retireOnLost.status).toBe(409);
    expect(retireOnLost.body.error.code).toBe('RFID_ASSIGNMENT_NOT_ACTIVE');
  });

  it('refuses to end a replaced assignment again', async () => {
    const live = await liveAssignment();
    const newUid = nextTestUid();
    await registerCard(newUid);
    expect(
      (
        await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
          studentId: juan.studentId,
          uid: newUid,
        })
      ).status,
    ).toBe(200);

    for (const ending of ['retire', 'report-lost']) {
      const response = await postAsAdmin(`/rfid-assignments/${live.assignmentId}/${ending}`);
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('RFID_ASSIGNMENT_NOT_ACTIVE');
    }
  });

  it('answers 404 for an assignment that is not in the ledger', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    expect((await postAsAdmin(`/rfid-assignments/${missing}/retire`)).status).toBe(404);
    expect((await postAsAdmin(`/rfid-assignments/${missing}/report-lost`)).status).toBe(404);
  });

  it('lets a student whose credential ended receive a new one', async () => {
    const first = await liveAssignment();
    expect((await postAsAdmin(`/rfid-assignments/${first.assignmentId}/report-lost`)).status).toBe(
      200,
    );

    const secondUid = nextTestUid();
    await registerCard(secondUid);
    const second = await postAsAdmin('/rfid-assignments', {
      studentNumber: juan.number,
      uid: secondUid,
    });
    expect(second.status).toBe(201);
    expect(second.body.assignment.replacementOfAssignmentId).toBeNull();
  });
});

/**
 * The retired register, on its own read.
 *
 * The office's question at the shelf is "which cards did we take out of service, and when" - and the
 * inventory list answers neither: it is ordered by registration date and says nothing about who ended a
 * card. So `/rfid-cards/retired` exists as its own read, and these tests hold what makes it different
 * rather than what it shares with the register (a UID that arrives whole belongs to the display helper
 * and is proved across every surface below).
 *
 * The ordering, like the students' ledger, is a SQL `ORDER BY retired_at desc, id desc` that the fake
 * only stands in for; the pause between two retirements is what turns a membership assertion into one
 * about arrangement. The real ordering, and the `ON DELETE SET NULL` that blanks `retired_by`, belong
 * to `rfid-retired-read-integration.test.ts`.
 */
describe('the retired register read', () => {
  function retired(query = '', token: string) {
    return request(app)
      .get(`${API}/rfid-cards/retired${query}`)
      .set('Authorization', `Bearer ${token}`);
  }

  /** Distinct moments for the retirements a paging test sorts, since a Date is millisecond resolution. */
  function pause(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 5));
  }

  it('lists the retired plastic with the name of the act that ended it', async () => {
    const token = await adminToken();
    const uid = nextTestUid();
    const { id } = await registerCard(uid);
    expect((await postAsAdmin(`/rfid-cards/${id}/retire`)).status).toBe(200);

    const response = await retired('', token);

    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toMatchObject({
      uidDisplay: displayUid(uid),
      stockStatus: 'retired',
      displayState: 'RETIRED',
      retiredByFullName: 'R. Registrar',
    });
    expect(response.body).toMatchObject({ page: 1, perPage: 20, total: 1, totalPages: 1 });
    expect(response.body.items[0].retiredAt).not.toBeNull();
    expectNoCanonicalUidEcho(response.body, uid);
  });

  it('answers a shelf with nothing retired on it with an empty page', async () => {
    const token = await adminToken();
    const { id } = await registerCard(nextTestUid());
    await postAsAdmin(`/rfid-cards/${id}/void`);

    const response = await retired('', token);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      items: [],
      page: 1,
      perPage: 20,
      total: 0,
      totalPages: 1,
    });
  });

  it('keeps every other ending on the register, where it has always been read', async () => {
    const token = await adminToken();
    const ended = nextTestUid();
    const struck = nextTestUid();
    const sitting = nextTestUid();

    const retiredId = (await registerCard(ended)).id;
    const voidedId = (await registerCard(struck)).id;
    await registerCard(sitting);

    expect((await postAsAdmin(`/rfid-cards/${retiredId}/retire`)).status).toBe(200);
    expect((await postAsAdmin(`/rfid-cards/${voidedId}/void`)).status).toBe(200);

    const response = await retired('', token);

    // The owner's ruling of 2026-11-30: this shelf is retired plastic only. A void was struck before
    // the card went out and a lost card is still in somebody's hand, and both stay where the register
    // lists them - so exactly one of three cards that left the shelf appears here.
    expect(response.body.items.map((row: { uidDisplay: string }) => row.uidDisplay)).toEqual([
      displayUid(ended),
    ]);
    expect(response.body.total).toBe(1);
  });

  it('keeps the retirement and loses the name when the administrator left the file', async () => {
    // A second office account, so the first can still ask. The departure itself is the one fact
    // supplied by hand: nothing in this build deletes a login from the inside, and the fake has no
    // foreign key to fire, so the missing row is what PostgreSQL's SET NULL leaves behind.
    const otherEmail = 'registrar2@rh-sti.edu.ph';
    fixture.auth.addUser(
      userRow({
        id: '3c3d0e1f-2a3b-4c5d-9e8f-1a2b3c4d5e6f',
        email: otherEmail,
        passwordHash: storedHash,
        role: 'admin',
        fullName: 'A. Assistant',
      }),
    );

    const uid = nextTestUid();
    const { id } = await registerCard(uid);
    expect(
      (
        await request(app)
          .post(`${API}/rfid-cards/${id}/retire`)
          .set('Authorization', `Bearer ${await bearerToken(app, otherEmail)}`)
          .send()
      ).status,
    ).toBe(200);

    fixture.auth.users.splice(
      fixture.auth.users.findIndex((row) => row.email === otherEmail),
      1,
    );

    const response = await retired('', await adminToken());

    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toMatchObject({ retiredByFullName: null });
  });

  it('pages the endings newest first and counts the ones it did not send', async () => {
    const token = await adminToken();
    const older = nextTestUid();
    const newer = nextTestUid();

    const firstId = (await registerCard(older)).id;
    await postAsAdmin(`/rfid-cards/${firstId}/retire`);
    await pause();
    const secondId = (await registerCard(newer)).id;
    await postAsAdmin(`/rfid-cards/${secondId}/retire`);

    const page1 = await retired('?page=1&perPage=1', token);

    expect(page1.body).toMatchObject({ page: 1, perPage: 1, total: 2, totalPages: 2 });
    expect(page1.body.items.map((row: { uidDisplay: string }) => row.uidDisplay)).toEqual([
      displayUid(newer),
    ]);

    const page2 = await retired('?page=2&perPage=1', token);
    expect(page2.body.items.map((row: { uidDisplay: string }) => row.uidDisplay)).toEqual([
      displayUid(older),
    ]);
  });
});

describe('erasing a retired card', () => {
  /**
   * Delete forever at the shelf.
   *
   * The ruling of 2026-11-30 widens the erase from the request to the plastic: a retired card goes with
   * everything that named it - the credentials cut from it, the visitor passes booked on it, the taps made
   * with it. What does not go is the history a newer card carries: the card somebody was replaced with
   * points back at its predecessor, and that link belongs to the newer credential, not to the plastic.
   *
   * The two notices the shelf shows before the button is pressed are read here because the same predicates
   * answer them; that the transaction re-reads them under the card's lock, and that the register's own
   * guards fall only for the statement holding the erasure ticket, belongs to
   * `rfid-erasure-integration.test.ts`. A fake has no guard to open.
   */
  async function retiredPage() {
    return request(app)
      .get(`${API}/rfid-cards/retired`)
      .set('Authorization', `Bearer ${await adminToken()}`);
  }

  async function erase(cardId: string) {
    return request(app)
      .delete(`${API}/rfid-cards/${cardId}/purge`)
      .set('Authorization', `Bearer ${await adminToken()}`);
  }

  /** Shelf plastic registered for the front desk, then booked to a visitor through the desk's own route. */
  async function bookedPass(): Promise<{ uid: string; cardId: string }> {
    const uid = nextTestUid();
    const card = await request(app)
      .post(`${API}/rfid-cards`)
      .set('Authorization', `Bearer ${await adminToken()}`)
      .send({ uid, visitorPass: true });
    expect(card.status).toBe(201);

    const now = Date.now();
    const booked = await request(app)
      .post(`${API}/visitors`)
      .set('Authorization', `Bearer ${await adminToken()}`)
      .send({
        uid,
        fullName: 'Tres Ocampo',
        host: 'Campus Director',
        purpose: 'Transcript request',
        presentedIdType: 'passport',
        presentedIdNumber: '1234 567A',
        validFrom: new Date(now - 60_000).toISOString(),
        validUntil: new Date(now + 6 * 3_600_000).toISOString(),
      });
    expect(booked.status).toBe(201);

    return { uid, cardId: card.body.card.id as string };
  }

  /** One door of the office's own provisioning, and a tap made through it. */
  function tapAtGate(uid: string) {
    const { device, secret } = fixture.campus.addDevice({ direction: 'in' });
    return request(app)
      .post(`${API}/campus/scans`)
      .set(DEVICE_ID_HEADER, device.id)
      .set(DEVICE_KEY_HEADER, secret)
      .send({ uid });
  }

  it('erases retired plastic together with the visit booked on it and the taps made with it', async () => {
    const { uid, cardId } = await bookedPass();
    expect((await tapAtGate(uid)).status).toBe(200);
    expect((await postAsAdmin(`/rfid-cards/${cardId}/retire`)).status).toBe(200);

    const before = await retiredPage();
    expect(before.body.items).toHaveLength(1);
    expect(before.body.items[0]).toMatchObject({ hasSuccessor: false, hasVisits: true });

    const response = await erase(cardId);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      purged: true,
      uidDisplay: displayUid(uid),
      assignmentsErased: 0,
      visitsErased: 1,
      eventsErased: 1,
    });
    expectNoCanonicalUidEcho(response.body, uid);

    expect(fixture.rfid.cards.some((row) => row.id === cardId)).toBe(false);
    expect(fixture.campus.visitors).toHaveLength(0);
    expect(fixture.campus.events).toHaveLength(0);
    expect((await retiredPage()).body).toMatchObject({ items: [], total: 0 });
  });

  it('leaves a tap it cannot name in the gate log', async () => {
    // Plastic never registered at all, so the row carries no card to erase from - the same reach the SQL
    // has, where `campus_events.card_id` is null on an unknown card's tap.
    const stranger = nextTestUid();
    expect((await tapAtGate(stranger)).status).toBe(200);

    const { cardId } = await bookedPass();
    expect((await postAsAdmin(`/rfid-cards/${cardId}/retire`)).status).toBe(200);

    const response = await erase(cardId);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ visitsErased: 1, eventsErased: 0 });
    expect(fixture.campus.events).toHaveLength(1);
    expect(fixture.campus.events[0]?.uidNormalized).toBe(stranger);
  });

  it.each(['lost', 'void', 'disable'] as const)(
    'refuses to erase plastic the office ended with %s, because the shelf is retired plastic only',
    async (action) => {
      const { id } = await registerCard(nextTestUid());
      expect((await postAsAdmin(`/rfid-cards/${id}/${action}`)).status).toBe(200);

      const response = await erase(id);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('CONFLICT');
      expect(response.body.error.message).toMatch(/only a retired card can be erased/u);
      expect(fixture.rfid.cards.some((row) => row.id === id)).toBe(true);
    },
  );

  it('refuses plastic that never left the shelf and plastic still in a pocket', async () => {
    const sitting = await registerCard(nextTestUid());
    const live = await liveAssignment();

    const never = await erase(sitting.id);
    const worn = await erase(live.cardId);

    expect(never.status).toBe(409);
    expect(never.body.error.message).toMatch(/This card is "in_stock"/u);
    expect(worn.status).toBe(409);
    expect(worn.body.error.message).toMatch(/This card is "assigned"/u);
    expect(fixture.rfid.cards).toHaveLength(2);
    expect(fixture.rfid.assignments).toHaveLength(1);
  });

  it('keeps a replaced card on file while the newer credential points back at it', async () => {
    const live = await liveAssignment();
    const newUid = nextTestUid();
    const { id: newerCardId } = await registerCard(newUid);
    expect(
      (
        await postAsAdmin(`/rfid-assignments/${live.assignmentId}/replace`, {
          studentId: juan.studentId,
          uid: newUid,
        })
      ).status,
    ).toBe(200);

    const page = await retiredPage();
    expect(page.body.items.map((row: { uidDisplay: string }) => row.uidDisplay)).toEqual([
      displayUid(live.uid),
    ]);
    expect(page.body.items[0].hasSuccessor).toBe(true);

    const refused = await erase(live.cardId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('RFID_CARD_HAS_SUCCESSOR');
    expect(fixture.rfid.cards.some((row) => row.id === live.cardId)).toBe(true);
    expect(fixture.rfid.assignments).toHaveLength(2);

    // The refusal names the office's next move, and it works: erasing the newer card takes the link with
    // it, which is the only way the predecessor ever becomes erasable.
    expect((await postAsAdmin(`/rfid-cards/${newerCardId}/retire`)).status).toBe(200);
    expect((await erase(newerCardId)).status).toBe(200);

    const predecessor = await erase(live.cardId);
    expect(predecessor.status).toBe(200);
    expect(predecessor.body).toMatchObject({ purged: true, assignmentsErased: 1 });
    expect(fixture.rfid.cards).toHaveLength(0);
    expect(fixture.rfid.assignments).toHaveLength(0);
  });

  it('answers a card that was never registered, and one already erased, with 404', async () => {
    const missing = await erase('00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('RFID card was not found.');

    const { id } = await registerCard(nextTestUid());
    await postAsAdmin(`/rfid-cards/${id}/retire`);
    expect((await erase(id)).status).toBe(200);

    // Not a restatement: the second call asks about a row that is gone, and an erase that answered
    // "purged" twice would be claiming work it did not do.
    expect((await erase(id)).status).toBe(404);
  });

  it('offers the erase on retired plastic nobody replaced and nobody booked', async () => {
    const { id } = await registerCard(nextTestUid());
    await postAsAdmin(`/rfid-cards/${id}/retire`);

    const page = await retiredPage();
    expect(page.body.items[0]).toMatchObject({ hasSuccessor: false, hasVisits: false });
  });
});

describe('RFID authorization and the student surface', () => {
  const adminRoutes: ReadonlyArray<{
    method: 'get' | 'post' | 'delete';
    path: string;
    body?: object;
  }> = [
    { method: 'post', path: '/rfid-cards', body: { uid: '04A89123' } },
    { method: 'get', path: '/rfid-cards' },
    { method: 'get', path: '/rfid-cards/retired' },
    { method: 'delete', path: '/rfid-cards/00000000-0000-4000-8000-000000000000/purge' },
    { method: 'post', path: '/rfid-cards/00000000-0000-4000-8000-000000000000/retire' },
    { method: 'post', path: '/rfid-cards/00000000-0000-4000-8000-000000000000/void' },
    { method: 'post', path: '/rfid-cards/00000000-0000-4000-8000-000000000000/disable' },
    { method: 'post', path: '/rfid-cards/00000000-0000-4000-8000-000000000000/lost' },
    { method: 'post', path: '/rfid-cards/00000000-0000-4000-8000-000000000000/reinstate' },
    { method: 'post', path: '/rfid-cards/00000000-0000-4000-8000-000000000000/mark-found' },
    {
      method: 'post',
      path: '/rfid-assignments',
      body: { studentNumber: juan.number, uid: '04A89123' },
    },
    { method: 'get', path: '/rfid-assignments' },
    {
      method: 'post',
      path: '/rfid-assignments/00000000-0000-4000-8000-000000000000/replace',
      body: { studentId: juan.studentId, uid: '04A89123' },
    },
    { method: 'post', path: '/rfid-assignments/00000000-0000-4000-8000-000000000000/retire' },
    { method: 'post', path: '/rfid-assignments/00000000-0000-4000-8000-000000000000/report-lost' },
  ];

  it.each(adminRoutes)('$method $path answers 403 to a student', async ({ method, path, body }) => {
    const token = await tokenFor(juan.email);
    const call = request(app)[method](`${API}${path}`).set('Authorization', `Bearer ${token}`);
    const response = body === undefined ? await call : await call.send(body);
    expect(response.status).toBe(403);
  });

  it.each(adminRoutes)(
    '$method $path answers 401 without a token',
    async ({ method, path, body }) => {
      const call = request(app)[method](`${API}${path}`);
      const response = body === undefined ? await call : await call.send(body);
      expect(response.status).toBe(401);
    },
  );

  it('keeps RFID out of /me entirely, even for a student holding a live credential', async () => {
    const live = await liveAssignment();
    const response = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(response.status).toBe(200);
    const text = JSON.stringify(response.body);
    expect(text).not.toContain('rfid');
    expect(text).not.toContain(live.uid);
    expect(text).not.toContain(live.assignmentId);
  });
});
