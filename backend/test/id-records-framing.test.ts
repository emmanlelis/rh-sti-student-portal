import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CardFraming, IdRecordStatus } from '@rh-sti/shared';

import { hashPassword } from '../src/modules/auth/password.js';
import type { FakeIdRecord } from './support/fake-id-records-repository.js';
import {
  API,
  COMPLETE_INFORMATION,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  openDraft,
  people,
  studentIdOf,
  verifyAccount,
  type TestApp,
} from './support/make-test-app.js';
import { uploadBoth } from './support/replacement-fixtures.js';

/**
 * The framing surface: one route, one administrator saying where the two pictures sit on a card that
 * has not been printed yet, and the six columns of one row that say the same.
 *
 * The card every test starts from is earned the way the other id-records suites earn it - draft, two
 * real uploads, a real verification, a real submit, a real approval and a real `POST /id-records` - so
 * the request under test is asked about a card the desk actually has on the shelf. What no route
 * reaches is supplied by hand and named where it happens: a card the office has closed, a card that is
 * not in the table at all.
 *
 * Three things are what most of these tests exist to keep.
 *
 * 1. **A save is a whole state, not a patch of one.** Both boxes travel in every request and both are
 *    written every time, so a `null` means *unframe* - back to the student's own upload - and never
 *    "leave that box alone". A desk that previews the two boxes together cannot end up with one box's
 *    numbers from this save and the other's from a save three minutes ago.
 * 2. **The numbers are clamped, not refused.** `id_records_photo_framing_whole` binds a photograph's
 *    pan to its zoom, and a drag can leave that relation by a rounding step. The nearest legal
 *    framing is written and reported, because the office is standing at a printer with a card in hand
 *    and "your slider was 0.03 too generous" is not an answer they can act on.
 * 3. **Nothing else moves.** The status is untouched, the application is untouched, no print attempt is
 *    logged and no history row appears. Framing is a statement about a sheet of paper, and the same
 *    call asked twice leaves one fact rather than two.
 *
 * What this suite cannot prove is the inequality itself. The fake holds whatever it is handed; the
 * CHECK that refuses half a transform, and the two-decimal rounding a `numeric(3,2)` does with a
 * number it was not given, belong to the integration suite and to
 * `card-framing-schema-contract.test.ts`.
 */

const { juan, admin } = people;

/** A card that exists and belongs to nobody's workflow but this suite's. */
const ABSENT_RECORD_ID = '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b';

const PHOTO: CardFraming = { zoom: 1.4, offsetX: -0.2, offsetY: 0.1 };
const SIGNATURE: CardFraming = { zoom: 1.05, offsetX: 0.3, offsetY: -0.2 };

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
});

const tokenFor = (email: string) => bearerToken(app, email);
const adminToken = () => tokenFor(admin.email);

