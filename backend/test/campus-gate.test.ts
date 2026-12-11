import express, { type Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Actor } from '../src/http/request-context.js';
import type {
  CampusDevice,
  OwnLogFilter,
  TimelineFilter,
} from '../src/modules/campus/repository.js';
import {
  DEVICE_ID_HEADER,
  DEVICE_KEY_HEADER,
  createCampusRouter,
} from '../src/modules/campus/routes.js';
import { createCampusService } from '../src/modules/campus/service.js';
import type { FakeDeviceSeed } from './support/fake-campus-repository.js';
import { jpegBuffer } from './support/image-fixtures.js';
import {
  API,
  bearerToken,
  makeTestApp,
  people,
  testPasswordHash,
  type TestApp,
} from './support/make-test-app.js';

/**
 * The gate as an HTTP surface: what a door may say, what it gets back, and who may watch.
 *
 * Four properties run through this file, and each is the kind a later edit quietly breaks.
 *
 * - **The reader states the plastic and nothing else.** The direction on an answer comes from the
 *   device row, so a body that *does* name a direction, a time and a student is asserted to lose all
 *   three on the trip. A firmware file with a stale key is a corridor queue; a firmware file that
 *   chooses its own direction is a false record of who was in the building.
 * - **A refusal is an answer.** Unknown, switched-off, lost, unbooked, expired and closed all reach 200
 *   with `recorded: true`, and only the swallowed repeat tap reaches 200 with `recorded: false` - so the
 *   suite counts which refusals leave a row as carefully as it checks the words beside them.
 * - **Both halves of a bad credential are one 401**, byte-identical, and it comes before any query.
 * - **The feed is the office's.** A wall of student names and faces stands behind two role checks.
 *
 * Every state is earned through the routes the office uses: a card is registered, handed over,
 * switched off, retired or reported lost by the same calls, and a picture comes from the student's own
 * upload. The one fact supplied by hand is a visitor's booking (`fixture.campus.issuePass`), because
 * this phase ships the visitor table and deliberately no visitor desk yet.
 *
 * What a fake cannot model - the transaction, `FOR SHARE`, the debounce measured on
 * `transaction_timestamp()`, and the append-only guard on the ledger - belongs to the PostgreSQL suite.
 */

const { juan, maria, admin } = people;

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await testPasswordHash();
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
  tokens.clear();
});

/** Cached for the same reason `rfid.test.ts` caches them: the credential routes are throttled. */
const tokens = new Map<string, string>();
async function tokenFor(email: string): Promise<string> {
  const cached = tokens.get(email);
  if (cached !== undefined) return cached;

  const token = await bearerToken(app, email);
  tokens.set(email, token);
  return token;
}
const adminToken = () => tokenFor(admin.email);

async function postAsAdmin(path: string, body?: Record<string, unknown>) {
  const call = request(app)
    .post(`${API}${path}`)
    .set('Authorization', `Bearer ${await adminToken()}`);
  return body === undefined ? call.send() : call.send(body);
}