function sendFraming(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/id-records/${recordId}/framing`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

const historyOf = (applicationId: string) =>
  fixture.applications.history.forApplication(applicationId);

const cardOf = (recordId: string): FakeIdRecord | undefined =>
  fixture.idRecords.cards.find((card) => card.idRecordId === recordId);

const framed = (photo: unknown, signature: unknown) => ({ photo, signature });

/** A card on the printing desk, and the application it was cut from - every step a real call. */
async function cardOnTheDesk(
  email = juan.email,
): Promise<{ recordId: string; applicationId: string }> {
  const draft = await openDraft(app, email, COMPLETE_INFORMATION);
  await uploadBoth(app, email, draft.id);
  await verifyAccount(app, studentIdOf(email));

  expect(
    (
      await request(app)
        .post(`${API}/applications/${draft.id}/submit`)
        .set('Authorization', `Bearer ${await tokenFor(email)}`)
    ).status,
  ).toBe(200);
  expect(
    (
      await request(app)
        .post(`${API}/applications/${draft.id}/decision`)
        .set('Authorization', `Bearer ${await adminToken()}`)
        .send({ decision: 'approve' })
    ).status,
  ).toBe(200);

  const created = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send({ applicationId: draft.id });

  expect(created.status).toBe(200);
  expect(created.body.record.status).toBe('pending_print');
  // A card nobody has looked at is unframed on both boxes, which the columns hold as an absence rather
  // than as the numbers the identity transform would print as.
  expect(created.body.record.framing).toEqual({ photo: null, signature: null });

  return { recordId: created.body.record.id as string, applicationId: draft.id };
}

/**
 * Give a card a status the framing route only refuses.
 *
 * `released` is reachable through the routes above it, but reaching it here would put a hand-over, a
 * readiness and two print calls into every test about which statuses take a framing - and the
 * `replaced` and `deactivated` half of the question has no route in this file to reach it at all.
 */
function placeCard(recordId: string, cardStatus: IdRecordStatus): void {
  fixture.idRecords.editCard(recordId, { cardStatus });
}

describe('the office positions the two pictures on a card', () => {
  it('writes both framings onto the card and answers with the card', async () => {
    const { recordId, applicationId } = await cardOnTheDesk();
    const history = historyOf(applicationId);

    const response = await sendFraming(await adminToken(), recordId, framed(PHOTO, SIGNATURE));

    expect(response.status).toBe(200);
    // One object, because one row moved: no application beside it, no event under it. A response that
    // grew either would describe a transition this call does not make.
    expect(Object.keys(response.body)).toEqual(['record']);
    expect(response.body.record).toMatchObject({
      id: recordId,
      status: 'pending_print',
      framing: { photo: PHOTO, signature: SIGNATURE },
    });

    expect(cardOf(recordId)).toMatchObject({ photoFraming: PHOTO, signatureFraming: SIGNATURE });

    // The two things a card write on this surface must never do.
    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('for_printing');
    expect(historyOf(applicationId)).toHaveLength(history.length);
    expect(fixture.idRecords.printEvents).toHaveLength(0);
  });

  it('answers the same save a second time with the same card', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    const first = await sendFraming(token, recordId, framed(PHOTO, SIGNATURE));
    const stamped = cardOf(recordId);

    const second = await sendFraming(token, recordId, framed(PHOTO, SIGNATURE));

    // A restatement, not a second fact: there is no timestamp to double and no attempt to renumber, so
    // the row after the second call is the row after the first.
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(cardOf(recordId)).toEqual(stamped);
  });

  it('prints the card the student uploaded when both boxes come back null', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    await sendFraming(token, recordId, framed(PHOTO, SIGNATURE));
    const cleared = await sendFraming(token, recordId, framed(null, null));

    expect(cleared.status).toBe(200);
    expect(cleared.body.record.framing).toEqual({ photo: null, signature: null });
    expect(cardOf(recordId)).toMatchObject({ photoFraming: null, signatureFraming: null });
  });

  it('clears the box the desk left out of the save', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    await sendFraming(token, recordId, framed(PHOTO, SIGNATURE));
    await sendFraming(token, recordId, framed(PHOTO, null));

    // The sharpest reading of `null` this route has: the signature is not "unchanged", it is gone. A
    // desk that zoomed into the photograph and wiped the signature box sends one body with one null in
    // it, and the card it prints has one framed picture on it.
    expect(cardOf(recordId)).toMatchObject({ photoFraming: PHOTO, signatureFraming: null });
  });

  it('takes no word about where the card is', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendFraming(await adminToken(), recordId, {
      ...framed(PHOTO, SIGNATURE),
      status: 'released',
      releasedBy: '22222222-2222-4222-8222-222222222222',
    });

    // Unknown keys are stripped before the transaction, so a caller cannot write a status through a
    // framing request - and the framings it did have the right to send still arrive.
    expect(response.status).toBe(200);
    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect(cardOf(recordId)?.releasedBy).toBeNull();
    expect(cardOf(recordId)).toMatchObject({ photoFraming: PHOTO, signatureFraming: SIGNATURE });
  });
});

describe('the framing is clamped to what the card can print', () => {
  it('pulls a photograph back inside the slack its own zoom gives it', async () => {
    const { recordId } = await cardOnTheDesk();

    // Zoomed 1.2x, a cover picture has (1.2 - 1) / 2 = 0.1 of box to spare in each direction. The
    // request asked for four times that, which is a framing that shows the white corner of the studio
    // backdrop - so the office gets the closest framing that does not.
    const response = await sendFraming(
      await adminToken(),
      recordId,
      framed({ zoom: 1.2, offsetX: 0.4, offsetY: -0.4 }, null),
    );

    expect(response.status).toBe(200);
    expect(response.body.record.framing.photo).toEqual({
      zoom: 1.2,
      offsetX: 0.1,
      offsetY: -0.1,
    });
    expect(cardOf(recordId)?.photoFraming).toEqual({ zoom: 1.2, offsetX: 0.1, offsetY: -0.1 });
  });

  it('holds the signature to the box rather than to its zoom', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendFraming(
      await adminToken(),
      recordId,
      framed(null, { zoom: 3, offsetX: 1.2, offsetY: -1.2 }),
    );

    // The same request, answered with a different bound: a signature is letterboxed inside its slot, so
    // panning it past half the box moves the ink off the card whatever its zoom. A photograph's slack
    // at this zoom would have allowed ±1.00, and the 0.50 below is the `contain` rule talking.
    expect(response.status).toBe(200);
    expect(response.body.record.framing.signature).toEqual({
      zoom: 3,
      offsetX: 0.5,
      offsetY: -0.5,
    });
  });

  it('keeps a framing that was already legal exactly as it was sent', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendFraming(await adminToken(), recordId, framed(PHOTO, SIGNATURE));

    // The clamp is a guard, not a snap: a slider stop the desk chose reaches the row unchanged, which is
    // what lets the preview on the screen be the card that comes out of the machine.
    expect(response.body.record.framing).toEqual({ photo: PHOTO, signature: SIGNATURE });
  });
});

describe('what framing refuses', () => {
  it.each(['released', 'replaced', 'deactivated'] as const)(
    'refuses a card that is "%s", and writes nothing on it',
    async (status) => {
      const { recordId } = await cardOnTheDesk();
      placeCard(recordId, status);
      const stamped = cardOf(recordId);

      const response = await sendFraming(await adminToken(), recordId, framed(PHOTO, SIGNATURE));

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('ID_RECORD_NOT_FRAMEABLE');
      expect(response.body.error.message).toContain(status);

      expect(cardOf(recordId)).toEqual(stamped);
      expect(fixture.idRecords.framingWrites).toHaveLength(1);
    },
  );

  it('refuses a student and an anonymous caller', async () => {
    const { recordId } = await cardOnTheDesk();

    expect(
      (await sendFraming(await tokenFor(juan.email), recordId, framed(PHOTO, null))).status,
    ).toBe(403);
    expect((await sendFraming('not-a-token', recordId, framed(PHOTO, null))).status).toBe(401);

    // The refusal is the route's, before the repository was asked - and the student's own card is
    // exactly the one they cannot frame, however much the photograph is theirs.
    expect(fixture.idRecords.framingWrites).toHaveLength(0);
    expect(cardOf(recordId)).toMatchObject({ photoFraming: null, signatureFraming: null });
  });

  it('answers a card that is not in the table with 404', async () => {
    await cardOnTheDesk();

    const response = await sendFraming(await adminToken(), ABSENT_RECORD_ID, framed(PHOTO, null));

    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('ID record');
    expect(fixture.idRecords.framingWrites).toHaveLength(1);
  });

  it('answers a malformed id as a malformed request, not as a missing card', async () => {
    const { recordId } = await cardOnTheDesk();

    const malformed = await sendFraming(await adminToken(), 'not-a-uuid', framed(PHOTO, null));

    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });
    expect(cardOf(recordId)?.photoFraming).toBeNull();
  });

  it.each([
    ['a zoom below the frame', framed({ zoom: 0.99, offsetX: 0, offsetY: 0 }, null)],
    ['a zoom past the ceiling', framed({ zoom: 4.01, offsetX: 0, offsetY: 0 }, null)],
    ['a pan outside any box', framed({ zoom: 1, offsetX: 1.51, offsetY: 0 }, null)],
    ['a box that was never named', { photo: SIGNATURE }],
    ['a box that is not a box', framed('zoom-in', null)],
    ['an empty body', {}],
  ] as const)('refuses %s before the card is locked', async (_label, body) => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendFraming(await adminToken(), recordId, body);

    // 422 rather than a clamp: the outer range is the shape of the request, and a caller that sends
    // `0.99` or a string has built a body this API never accepts. What the office may only have
    // overshot by a step - a pan too far for the zoom - is the case the clamp answers.
    expect(response.status).toBe(422);
    expect(fixture.idRecords.framingWrites).toHaveLength(0);
    expect(cardOf(recordId)).toMatchObject({ photoFraming: null, signatureFraming: null });
  });
});

describe('every surface that shows the card shows the framing', () => {
  it('reports it on the queue', async () => {
    const { recordId } = await cardOnTheDesk();
    await sendFraming(await adminToken(), recordId, framed(PHOTO, SIGNATURE));

    const queue = await request(app)
      .get(`${API}/id-records`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(queue.status).toBe(200);
    expect(queue.body.items[0]?.framing).toEqual({ photo: PHOTO, signature: SIGNATURE });
  });

  it('reports it to the student whose card it is', async () => {
    const { recordId } = await cardOnTheDesk();
    await sendFraming(await adminToken(), recordId, framed(PHOTO, SIGNATURE));

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(me.status).toBe(200);
    // The student cannot frame their own card, and they see the framing all the same: it is the only
    // way their own screen can show the card that will actually be printed, including on a reprint a
    // week later.
    expect(me.body.idRecords[0]?.framing).toEqual({ photo: PHOTO, signature: SIGNATURE });
    expect(me.body.liveIdRecord.framing).toEqual({ photo: PHOTO, signature: SIGNATURE });
  });
});