async function verifyAccount(): Promise<void> {
  const response = await request(app)
    .patch(`${API}/students/${juan.studentId}/account`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send({ status: 'verified' });
  expect(response.status).toBe(200);
}

/** A distinct canonical UID per call, so no test's register collides with another's. */
let uidCounter = 0;
function nextTestUid(): string {
  uidCounter += 1;
  return `04A8${uidCounter.toString(16).padStart(4, '0').toUpperCase()}`;
}

async function registerCard(uid = nextTestUid(), visitorPass = false): Promise<string> {
  const response = await postAsAdmin(
    '/rfid-cards',
    visitorPass ? { uid, visitorPass: true } : { uid },
  );
  expect(response.status).toBe(201);
  return response.body.card.id as string;
}

/** The same write, answering with the number the gate reads instead of the row it made. */
async function registerCardUid(uid = nextTestUid(), visitorPass = false): Promise<string> {
  await registerCard(uid, visitorPass);
  return uid;
}

/** Register, verify through the real route, assign: the credential a student is actually wearing. */
async function wearCard(): Promise<string> {
  const uid = nextTestUid();
  await registerCard(uid);
  await verifyAccount();
  const response = await postAsAdmin('/rfid-assignments', { studentNumber: juan.number, uid });
  expect(response.status).toBe(201);
  return uid;
}

/** One door, registered the way the CLI does it: the caller keeps the key, the row keeps a digest. */
type Door = { device: CampusDevice; secret: string };
function gate(seed: FakeDeviceSeed): Door {
  return fixture.campus.addDevice(seed);
}

function tap(door: Door, body: Record<string, unknown>, on: Express = app) {
  return request(on)
    .post(`${API}/campus/scans`)
    .set(DEVICE_ID_HEADER, door.device.id)
    .set(DEVICE_KEY_HEADER, door.secret)
    .send(body);
}

/** The whole number as the desk reads it: every two digits joined, nothing withheld. */
function displayUid(uid: string): string {
  return (uid.match(/.{2}/gu) ?? []).join('-');
}

/** Two taps a few milliseconds apart are two moments the feed can be ordered on. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

const PASS_WINDOW = {
  validFrom: () => new Date(Date.now() - 60_000),
  validUntil: () => new Date(Date.now() + 6 * 3_600_000),
};

describe('a student at a door', () => {
  it('opens the gate for a card the office handed to a verified student', async () => {
    const uid = await wearCard();
    const door = gate({ direction: 'in', name: 'Main gate', location: 'Frontage road' });

    const response = await tap(door, { uid });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outcome: 'accepted',
      refusal: null,
      recorded: true,
      direction: 'in',
      directionLabel: 'IN',
      message: 'Welcome, Juan Dela Cruz.',
      uidDisplay: displayUid(uid),
      holder: { kind: 'student', name: 'Juan Dela Cruz', number: '2026-00001' },
    });
    expect(fixture.campus.events).toHaveLength(1);
    expect(fixture.campus.events[0]).toMatchObject({
      outcome: 'accepted',
      direction: 'in',
      deviceName: 'Main gate',
      deviceLocation: 'Frontage road',
    });
  });

  it('answers the two doors with their own two directions', async () => {
    // The brief's rule, made visible: one student, one card, and each passage is a fact about the
    // door it was tapped at.
    const uid = await wearCard();
    const entrance = gate({ direction: 'in' });
    const exit = gate({ direction: 'out' });

    const inward = await tap(entrance, { uid });
    const outward = await tap(exit, { uid });

    expect(inward.body).toMatchObject({ direction: 'in', directionLabel: 'IN' });
    expect(outward.body).toMatchObject({
      direction: 'out',
      directionLabel: 'OUT',
      message: 'Goodbye, Juan Dela Cruz.',
    });
    expect(fixture.campus.events.map((event) => event.direction)).toEqual(['in', 'out']);
  });

  it('throws away a direction, a time and a student the reader tried to send', async () => {
    const uid = await wearCard();
    const door = gate({ direction: 'out' });
    const before = Date.now();

    const response = await tap(door, {
      uid,
      direction: 'in',
      occurredAt: '2020-01-01T00:00:00.000Z',
      timestamp: 1_577_836_800,
      studentId: juan.studentId,
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: 'accepted', direction: 'out' });

    const event = fixture.campus.events[0];
    expect(event?.direction).toBe('out');
    // A back-dated row is a student who was in the building before the doors opened.
    const stamped = new Date(event?.occurredAt ?? 0).getTime();
    expect(stamped).toBeGreaterThanOrEqual(before - 1_000);
    expect(stamped).toBeLessThan(before + 60_000);
    expect(JSON.stringify(response.body)).not.toContain('2020-01-01');
  });

  it('knows the same plastic in another spelling', async () => {
    // A reader prints `04:A8:..` or `04A8..` depending on the library it was written against, and the
    // gate cannot ask it to pick one: the one normaliser the office register uses decides.
    const uid = await wearCard();
    const door = gate({ direction: 'in' });

    const colonised = (uid.match(/.{2}/gu) ?? []).join(':').toLowerCase();
    const response = await tap(door, { uid: colonised });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: 'accepted', uidDisplay: displayUid(uid) });
  });

  it('names a holder only for a tap it accepted', async () => {
    // The reader is in a corridor and whoever is standing at it may not be the person the card's row
    // names, so a refusal answers with its sentence and no name beside it.
    const uid = await registerCardUid();
    const door = gate({ direction: 'in' });

    const response = await tap(door, { uid });

    expect(response.body).toMatchObject({ outcome: 'rejected', refusal: 'card_inactive' });
    expect(response.body.holder).toBeNull();
    expect(response.body.message).toBe('This card is not in use.');
  });

  it('offers the monitor a picture only after the account has one', async () => {
    const uid = await wearCard();
    await tap(gate({ direction: 'in' }), { uid });

    const bare = await request(app)
      .get(`${API}/campus/events`)
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(bare.body.items[0]).toMatchObject({ hasPhotograph: false, photoStudentId: null });

    // The student's own upload route, because a picture is a fact about the account and no fixture of
    // mine is allowed to invent one.
    const upload = await request(app)
      .post(`${API}/students/${juan.studentId}/profile-photo`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`)
      .attach('file', jpegBuffer(), 'holiday-photo.jpg');
    expect(upload.status).toBe(200);

    await tap(gate({ direction: 'out' }), { uid });
    const after = await request(app)
      .get(`${API}/campus/events`)
      .query({ direction: 'out' })
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(after.body.items[0]).toMatchObject({
      hasPhotograph: true,
      photoStudentId: juan.studentId,
    });
  });
});

describe('plastic the gate will not open for', () => {
  it('records a card the register never saw, and says so in one sentence', async () => {
    const door = gate({ direction: 'in' });

    const response = await tap(door, { uid: '04A8FFFF99332211' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'unknown_card',
      message: 'This card is not in the register.',
      recorded: true,
      holder: null,
    });
    // A stranger with a printed UID has to leave a trace, or the feed is only a list of people who
    // got in.
    expect(fixture.campus.events).toHaveLength(1);
    expect(fixture.campus.events[0]?.refusal).toBe('unknown_card');
  });

  const closedPlastic: [string, (uid: string) => Promise<void>][] = [
    ['spare stock on the shelf', (uid) => registerCard(uid).then(() => undefined)],
    [
      'a card the office switched off',
      async (uid) => {
        const cardId = await registerCard(uid);
        await verifyAccount();
        await postAsAdmin('/rfid-assignments', { studentNumber: juan.number, uid });
        expect((await postAsAdmin(`/rfid-cards/${cardId}/disable`)).status).toBe(200);
      },
    ],
    [
      'retired plastic',
      async (uid) => {
        const cardId = await registerCard(uid);
        expect((await postAsAdmin(`/rfid-cards/${cardId}/retire`)).status).toBe(200);
      },
    ],
    [
      'a voided card',
      async (uid) => {
        const cardId = await registerCard(uid);
        expect((await postAsAdmin(`/rfid-cards/${cardId}/void`)).status).toBe(200);
      },
    ],
  ];

  it.each(closedPlastic)('refuses %s as card_inactive', async (_label, prepare) => {
    const uid = nextTestUid();
    await prepare(uid);
    const door = gate({ direction: 'in' });

    const response = await tap(door, { uid });

    expect(response.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'card_inactive',
      message: 'This card is not in use.',
      recorded: true,
    });
  });

  it('refuses a card its own register says is lost', async () => {
    const uid = await wearCard();
    const cardId = fixture.rfid.cards.find((card) => card.uidNormalized === uid)?.id;
    if (!cardId) throw new Error('the assignment fixture left no card row');
    expect((await postAsAdmin(`/rfid-cards/${cardId}/lost`)).status).toBe(200);

    const response = await tap(gate({ direction: 'in' }), { uid });

    expect(response.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'card_lost',
      message: 'This card is reported lost.',
    });
  });

  it('refuses a pass on the visitor shelf that nobody is booked behind', async () => {
    // `no_holder` is the refusal for registered plastic whose holder record is missing: the desk
    // printed passes it never wrote a name against.
    const uid = nextTestUid();
    await registerCard(uid, true);

    const response = await tap(gate({ direction: 'in' }), { uid });

    expect(response.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'no_holder',
      message: 'No one holds this card.',
      recorded: true,
    });
  });

  it('lets a booked visitor through and names who they came to see', async () => {
    const uid = nextTestUid();
    const cardId = await registerCard(uid, true);
    fixture.campus.issuePass({
      fullName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      validFrom: PASS_WINDOW.validFrom(),
      validUntil: PASS_WINDOW.validUntil(),
    });

    const response = await tap(gate({ direction: 'in', name: 'Front desk' }), { uid });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outcome: 'accepted',
      refusal: null,
      recorded: true,
      direction: 'in',
      message: 'Visitor in: Tres Ocampo.',
      holder: { kind: 'visitor', name: 'Tres Ocampo', number: null },
    });

    const feed = await request(app)
      .get(`${API}/campus/events`)
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(feed.body.items[0]).toMatchObject({
      holderKind: 'visitor',
      holderLabel: 'Visitor',
      holderName: 'Tres Ocampo',
      studentNumber: null,
      host: 'Registrar',
      purpose: 'Transcript request',
      hasPhotograph: false,
    });
  });

  it('refuses a pass whose window has closed', async () => {
    const uid = nextTestUid();
    const cardId = await registerCard(uid, true);
    fixture.campus.issuePass({
      fullName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      validFrom: new Date(Date.now() - 2 * 86_400_000),
      validUntil: new Date(Date.now() - 3_600_000),
    });

    const response = await tap(gate({ direction: 'out' }), { uid });

    expect(response.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'pass_expired',
      message: 'This visitor pass has expired.',
      recorded: true,
    });
  });

  it('refuses a pass the desk took back while its window is still open', async () => {
    const uid = nextTestUid();
    const cardId = await registerCard(uid, true);
    const pass = fixture.campus.issuePass({
      fullName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      validFrom: PASS_WINDOW.validFrom(),
      validUntil: PASS_WINDOW.validUntil(),
    });

    const opened = await tap(gate({ direction: 'in', name: 'Front desk' }), { uid });
    expect(opened.body).toMatchObject({ outcome: 'accepted' });

    fixture.campus.closePass(pass.id, 'returned');
    const closed = await tap(gate({ direction: 'out', name: 'Front desk' }), { uid });

    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'pass_closed',
      message: 'This visitor pass is no longer valid.',
      recorded: true,
      holder: null,
    });
  });

  it('refuses revoked plastic in its own words, not the expired ones', async () => {
    const uid = nextTestUid();
    const cardId = await registerCard(uid, true);
    const pass = fixture.campus.issuePass({
      fullName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      validFrom: new Date(Date.now() - 2 * 86_400_000),
      validUntil: new Date(Date.now() - 3_600_000),
    });

    // The window ran out first and the office cancelled it afterwards: the decision is the newer fact,
    // and the screen has to say "no longer valid" rather than point the guard at a visit that is over.
    fixture.campus.closePass(pass.id, 'revoked');
    const response = await tap(gate({ direction: 'in' }), { uid });

    expect(response.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'pass_closed',
      message: 'This visitor pass is no longer valid.',
    });
  });

  it('opens the gate for the next visitor the returned card goes out to', async () => {
    const uid = nextTestUid();
    const cardId = await registerCard(uid, true);
    const handed = fixture.campus.issuePass({
      fullName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      validFrom: new Date(Date.now() - 3 * 86_400_000),
      validUntil: new Date(Date.now() - 2 * 86_400_000),
    });

    fixture.campus.closePass(handed.id, 'returned');
    fixture.campus.issuePass({
      fullName: 'Perla Santos',
      host: 'Campus Director',
      purpose: 'Meeting',
      rfidCardId: cardId,
      validFrom: PASS_WINDOW.validFrom(),
      validUntil: PASS_WINDOW.validUntil(),
    });

    const response = await tap(gate({ direction: 'in' }), { uid });

    expect(response.body).toMatchObject({
      outcome: 'accepted',
      refusal: null,
      message: 'Visitor in: Perla Santos.',
      holder: { kind: 'visitor', name: 'Perla Santos' },
    });
  });
});

describe('the same card twice', () => {
  it('swallows a repeat tap and writes nothing', async () => {
    const uid = await wearCard();
    const door = gate({ direction: 'in', dedupeSeconds: 60 });

    const first = await tap(door, { uid });
    const second = await tap(door, { uid });

    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      outcome: 'rejected',
      refusal: 'duplicate',
      recorded: false,
      message: 'Already recorded just now.',
      direction: 'in',
      holder: null,
    });
    // The time on the answer is the passage that counts, not a fresh stamp for a row never written.
    expect(second.body.occurredAt).toBe(first.body.occurredAt);
    expect(fixture.campus.events).toHaveLength(1);
  });

  it('swallows the repeat of a refusal too', async () => {
    // Otherwise a card left on a reader buries the feed, and a genuine refusal from the same plastic
    // is the row the office needs to see.
    const uid = await wearCard();
    const cardId = fixture.rfid.cards.find((card) => card.uidNormalized === uid)?.id;
    if (!cardId) throw new Error('the assignment fixture left no card row');
    expect((await postAsAdmin(`/rfid-cards/${cardId}/lost`)).status).toBe(200);
    const door = gate({ direction: 'in' });

    await tap(door, { uid });
    const again = await tap(door, { uid });

    expect(again.body.refusal).toBe('duplicate');
    expect(fixture.campus.events).toHaveLength(1);
  });

  it('gives each door its own window', async () => {
    // The debounce belongs to the device row, so the same card at the two gates is two passages - a
    // student who walks in and straight back out is reported as what they did.
    const uid = await wearCard();
    const entrance = gate({ direction: 'in', dedupeSeconds: 60 });
    const exit = gate({ direction: 'out', dedupeSeconds: 60 });

    await tap(entrance, { uid });
    const outward = await tap(exit, { uid });

    expect(outward.body).toMatchObject({ outcome: 'accepted', recorded: true, direction: 'out' });
    expect(fixture.campus.events).toHaveLength(2);
  });

  it('opens again once the door’s own window has passed', async () => {
    // One second rather than the default, and a second tap 1.2s later: the window is a number on the
    // device row, not a constant in the service.
    const uid = await wearCard();
    const door = gate({ direction: 'in', dedupeSeconds: 1 });

    await tap(door, { uid });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const later = await tap(door, { uid });

    expect(later.body).toMatchObject({ outcome: 'accepted', recorded: true });
    expect(fixture.campus.events).toHaveLength(2);
  });
});

describe('who may speak to the gate', () => {
  it('refuses a caller with no credential at all', async () => {
    const body = { uid: '04A8FFFF99332211' };

    const nothing = await request(app).post(`${API}/campus/scans`).send(body);
    const half = await request(app)
      .post(`${API}/campus/scans`)
      .set(DEVICE_ID_HEADER, '6f1d2c3b-4a59-4b0c-9d8e-7f6a5b4c3d2e')
      .send(body);

    for (const response of [nothing, half]) {
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('CAMPUS_DEVICE_UNAUTHORIZED');
    }
    expect(fixture.campus.events).toHaveLength(0);
  });

  it('answers a stranger key and an unknown device with the same 401', async () => {
    const door = gate({ direction: 'in' });
    const body = { uid: '04A8FFFF99332211' };

    const strangerKey = await tap({ device: door.device, secret: 'not-the-cli-printed' }, body);
    const noSuchDevice = await request(app)
      .post(`${API}/campus/scans`)
      .set(DEVICE_ID_HEADER, '00000000-0000-4000-8000-000000000000')
      .set(DEVICE_KEY_HEADER, door.secret)
      .send(body);

    expect(strangerKey.status).toBe(401);
    expect(noSuchDevice.status).toBe(401);
    // Telling the two halves apart is the free reconnaissance a key guess needs, so both answers are
    // the same sentence and the same code.
    expect(strangerKey.body).toEqual(noSuchDevice.body);
    expect(fixture.campus.events).toHaveLength(0);
  });

  it('never reaches the register for a device id that is not a uuid', async () => {
    // A typo in a firmware file would otherwise answer with a driver error on a `uuid` column and a
    // 500 in the corridor.
    const probe = vi.spyOn(fixture.campus, 'findDevice');

    const response = await request(app)
      .post(`${API}/campus/scans`)
      .set(DEVICE_ID_HEADER, 'entrance')
      .set(DEVICE_KEY_HEADER, 'whatever')
      .send({ uid: '04A8FFFF99332211' });

    expect(response.status).toBe(401);
    expect(probe).not.toHaveBeenCalled();
  });

  it('reads no bearer token, so a signed-in student is still not a door', async () => {
    const response = await request(app)
      .post(`${API}/campus/scans`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`)
      .send({ uid: '04A8FFFF99332211' });

    expect(response.status).toBe(401);
  });

  it('keeps the key and its digest out of every answer', async () => {
    const uid = await wearCard();
    const door = gate({ direction: 'in' });

    const scan = await tap(door, { uid });
    const feed = await request(app)
      .get(`${API}/campus/events`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    for (const body of [scan.body, feed.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(door.secret);
      expect(text).not.toContain(door.device.secretDigest);
    }
    // The answer carries the display form, never the storage form the office cannot paste back.
    expect(JSON.stringify(feed.body)).not.toContain(uid);
  });

  it('refuses a UID that is not a UID once the door has proved itself', async () => {
    const door = gate({ direction: 'in' });

    const tooShort = await tap(door, { uid: '04A' });

    expect(tooShort.status).toBe(422);
    expect(tooShort.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'uid' })]),
    );
    expect(fixture.campus.events).toHaveLength(0);
  });

  it('checks the credential before it looks at the card number', async () => {
    // An unauthenticated caller does not get to learn whether its string is a card number at all:
    // that 422 would confirm the shape of a valid tap to anyone with a curl.
    const door = gate({ direction: 'in' });

    const response = await tap({ device: door.device, secret: 'wrong' }, { uid: '04A' });

    expect(response.status).toBe(401);
  });
});

describe('one reader, flooded', () => {
  /**
   * The router on a bare server, because the ceiling comes from the environment and the unit suite
   * runs with it raised - the same reason auth-http stands up its own app to reach a 429.
   */
  function gateOnly(scanAttemptsPerWindow: number): Express {
    const server = express();
    server.use(express.json());
    server.use(
      API,
      createCampusRouter({
        service: serviceOf(),
        scanAttemptsPerWindow,
        // No account is ever named here, which is the safe direction: the flood tests tap a door,
        // and the one student-scoped route on this server refuses rather than inventing a subject.
        resolveStudentIdOfUser: async () => null,
      }),
    );
    return server;
  }

  function serviceOf() {
    return createCampusService({ repository: fixture.campus });
  }

  it('answers 429 past the ceiling a reader has', async () => {
    const uid = await wearCard();
    const door = gate({ direction: 'in' });
    // A different UID per tap, so the refusal under test is the limiter and not the debounce window.
    const uids = [uid, nextTestUid(), nextTestUid(), nextTestUid()];
    const server = gateOnly(2);

    const answers = [];
    for (const one of uids) answers.push(await tap(door, { uid: one }, server));

    expect(answers.slice(0, 2).map((response) => response.status)).toEqual([200, 200]);
    expect(answers[2]?.status).toBe(429);
    expect(answers[2]?.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(answers[3]?.status).toBe(429);
    expect(fixture.campus.events).toHaveLength(2);
  });

  it('counts each reader separately, so a busy gate cannot lock the building', async () => {
    // Two readers behind one switch and one address: an address-keyed counter would spend the exit's
    // allowance at the entrance and then refuse the door that did nothing.
    const uid = await wearCard();
    const entrance = gate({ direction: 'in' });
    const exit = gate({ direction: 'out' });
    const server = gateOnly(2);

    await tap(entrance, { uid }, server);
    await tap(entrance, { uid: nextTestUid() }, server);
    const thirdAtEntrance = await tap(entrance, { uid: nextTestUid() }, server);
    const atExit = await tap(exit, { uid: nextTestUid() }, server);

    expect(thirdAtEntrance.status).toBe(429);
    expect(atExit.status).toBe(200);
  });
});

describe('the monitoring feed', () => {
  it('stands behind the office role', async () => {
    const noToken = await request(app).get(`${API}/campus/events`);
    const student = await request(app)
      .get(`${API}/campus/events`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);
    const office = await request(app)
      .get(`${API}/campus/events`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(noToken.status).toBe(401);
    expect(student.status).toBe(403);
    expect(office.status).toBe(200);
  });

  it('repeats the role check inside the service', async () => {
    // Defence in depth, and the only way to reach it: a route that lost its middleware still cannot
    // hand the wall of names to a student.
    const service = createCampusService({ repository: fixture.campus });
    const caller: Actor = { userId: juan.id, role: 'student', studentId: juan.studentId };

    await expect(service.feed(caller, { limit: 50 })).rejects.toMatchObject({
      status: 403,
      message: 'Only the office can watch the gates.',
    });
  });

  it('lists the newest taps first, with what the screen draws', async () => {
    const uid = await wearCard();
    const entrance = gate({ direction: 'in', name: 'Main gate' });
    const exit = gate({ direction: 'out', name: 'Side exit' });
    const passUid = nextTestUid();
    const cardId = await registerCard(passUid, true);
    fixture.campus.issuePass({
      fullName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      validFrom: PASS_WINDOW.validFrom(),
      validUntil: PASS_WINDOW.validUntil(),
    });

    await tap(entrance, { uid });
    await settle();
    await tap(gate({ direction: 'in', name: 'Second gate' }), { uid: nextTestUid() });
    await settle();
    const last = await tap(exit, { uid: passUid });

    const feed = await request(app)
      .get(`${API}/campus/events`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(feed.status).toBe(200);
    expect(feed.body.items).toHaveLength(3);
    expect(new Date(feed.body.items[0].occurredAt).getTime()).toBeGreaterThan(
      new Date(feed.body.items[1].occurredAt).getTime(),
    );
    expect(feed.body.latestAt).toBe(last.body.occurredAt);
    expect(feed.body.items.map((item: { outcome: string }) => item.outcome)).toEqual([
      'accepted',
      'rejected',
      'accepted',
    ]);

    const oldest = feed.body.items[2];
    expect(oldest).toMatchObject({
      direction: 'in',
      directionLabel: 'IN',
      outcome: 'accepted',
      refusal: null,
      refusalMessage: null,
      holderKind: 'student',
      holderLabel: 'Student',
      holderName: 'Juan Dela Cruz',
      studentNumber: '2026-00001',
      deviceName: 'Main gate',
    });
    expect(oldest.id).toBeTruthy();
    expect(oldest.uidDisplay).toBe(displayUid(uid));
  });

  it('narrows to one door, one answer or one kind of holder', async () => {
    const uid = await wearCard();
    const entrance = gate({ direction: 'in' });
    const exit = gate({ direction: 'out' });
    const passUid = nextTestUid();
    const cardId = await registerCard(passUid, true);
    fixture.campus.issuePass({
      fullName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      validFrom: PASS_WINDOW.validFrom(),
      validUntil: PASS_WINDOW.validUntil(),
    });

    await tap(entrance, { uid });
    await settle();
    await tap(exit, { uid });
    await settle();
    await tap(exit, { uid: nextTestUid() });
    await settle();
    await tap(entrance, { uid: passUid });

    const query = async (over: Record<string, string>) => {
      const response = await request(app)
        .get(`${API}/campus/events`)
        .query(over)
        .set('Authorization', `Bearer ${await adminToken()}`);
      expect(response.status).toBe(200);
      return response.body.items.map((item: { direction: string; holderKind: string | null }) => ({
        direction: item.direction,
        holderKind: item.holderKind,
      }));
    };

    expect(await query({ direction: 'out' })).toEqual([
      { direction: 'out', holderKind: null },
      { direction: 'out', holderKind: 'student' },
    ]);
    expect(await query({ holderKind: 'visitor' })).toEqual([
      { direction: 'in', holderKind: 'visitor' },
    ]);
    expect(await query({ outcome: 'rejected' })).toEqual([{ direction: 'out', holderKind: null }]);
  });

  it('caps the page rather than paging through it', async () => {
    const door = gate({ direction: 'in' });
    for (let tapNumber = 0; tapNumber < 3; tapNumber += 1) {
      await tap(door, { uid: nextTestUid() });
    }

    const capped = await request(app)
      .get(`${API}/campus/events`)
      .query({ limit: 2 })
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(capped.body.items).toHaveLength(2);
    // The wall shows two rows, and the newest one is still what `latestAt` names.
    expect(capped.body.latestAt).toBe(capped.body.items[0].occurredAt);

    const whole = await request(app)
      .get(`${API}/campus/events`)
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(whole.body.items).toHaveLength(3);

    for (const limit of ['0', '201', '-1', 'abc']) {
      const refused = await request(app)
        .get(`${API}/campus/events`)
        .query({ limit })
        .set('Authorization', `Bearer ${await adminToken()}`);
      expect(refused.status).toBe(422);
    }
  });

  it('answers a quiet building with no rows and no time', async () => {
    const feed = await request(app)
      .get(`${API}/campus/events`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(feed.body).toEqual({ items: [], latestAt: null });
  });
});

/**
 * The gate log: the office's question about one person, and the document that question becomes.
 *
 * The wall above answers "who is in the building", which is why it has no search box, no names in a
 * query string and no ceiling worth counting to. Everything this block pins is the opposite read - the
 * one that is asked *about somebody* and then put on paper for a registrar - and the four properties that
 * matter about it are:
 *
 * - **Whichever of the three boxes the office types in, it finds the same person.** A student number
 *   whole or in part, a name case-blind, or the number on the plastic in whatever spelling the photo of
 *   a card happens to have arrived in. The UID branch is the one that cannot be delegated to a holder
 *   join, because the search the office most wants answered - a stranger's card at the door - is a row
 *   with no holder on it.
 * - **A refusal is in the answer.** The ruling was that a refused tap is the reason for asking, so the
 *   log keeps it, names it with the gate's own sentence, and groups it under the plastic rather than
 *   under a person the gate never identified.
 * - **The two date boxes mean whole days.** Local midnight on the first day, and the midnight after the
 *   last, so the office that types one date into both boxes gets that day and not the day up to its
 *   first second.
 * - **The ceiling is honest.** Past the limit the read says `truncated`, because a printed sheet that
 *   silently dropped the oldest half of a term's passages is a document nobody could tell was a lie.
 *
 * What the fake cannot model - the escaped `ILIKE`, the `concat_ws` of a name with no middle, the row
 * past the ceiling that PostgreSQL reads and throws away - belongs to the RFID integration suite.
 */

/**
 * Verify one learner through the route the office uses, and nothing else - for the case where the
 * credential they end up wearing is handed over later, by the test that needs the hand-over visible.
 */
async function verifyOnly(studentId: string): Promise<void> {
  const response = await request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send({ status: 'verified' });
  expect(response.status).toBe(200);
}

/**
 * Verify and hand over, for whichever learner is not the one `wearCard` serves - and the two ids a later
 * statement about that credential is addressed by, since the register's buttons name a card or an
 * assignment and never a person.
 */
async function wearFor(person: {
  studentId: string;
  number: string;
}): Promise<{ uid: string; cardId: string; assignmentId: string }> {
  const uid = nextTestUid();
  const cardId = await registerCard(uid);
  await verifyOnly(person.studentId);

  const assigned = await postAsAdmin('/rfid-assignments', {
    studentNumber: person.number,
    uid,
  });
  expect(assigned.status).toBe(201);

  return { uid, cardId, assignmentId: assigned.body.assignment.id as string };
}

function gateLog(query: Record<string, string | number>, token: string) {
  return request(app)
    .get(`${API}/campus/timeline`)
    .query(query)
    .set('Authorization', `Bearer ${token}`);
}

/** The office's calendar day, `days` from today, in the shape the date box sends it. */
function dayOffset(days: number): string {
  const day = new Date();
  day.setDate(day.getDate() + days);

  return [
    day.getFullYear(),
    String(day.getMonth() + 1).padStart(2, '0'),
    String(day.getDate()).padStart(2, '0'),
  ].join('-');
}

type LogRow = {
  id: string;
  occurredAt: string;
  holderId: string | null;
  holderName: string | null;
  studentNumber: string | null;
  uidDisplay: string;
  direction: string;
  directionLabel: string;
  deviceName: string;
  deviceLocation: string | null;
  outcome: string;
  refusalMessage: string | null;
  course: string | null;
  yearLevel: string | null;
};

function rowsOf(response: { body: { items: LogRow[] } }): LogRow[] {
  return response.body.items;
}

/**
 * The item at a position, or the failure the test is actually about.
 *
 * Reading `.occurredAt` off a missing row is a type error here and a confusing one in any suite: the
 * finding is that the read came back short, and that is what gets said.
 */
function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Expected an item at index ${index}; the read gave ${String(items.length)}.`);
  }

  return item;
}

describe('the gate log the office prints', () => {
  it('stands behind the office role, in the route and in the service', async () => {
    const noToken = await request(app).get(`${API}/campus/timeline`).query({ q: juan.number });
    const student = await gateLog({ q: juan.number }, await tokenFor(juan.email));
    const office = await gateLog({ q: juan.number }, await adminToken());

    expect(noToken.status).toBe(401);
    expect(student.status).toBe(403);
    expect(office.status).toBe(200);

    // The route's middleware is the first door and the service is the second: a router that lost one
    // line still cannot hand a learner's movements to a learner.
    const service = createCampusService({ repository: fixture.campus });
    const caller: Actor = { userId: juan.id, role: 'student', studentId: juan.studentId };

    await expect(service.timeline(caller, { q: 'juan', limit: 50 })).rejects.toMatchObject({
      status: 403,
      message: 'Only the office can read the gate log.',
    });
  });

  it('finds a student by the number typed, whole or in part', async () => {
    const uid = await wearCard();
    const entrance = gate({ direction: 'in', name: 'Main gate' });
    const exit = gate({ direction: 'out', name: 'Side exit' });
    const token = await adminToken();

    await tap(entrance, { uid });
    await settle();
    await tap(exit, { uid });

    const whole = await gateLog({ q: juan.number }, token);
    const partial = await gateLog({ q: juan.number.slice(-5) }, token);

    expect(whole.status).toBe(200);
    expect(rowsOf(whole)).toHaveLength(2);
    expect(rowsOf(partial).map((row) => row.id)).toEqual(rowsOf(whole).map((row) => row.id));

    // Newest first, because the office asking about one learner wants the latest thing they did.
    expect(Date.parse(nth(rowsOf(whole), 0).occurredAt)).toBeGreaterThan(
      Date.parse(nth(rowsOf(whole), 1).occurredAt),
    );
    expect(rowsOf(whole)[0]).toMatchObject({ direction: 'out', holderId: juan.studentId });
    expect(whole.body.truncated).toBe(false);
  });

  it('knows the same plastic in every spelling the box is given', async () => {
    const uid = await wearCard();
    const door = gate({ direction: 'in' });
    const token = await adminToken();

    await tap(door, { uid });

    for (const spelling of [uid, uid.toLowerCase(), uid.replace(/(.{2})(?=.)/gu, '$1-')]) {
      const found = await gateLog({ q: spelling }, token);

      expect(found.status, spelling).toBe(200);
      expect(rowsOf(found), spelling).toHaveLength(1);
      expect(rowsOf(found)[0], spelling).toMatchObject({
        uidDisplay: displayUid(uid),
        holderId: juan.studentId,
      });
    }

    // A term the normaliser does not accept is searched as a name instead - the box is one box - and the
    // name read is case-indifferent the way `ILIKE` is, because the office types whatever the roster
    // shows them, in whatever caps the copy they were sent came in.
    const caps = await gateLog({ q: 'JUAN' }, token);
    expect(rowsOf(caps).map((row) => row.holderId)).toEqual([juan.studentId]);
  });

  it('keeps the tap the gate refused, because that is the news a card search asks for', async () => {
    const door = gate({ direction: 'in' });
    const stranger = nextTestUid();

    await tap(door, { uid: stranger });

    const found = await gateLog({ q: stranger }, await adminToken());

    expect(rowsOf(found)).toHaveLength(1);
    expect(rowsOf(found)[0]).toMatchObject({
      outcome: 'rejected',
      // The gate's own sentence, word for word the one the reader said at the door, so the sheet does
      // not invent a second vocabulary for the same refusal.
      refusalMessage: 'This card is not in the register.',
      // Nobody to group under: the sheet gives this row a page of its own, headed by the number.
      holderId: null,
      course: null,
      yearLevel: null,
    });
  });

  it('answers one search with every learner it names, not the first of them', async () => {
    // The sheet makes one page per person, so a term that reaches two accounts has to return rows that
    // each say whose passage they are. The fake's two learners share a student-number prefix rather than
    // a surname, which exercises the same branch of the SQL read (`student_number ILIKE '%2026-0000%'`);
    // the genuine same-surname case belongs to the PostgreSQL suite, where a roster row can be registered
    // with a surname this test chooses.
    const juanUid = await wearCard();
    const { uid: mariaUid } = await wearFor(maria);
    const entrance = gate({ direction: 'in' });
    const exit = gate({ direction: 'out' });
    const token = await adminToken();

    await tap(entrance, { uid: juanUid });
    await settle();
    await tap(exit, { uid: juanUid });
    await settle();
    await tap(entrance, { uid: mariaUid });

    const both = await gateLog({ q: '2026-0000' }, token);

    expect(rowsOf(both)).toHaveLength(3);
    expect(new Set(rowsOf(both).map((row) => row.holderId))).toEqual(
      new Set([juan.studentId, maria.studentId]),
    );
    expect(rowsOf(both).map((row) => row.studentNumber)).toEqual([
      maria.number,
      juan.number,
      juan.number,
    ]);

    const oneOfThem = await gateLog({ q: 'santos' }, token);

    expect(rowsOf(oneOfThem).map((row) => row.holderId)).toEqual([maria.studentId]);
    expect(rowsOf(oneOfThem)[0]).toMatchObject({
      holderName: 'Maria Santos',
      studentNumber: maria.number,
    });
  });

  it('carries the class line a printed identity block needs', async () => {
    const uid = await wearCard();
    const door = gate({ direction: 'in' });
    const passUid = nextTestUid();
    const cardId = await registerCard(passUid, true);
    const token = await adminToken();
    fixture.campus.issuePass({
      fullName: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfidCardId: cardId,
      validFrom: PASS_WINDOW.validFrom(),
      validUntil: PASS_WINDOW.validUntil(),
    });

    await tap(door, { uid });
    await settle();
    await tap(door, { uid: passUid });

    // The roster's own class, on the row rather than re-read from the roster by the sheet.
    expect(rowsOf(await gateLog({ q: juan.number }, token))[0]).toMatchObject({
      course: 'BSIT',
      yearLevel: null,
    });

    // A booked visitor has a holder id to group by and no class to print beside it.
    expect(rowsOf(await gateLog({ q: 'ocampo' }, token))[0]).toMatchObject({
      course: null,
      yearLevel: null,
    });
  });

  it('counts the days whole, from midnight to the midnight after', async () => {
    const uid = await wearCard();
    await tap(gate({ direction: 'in' }), { uid });

    const token = await adminToken();
    const today = dayOffset(0);

    expect(rowsOf(await gateLog({ q: juan.number, from: today }, token))).toHaveLength(1);
    // `from` is that day's own midnight, so today's tap is not tomorrow's news.
    expect(rowsOf(await gateLog({ q: juan.number, from: dayOffset(1) }, token))).toHaveLength(0);
    // `to` is the midnight *after* the named day, which is what makes a tap taken this afternoon
    // inside a search whose last box reads today.
    expect(rowsOf(await gateLog({ q: juan.number, to: today }, token))).toHaveLength(1);
    expect(rowsOf(await gateLog({ q: juan.number, to: dayOffset(-1) }, token))).toHaveLength(0);

    // The two instants the boxes become, read off the filter rather than inferred from a row count.
    const asked: TimelineFilter[] = [];
    const service = createCampusService({
      repository: {
        findDevice: (id) => fixture.campus.findDevice(id),
        beat: (id) => fixture.campus.beat(id),
        listDeviceStatus: () => fixture.campus.listDeviceStatus(),
        recordScan: (input) => fixture.campus.recordScan(input),
        recentEvents: (filter) => fixture.campus.recentEvents(filter),
        timeline: (filter) => {
          asked.push(filter);
          return fixture.campus.timeline(filter);
        },
        ownLog: (filter) => fixture.campus.ownLog(filter),
      },
    });
    const officeActor: Actor = { userId: admin.id, role: 'admin', studentId: null };

    await service.timeline(officeActor, {
      q: juan.number,
      from: '2026-12-01',
      to: '2026-12-03',
      limit: 500,
    });
    expect(asked[0]).toMatchObject({
      term: juan.number,
      since: new Date(2026, 11, 1),
      until: new Date(2026, 11, 4),
    });

    await service.timeline(officeActor, { q: 'juan', limit: 500 });
    expect(nth(asked, 1).since).toBeUndefined();
    expect(nth(asked, 1).until).toBeUndefined();

    await service.timeline(officeActor, { q: '04-a8:1f.33', limit: 500 });
    expect(nth(asked, 2).uid).toBe('04A81F33');
  });

  it('refuses a question it cannot answer rather than guessing one', async () => {
    const token = await adminToken();

    const backwards = await gateLog({ q: 'juan', from: '2026-12-05', to: '2026-12-01' }, token);
    expect(backwards.status).toBe(422);
    expect(JSON.stringify(backwards.body)).toContain('The last day needs to be on or after');
    expect(backwards.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'to' })]),
    );

    expect((await gateLog({ q: '  ' }, token)).status).toBe(422);
    expect((await gateLog({ q: 'juan', from: '2026-13-05' }, token)).status).toBe(422);
    expect((await gateLog({ q: 'juan', to: 'last tuesday' }, token)).status).toBe(422);

    for (const limit of ['0', '501', '-3', 'many']) {
      expect((await gateLog({ q: 'juan', limit }, token)).status, limit).toBe(422);
    }
  });

  it('caps the log at the ceiling it was given and says it bit', async () => {
    const uid = await wearCard();
    const token = await adminToken();

    for (let door = 0; door < 3; door += 1) {
      await tap(gate({ direction: 'in', name: `Gate ${door}` }), { uid });
      await settle();
    }

    const capped = await gateLog({ q: juan.number, limit: 2 }, token);

    expect(rowsOf(capped)).toHaveLength(2);
    expect(capped.body.truncated).toBe(true);
    // The two rows kept are the two newest, which is what "most recent, and there are earlier ones"
    // has to mean for the sheet's footnote to be true.
    expect(Date.parse(nth(rowsOf(capped), 0).occurredAt)).toBeGreaterThan(
      Date.parse(nth(rowsOf(capped), 1).occurredAt),
    );

    const whole = await gateLog({ q: juan.number, limit: 5 }, token);
    expect(rowsOf(whole)).toHaveLength(3);
    expect(whole.body.truncated).toBe(false);
  });

  it('answers a search the gates have nothing for with an empty log', async () => {
    const uid = await wearCard();
    await tap(gate({ direction: 'in' }), { uid });

    const found = await gateLog({ q: 'Nobody Here' }, await adminToken());

    expect(found.status).toBe(200);
    expect(found.body).toEqual({ items: [], truncated: false });
  });

  it('gives the sheet its door, its direction and its answer per row', async () => {
    const uid = await wearCard();
    const entrance = gate({ direction: 'in', name: 'Entrance', location: 'Main door' });
    const exit = gate({ direction: 'out', name: 'Exit', location: null });
    const token = await adminToken();

    await tap(entrance, { uid });
    await settle();
    await tap(exit, { uid });

    const rows = rowsOf(await gateLog({ q: juan.number }, token));

    expect(rows.map((row) => [row.direction, row.directionLabel])).toEqual([
      ['out', 'OUT'],
      ['in', 'IN'],
    ]);
    expect(nth(rows, 0).deviceName).toBe('Exit');
    expect(nth(rows, 0).deviceLocation).toBeNull();
    expect(rows[1]).toMatchObject({ deviceName: 'Entrance', deviceLocation: 'Main door' });
    expect(rows.map((row) => row.refusalMessage)).toEqual([null, null]);
  });
});

/**
 * The log a learner reads about themselves.
 *
 * The office's read above is a search; this one is a subject. Four things separate them, and each is the
 * kind a later edit breaks quietly:
 *
 * - **The role door runs the other way.** `/campus/timeline` refuses a learner and `/campus/my-log`
 *   refuses the office, so neither surface can be reached from the token that has no business there - and
 *   the route is not the only door, since the service repeats the check before it asks the ledger.
 * - **The subject comes out of the login.** There is no `q`, no `uid` and no `studentId` in the query
 *   schema, so the ways an office read is widened simply are not parameters here: the point is proven at
 *   both ends, in the answer and in the filter the repository was handed.
 * - **A refusal is in the log, and reaching it took a second attribution branch.** The ledger files a
 *   refused tap with no `student_id` - `campus_events_accepted_has_holder` - so "the door would not open
 *   for my card" is only findable through the plastic. That branch cuts on the *card's* retirement rather
 *   than on the *assignment's* end, and the register is why: the office's Mark-as-lost closes the live
 *   assignment as retired while leaving the card unretired, so a loss keeps its attribution and handed-
 *   back plastic does not. Both directions are pinned below, because the one test that would notice the
 *   difference is the one a fixture written against the assignment column silently deletes.
 * - **The window, the ceiling and the row shape are the office's**, because the printed sheet is the same
 *   document, and its footnote about dropped rows has to be as true on a learner's copy as on a
 *   registrar's.
 */

function myLog(query: Record<string, string | number>, token: string) {
  return request(app)
    .get(`${API}/campus/my-log`)
    .query(query)
    .set('Authorization', `Bearer ${token}`);
}

/** The service on the fixture's ledger, remembering every own-log filter it was asked to run. */
function ownLogReader() {
  const asked: OwnLogFilter[] = [];

  return {
    asked,
    service: createCampusService({
      repository: {
        findDevice: (id) => fixture.campus.findDevice(id),
        beat: (id) => fixture.campus.beat(id),
        listDeviceStatus: () => fixture.campus.listDeviceStatus(),
        recordScan: (input) => fixture.campus.recordScan(input),
        recentEvents: (filter) => fixture.campus.recentEvents(filter),
        timeline: (filter) => fixture.campus.timeline(filter),
        ownLog: (filter) => {
          asked.push(filter);
          return fixture.campus.ownLog(filter);
        },
      },
    }),
  };
}

const learnerCaller: Actor = { userId: juan.id, role: 'student', studentId: juan.studentId };
const officeCaller: Actor = { userId: admin.id, role: 'admin', studentId: null };
const unlinkedCaller: Actor = { userId: juan.id, role: 'student', studentId: null };

describe('the gate log a learner reads about themselves', () => {
  it('stands behind the learner role, in the route and in the service', async () => {
    const noToken = await request(app).get(`${API}/campus/my-log`);
    const office = await myLog({}, await adminToken());
    const learner = await myLog({}, await tokenFor(juan.email));

    expect(noToken.status).toBe(401);
    expect(office.status).toBe(403);
    // The middleware's own sentence, not the service's. Both doors answer 403 at this URL - the second one
    // is reached by an admin token that passes straight through the student scope - so only the words say
    // which door closed, and a route that lost its role check would otherwise read as still guarded.
    expect(JSON.stringify(office.body)).toContain(
      'Your role is not allowed to perform this action.',
    );
    expect(learner.status).toBe(200);
    expect(learner.body).toEqual({ items: [], truncated: false });

    // Both service-level refusals answer before the ledger is asked, so a route that lost its middleware
    // still cannot produce a list of passages for the wrong caller.
    const { asked, service } = ownLogReader();

    await expect(service.myLog(officeCaller, { limit: 50 })).rejects.toMatchObject({
      status: 403,
      message: 'Only the person named can read this gate log.',
    });
    await expect(service.myLog(unlinkedCaller, { limit: 50 })).rejects.toMatchObject({
      status: 403,
      message: 'This login is not linked to a student record yet.',
    });
    expect(asked).toHaveLength(0);
  });

  it('takes its subject from the login, not from the address', async () => {
    const mine = await wearFor(juan);
    const theirs = await wearFor(maria);
    const token = await tokenFor(juan.email);

    await tap(gate({ direction: 'in' }), { uid: mine.uid });
    await settle();
    await tap(gate({ direction: 'out' }), { uid: theirs.uid });

    const own = rowsOf(await myLog({}, token));

    expect(own).toHaveLength(1);
    expect(nth(own, 0)).toMatchObject({ holderId: juan.studentId, studentNumber: juan.number });

    // Three ways to ask for somebody else's movements, in the shape the office's box uses. The read
    // answers 200 - a learner typing an extra parameter has not done anything wrong - and gives its own
    // day, because the parameters it does not have cannot carry a subject.
    const widened = await myLog(
      { q: maria.number, uid: theirs.uid, studentId: maria.studentId, limit: 5 },
      token,
    );

    expect(widened.status).toBe(200);
    expect(rowsOf(widened).map((row) => row.id)).toEqual(own.map((row) => row.id));

    const { asked, service } = ownLogReader();
    await service.myLog(learnerCaller, { limit: 200 });

    expect(nth(asked, 0)).toMatchObject({ studentId: juan.studentId, limit: 200 });
    // The read's whole vocabulary: the subject, the two window edges and the ceiling. A fifth key would
    // mean a term the caller could supply, which is the hole this route exists to not have.
    expect(Object.keys(nth(asked, 0)).sort()).toEqual(['limit', 'since', 'studentId', 'until']);
  });

  it('shows a refusal on the plastic the learner wears, with the reason the door gave', async () => {
    const { uid, cardId } = await wearFor(juan);
    const token = await tokenFor(juan.email);

    await tap(gate({ direction: 'in', name: 'Main gate' }), { uid });
    await settle();
    expect((await postAsAdmin(`/rfid-cards/${cardId}/lost`)).status).toBe(200);
    await tap(gate({ direction: 'out', name: 'Side exit' }), { uid });

    const rows = rowsOf(await myLog({}, token));

    expect(rows).toHaveLength(2);
    expect(nth(rows, 0)).toMatchObject({
      outcome: 'rejected',
      // The sentence the reader said at the door, word for word, rather than a second vocabulary here.
      refusalMessage: 'This card is reported lost.',
      direction: 'out',
      deviceName: 'Side exit',
      uidDisplay: displayUid(uid),
      // Nobody was resolved, which is the fact that makes this row reachable only through the card.
      holderId: null,
      holderName: null,
      studentNumber: null,
      course: null,
    });
    expect(nth(rows, 1)).toMatchObject({
      outcome: 'accepted',
      holderId: juan.studentId,
      refusalMessage: null,
      course: 'BSIT',
    });
  });

  it('leaves out a refusal on plastic the learner handed back to the office', async () => {
    const { uid, cardId } = await wearFor(juan);
    const token = await tokenFor(juan.email);

    await tap(gate({ direction: 'in' }), { uid });
    await settle();
    expect((await postAsAdmin(`/rfid-cards/${cardId}/retire`)).status).toBe(200);
    await tap(gate({ direction: 'in' }), { uid });

    // One row: the passage made while the card was theirs. The card's `retired_at` is what cuts the
    // second one out, and it is the same column the register prints "retired" from - not the assignment,
    // which the loss above also closes and which therefore cannot be the test.
    expect(rowsOf(await myLog({}, token)).map((row) => row.outcome)).toEqual(['accepted']);

    // The office still sees both, grouped under the plastic, because the question they ask a retired
    // card is exactly who was last holding it.
    const office = rowsOf(await gateLog({ q: uid }, await adminToken()));

    expect(office.map((row) => row.outcome)).toEqual(['rejected', 'accepted']);
    expect(nth(office, 0).refusalMessage).toBe('This card is not in use.');
  });

  it('separates the two holders of one card, each with their own refusals', async () => {
    const first = await wearFor(juan);
    await verifyOnly(maria.studentId);
    const juanToken = await tokenFor(juan.email);
    const mariaToken = await tokenFor(maria.email);
    const door = () => gate({ direction: 'in' });

    await tap(door(), { uid: first.uid });
    expect((await postAsAdmin(`/rfid-cards/${first.cardId}/lost`)).status).toBe(200);
    await tap(door(), { uid: first.uid });
    await settle();

    // Plastic reported lost, found on a desk, and put on a second learner: the refusals after the
    // hand-over belong to the new holder alone, and the ones before it to the old holder alone.
    expect((await postAsAdmin(`/rfid-cards/${first.cardId}/mark-found`)).status).toBe(200);
    const reassigned = await postAsAdmin('/rfid-assignments', {
      studentNumber: maria.number,
      uid: first.uid,
    });
    expect(reassigned.status).toBe(201);
    await settle();

    await tap(door(), { uid: first.uid });
    expect((await postAsAdmin(`/rfid-cards/${first.cardId}/lost`)).status).toBe(200);
    await tap(door(), { uid: first.uid });
    await settle();

    const lastHolder = rowsOf(await myLog({}, juanToken));
    const nextHolder = rowsOf(await myLog({}, mariaToken));

    expect(lastHolder.map((row) => row.outcome)).toEqual(['rejected', 'accepted']);
    expect(nextHolder.map((row) => row.outcome)).toEqual(['rejected', 'accepted']);
    expect(nth(nextHolder, 0)).toMatchObject({
      refusalMessage: 'This card is reported lost.',
      holderId: null,
    });

    // The office's read of the same plastic keeps both holders in one sheet, which is the question this
    // page must not answer for a learner. Rows 2 and 3 are the previous holder's day; rows 0 and 1 are
    // the next one's - and each learner's log is exactly the half of the sheet that was theirs.
    const office = rowsOf(await gateLog({ q: first.uid }, await adminToken()));

    expect(office.map((row) => row.holderId)).toEqual([
      null,
      maria.studentId,
      null,
      juan.studentId,
    ]);
    expect(lastHolder.map((row) => row.id)).toEqual([nth(office, 2).id, nth(office, 3).id]);
    expect(nextHolder.map((row) => row.id)).toEqual([nth(office, 0).id, nth(office, 1).id]);
  });

  it('leaves a card nobody holds in the office log alone', async () => {
    await wearFor(juan);
    const stranger = nextTestUid();

    await tap(gate({ direction: 'in' }), { uid: stranger });

    expect(rowsOf(await myLog({}, await tokenFor(juan.email)))).toHaveLength(0);
    expect(rowsOf(await myLog({}, await tokenFor(maria.email)))).toHaveLength(0);

    // The office sees it, because the only honest statement about a card nobody holds is the one a
    // registrar makes while looking up its number.
    expect(rowsOf(await gateLog({ q: stranger }, await adminToken()))).toHaveLength(1);
  });

  it('counts its own days whole, from midnight to the midnight after', async () => {
    const { uid } = await wearFor(juan);
    await tap(gate({ direction: 'in' }), { uid });

    const token = await tokenFor(juan.email);
    const today = dayOffset(0);

    expect(rowsOf(await myLog({ from: today }, token))).toHaveLength(1);
    expect(rowsOf(await myLog({ from: dayOffset(1) }, token))).toHaveLength(0);
    expect(rowsOf(await myLog({ to: today }, token))).toHaveLength(1);
    expect(rowsOf(await myLog({ to: dayOffset(-1) }, token))).toHaveLength(0);

    const { asked, service } = ownLogReader();
    await service.myLog(learnerCaller, { from: '2026-12-01', to: '2026-12-03', limit: 500 });
    expect(nth(asked, 0)).toMatchObject({
      studentId: juan.studentId,
      since: new Date(2026, 11, 1),
      until: new Date(2026, 11, 4),
    });

    await service.myLog(learnerCaller, { limit: 500 });
    expect(nth(asked, 1).since).toBeUndefined();
    expect(nth(asked, 1).until).toBeUndefined();
  });

  it('refuses a question it cannot answer and caps the one it can', async () => {
    const { uid } = await wearFor(juan);
    const token = await tokenFor(juan.email);

    for (let door = 0; door < 3; door += 1) {
      await tap(gate({ direction: 'in', name: `Gate ${String(door)}` }), { uid });
      await settle();
    }

    const capped = await myLog({ limit: 2 }, token);

    expect(rowsOf(capped)).toHaveLength(2);
    expect(capped.body.truncated).toBe(true);
    // The rows kept are the newest, which is the only reading of "the oldest fall outside this sheet"
    // that keeps that sentence true on a learner's copy.
    expect(Date.parse(nth(rowsOf(capped), 0).occurredAt)).toBeGreaterThan(
      Date.parse(nth(rowsOf(capped), 1).occurredAt),
    );

    const whole = await myLog({ limit: 5 }, token);
    expect(rowsOf(whole)).toHaveLength(3);
    expect(whole.body.truncated).toBe(false);

    const backwards = await myLog({ from: '2026-12-05', to: '2026-12-01' }, token);
    expect(backwards.status).toBe(422);
    expect(JSON.stringify(backwards.body)).toContain('The last day needs to be on or after');
    expect(backwards.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'to' })]),
    );

    expect((await myLog({ from: '2026-13-05' }, token)).status).toBe(422);
    expect((await myLog({ to: 'last tuesday' }, token)).status).toBe(422);

    for (const limit of ['0', '501', '-3', 'many']) {
      expect((await myLog({ limit }, token)).status, limit).toBe(422);
    }
  });
});

/**
 * The beat a reader files about itself, as the in-memory register keeps it.
 *
 * The PostgreSQL suite (`campus-heartbeat-integration.test.ts`) is what proves the upsert: one row per
 * door because the conflict target is the key, the moment because the statement reads the server's clock,
 * and the merge that refuses to move `last_seen_at` backwards. None of that is modelled here, and a fake
 * that claimed to model it would be a fixture agreeing with itself.
 *
 * What does belong to the fake is the shape the next section's service tests read: the never-beaten door
 * still on the list with a null rather than missing from it, one entry per door however often it beats,
 * and a beat that files no passage and hands out no digest.
 */
describe('the beat a reader files about itself', () => {
  it('keeps one entry per door and each door its own moment', async () => {
    const entrance = gate({ direction: 'in' });
    const exit = gate({ direction: 'out' });
    expect(fixture.campus.heartbeats.size).toBe(0);

    await fixture.campus.beat(entrance.device.id);
    const heard = fixture.campus.heartbeats.get(entrance.device.id)?.getTime();
    expect(heard).toBeTypeOf('number');

    await settle();
    await fixture.campus.beat(entrance.device.id);
    expect(fixture.campus.heartbeats.size, 'a repeat beat replaces its own row').toBe(1);

    const replaced = fixture.campus.heartbeats.get(entrance.device.id)?.getTime();
    expect(replaced).toBeGreaterThan(heard!);

    await fixture.campus.beat(exit.device.id);
    expect(fixture.campus.heartbeats.size).toBe(2);
    expect(fixture.campus.heartbeats.get(entrance.device.id)?.getTime()).toBe(replaced);
  });

  it('refuses to file a beat for a door the register never saw', async () => {
    // The same rule the foreign key enforces in the table: a beat describes a reader the office knows.
    await expect(fixture.campus.beat('00000000-0000-4000-8000-000000000000')).rejects.toThrow(
      /No fake campus device/u,
    );
  });

  it('lists every registered door, including one that has never spoken', async () => {
    // Registered in the order that is *not* the read's order, and with the later name the one that
    // spoke: a list that skipped the sort, or that ordered on recency, comes back the other way round.
    const spoken = gate({ direction: 'out', name: 'Omega' });
    const silent = gate({ direction: 'in', name: 'Alpha' });
    await fixture.campus.beat(spoken.device.id);

    const rows = await fixture.campus.listDeviceStatus();

    expect(rows.map((row) => row.name)).toEqual(['Alpha', 'Omega']);
    expect(rows[0]).toMatchObject({ id: silent.device.id, direction: 'in', lastSeenAt: null });
    expect(rows[1]).toMatchObject({
      id: spoken.device.id,
      direction: 'out',
      lastSeenAt: fixture.campus.heartbeats.get(spoken.device.id),
    });
  });

  it('draws the five facts the panel needs and no secret', async () => {
    const door = gate({ direction: 'in', location: 'Main gate' });
    await fixture.campus.beat(door.device.id);

    const [row] = await fixture.campus.listDeviceStatus();

    expect(Object.keys(row ?? {}).sort()).toEqual([
      'direction',
      'id',
      'lastSeenAt',
      'location',
      'name',
    ]);
    expect(JSON.stringify(row)).not.toContain(door.device.secretDigest);

    // A beat is telemetry, not a passage: the ledger it would have to write stays empty.
    expect(fixture.campus.events).toEqual([]);
  });
});
