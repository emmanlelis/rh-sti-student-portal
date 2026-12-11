import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ApplicationStatus, IdRecordStatus, ReplacementRequestStatus } from '@rh-sti/shared';

import { hashPassword } from '../src/modules/auth/password.js';
import type { FakeIdRecord } from './support/fake-id-records-repository.js';
import { userRow } from './support/fake-auth-repository.js';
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
 * Phase 6C's withdrawal surface: one route, one administrator saying the card they handed over is no
 * longer the student's, and the three columns of one row that say when, in whose capacity and - while
 * the person is still on the register - by whose hand.
 *
 * The card every test starts from is earned by the workflow that produces it: draft, two real uploads,
 * submit, a real approval, a real account verification, a real `POST /id-records`, a real
 * successful print, a real readiness and a real release. So it arrives at `released` with a
 * hand-over behind it because the office did those
 * things, and the request under test is asked about a card the student actually holds. What no route
 * reaches is still supplied by hand and named at the line it happens: a card in another status, an open
 * or settled replacement request beside it, a card whose copy names a different student. Each is a
 * *prior* the call has to answer correctly, never a result this call could have produced.
 *
 * Two promises distinguish a withdrawal from a status change, and they are what most of these tests
 * exist to keep: the hand-over the card already carries is not rewritten, and the application it was
 * cut from is not moved. A withdrawal is a fact about the card, so `application_status_history` gains
 * nothing - the ledger has no column that could hold a card-only event without describing a transition
 * that did not happen. The third is the one only two transactions can prove: that the guarded `UPDATE`
 * matches exactly one row and rolls back whole. A fake process cannot interleave that, so it belongs to
 * the integration and concurrency suites.
 *
 * RFID is not here either, in either direction: Phase 6D owns it, and the schema this suite runs
 * against has no RFID tables for this call to leave alone.
 */

const { juan, admin } = people;

/** A second office account, so a replay can be asked by hands other than the ones that withdrew. */
const other = { id: '4d2c8b7a-1e5f-4a3b-9c8d-7e6f5a4b3c2d', email: 'registrar2@rh-sti.edu.ph' };

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
  fixture.auth.addUser(
    userRow({
      id: other.id,
      email: other.email,
      passwordHash: storedHash,
      role: 'admin',
      fullName: 'A. Assistant',
    }),
  );
});

const tokenFor = (email: string) => bearerToken(app, email);
const adminToken = () => tokenFor(admin.email);
const otherToken = () => tokenFor(other.email);

function printRecord(token: string, recordId: string) {
  return request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send({ result: 'printed_ok' });
}

function markReady(token: string, recordId: string) {
  return request(app)
    .post(`${API}/id-records/${recordId}/ready-for-release`)
    .set('Authorization', `Bearer ${token}`);
}

function releaseRecord(token: string, recordId: string) {
  return request(app)
    .post(`${API}/id-records/${recordId}/release`)
    .set('Authorization', `Bearer ${token}`);
}

/** The route under test: no body, because who stopped a card is a fact the token already states. */
function deactivateRecord(token: string, recordId: string, body?: Record<string, unknown>) {
  const call = request(app)
    .post(`${API}/id-records/${recordId}/deactivate`)
    .set('Authorization', `Bearer ${token}`);

  return body ? call.send(body) : call;
}

const historyOf = (applicationId: string) =>
  fixture.applications.history.forApplication(applicationId);

const cardOf = (recordId: string): FakeIdRecord | undefined =>
  fixture.idRecords.cards.find((card) => card.idRecordId === recordId);

/**
 * A card on the printing desk, and the application it was cut from.
 *
 * Every step is a real call, as in the release suite: `pending_print` and `for_printing` are Phase
 * 5C's own doing rather than a hand-written status.
 */
async function cardOnTheDesk(
  email = juan.email,
): Promise<{ recordId: string; applicationId: string }> {
  const draft = await openDraft(app, email, COMPLETE_INFORMATION);
  await uploadBoth(app, email, draft.id);

  // A student whose account an administrator has not verified cannot submit at all, so the
  // verdict has to be earned before the application moves, not only before the card is cut.
  await verifyAccount(app, studentIdOf(email));

  expect(
    (
      await request(app)
        .post(`${API}/applications/${draft.id}/submit`)
        .set('Authorization', `Bearer ${await tokenFor(email)}`)
        .send()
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

  return { recordId: created.body.record.id as string, applicationId: draft.id };
}

/** A card that has been through the printer once, successfully. */
async function printedCard(
  email = juan.email,
): Promise<{ recordId: string; applicationId: string }> {
  const card = await cardOnTheDesk(email);

  const printed = await printRecord(await adminToken(), card.recordId);
  expect(printed.status).toBe(200);
  expect(printed.body.record.status).toBe('printed');

  return card;
}

/** A card the office has said may be handed over. */
async function readyCard(email = juan.email): Promise<{ recordId: string; applicationId: string }> {
  const card = await printedCard(email);

  const ready = await markReady(await adminToken(), card.recordId);
  expect(ready.status).toBe(200);
  expect(ready.body.record.status).toBe('ready_for_release');

  return card;
}

/**
 * A card in the student's hands: the only state a withdrawal request is made about, reached by the
 * route that owns the hand-over rather than by a fixture declaring a status.
 */
async function releasedCard(
  email = juan.email,
): Promise<{ recordId: string; applicationId: string }> {
  const card = await readyCard(email);

  const released = await releaseRecord(await adminToken(), card.recordId);
  expect(released.status).toBe(200);
  expect(released.body.record.status).toBe('released');

  return card;
}

/**
 * Give a card, or the application behind it, a status no implemented route reaches from here.
 *
 * Withdrawal reads both halves and answers differently for each combination, and the vocabulary holds
 * statuses that only a later phase - or a legacy row - can leave behind. Supplying one is the only way
 * to ask about it, and the request under test never writes the state it refuses or alarms on.
 */
function placeCard(recordId: string, cardStatus: IdRecordStatus): void {
  fixture.idRecords.editCard(recordId, { cardStatus });
}

function placeApplication(applicationId: string, status: ApplicationStatus): void {
  fixture.applications.setStatus(applicationId, status);
}

/**
 * File a replacement request against the card, in the status the caller names.
 *
 * Supplied rather than earned: 5B's own writers sit in a different fake, and the question here is what
 * a ledger row costs the withdrawal - since the owner's ruling of 2026-11-24, nothing, at any of the
 * four statuses - which a test cannot ask by running a workflow that would also move the card.
 */
function placeReplacement(recordId: string, status: ReplacementRequestStatus): string {
  return fixture.idRecords.addReplacementRequest(recordId, status);
}

describe('the office stops a card the student is holding', () => {
  it('moves the card and only the card', async () => {
    const { recordId, applicationId } = await releasedCard();

    const response = await deactivateRecord(await adminToken(), recordId);

    expect(response.status).toBe(200);
    // Not the release answer: a withdrawal moves no application, so there is no second object to
    // report, and inventing one would be the API describing a transition that did not happen.
    expect(Object.keys(response.body)).toEqual(['record']);
    expect(response.body.record).toMatchObject({ id: recordId, status: 'deactivated' });

    expect(cardOf(recordId)?.cardStatus).toBe('deactivated');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('released');
  });

  it('records who stopped it, in whose capacity, and when', async () => {
    const { recordId } = await releasedCard();
    const handedOver = cardOf(recordId)!.releasedAt;

    await deactivateRecord(await adminToken(), recordId);

    const card = cardOf(recordId);
    expect(card?.deactivatedBy).toBe(admin.id);
    expect(card?.deactivatedByRole).toBe('admin');
    // The transaction's own clock, and after the hand-over it follows: nothing in the request named a
    // time, and a withdrawal dated before the release it withdraws describes an impossible week.
    expect(card?.deactivatedAt).toBeInstanceOf(Date);
    expect(card?.deactivatedAt!.getTime()).toBeGreaterThanOrEqual(handedOver!.getTime());
  });

  it('leaves the hand-over exactly as the release wrote it', async () => {
    const { recordId, applicationId } = await releasedCard();
    const released = cardOf(recordId);
    const before = historyOf(applicationId);

    await deactivateRecord(await adminToken(), recordId);

    // The whole point of the split: the office can say both that it gave the card away and that it took
    // it back, and the second sentence does not erase the first. `released_at` is what makes the
    // withdrawal a withdrawal of something the student really had.
    expect(cardOf(recordId)).toMatchObject({
      cardStatus: 'deactivated',
      releasedAt: released?.releasedAt,
      releasedBy: released?.releasedBy,
      releasedByRole: released?.releasedByRole,
    });

    // And the audit trail stays the application's: two lines - submit and release - and no third
    // pretending a card status is a status transition of the application.
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('asks with the actor snapshot and nothing else', async () => {
    const { recordId } = await releasedCard();

    await deactivateRecord(await adminToken(), recordId);

    expect(fixture.idRecords.deactivateWrites.at(-1)).toEqual({
      recordId,
      actorUserId: admin.id,
      actorRole: 'admin',
    });
  });

  it('takes no word from the caller', async () => {
    const { recordId } = await releasedCard();

    // The route has no body schema, so a caller that sends one is ignored rather than refused - and
    // what it tried to say reaches no row. `deactivatedBy` is the interesting one: the attribution this
    // route exists to write is the one the token supports, and there is no reason field to send because
    // the approved rules ask for none.
    const response = await deactivateRecord(await adminToken(), recordId, {
      status: 'replaced',
      reason: 'lost',
      deactivatedBy: '22222222-2222-4222-8222-222222222222',
      deactivatedAt: '2020-01-01T00:00:00.000Z',
    });

    expect(response.status).toBe(200);
    expect(response.body.record.status).toBe('deactivated');
    expect(cardOf(recordId)?.cardStatus).toBe('deactivated');
    expect(cardOf(recordId)?.deactivatedBy).toBe(admin.id);
  });
});

describe('the same withdrawal asked about twice', () => {
  it('answers 200 and rewrites nothing', async () => {
    const { recordId, applicationId } = await releasedCard();
    const token = await adminToken();

    const first = await deactivateRecord(token, recordId);
    const stamped = cardOf(recordId);
    const history = historyOf(applicationId);

    const second = await deactivateRecord(token, recordId);

    // The card's status is the key, so a double-clicked button restates the first call instead of
    // adding a second fact: the same answer, the same row, the same timestamp, no new line.
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(cardOf(recordId)).toEqual(stamped);
    expect(historyOf(applicationId)).toHaveLength(history.length);
  });

  it('keeps the first administrator on the row when a second one asks', async () => {
    const { recordId } = await releasedCard();

    const first = await deactivateRecord(await adminToken(), recordId);
    const stamped = cardOf(recordId);

    const replay = await deactivateRecord(await otherToken(), recordId);

    // A replay is not a signature. The assistant who answers the second click did not stop the card,
    // and the row that says who did is untouched - which is why this cannot be the same write as the
    // first call, and why the route has no body to carry a second name.
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(cardOf(recordId)).toEqual(stamped);
    expect(stamped?.deactivatedBy).toBe(admin.id);
  });

  it('replays rather than refusing, even with a request opened in between', async () => {
    // The card's own status answers the question before anything else is consulted, and the ledger is
    // consulted at all by nothing in this path. Reaching this pair is a race a second transaction wins
    // or loses, but the answer a settled withdrawal gives is the card's either way.
    const { recordId } = await releasedCard();
    const token = await adminToken();

    const first = await deactivateRecord(token, recordId);
    placeReplacement(recordId, 'open');

    const replay = await deactivateRecord(token, recordId);

    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(fixture.idRecords.replacementLedger).toHaveLength(1);
  });

  it.each(['open', 'withdrawn', 'rejected', 'issued'] as const)(
    'withdraws a card whose replacement request is "%s", and leaves that request alone',
    async (status) => {
      // The owner's ruling of 2026-11-24: the student reports a card lost by filing this request, so an
      // open one is how the desk hears about the loss rather than a reason it may not be written down.
      // The three settled statuses were already allowed; all four now take one answer because the
      // withdrawal asks the ledger nothing - which is what makes the ledger assertion below worth
      // making. No verdict, no timestamp and no name is borrowed from the office at this desk.
      const { recordId, applicationId } = await releasedCard();
      const requestId = placeReplacement(recordId, status);
      const before = historyOf(applicationId);
      const handedOver = cardOf(recordId);

      const response = await deactivateRecord(await adminToken(), recordId);

      expect(response.status).toBe(200);
      expect(response.body.record.status).toBe('deactivated');
      expect(cardOf(recordId)?.deactivatedBy).toBe(admin.id);

      // The hand-over the release wrote stays; the request keeps the status it was filed with.
      expect(cardOf(recordId)?.releasedAt).toEqual(handedOver?.releasedAt);
      expect(cardOf(recordId)?.releasedBy).toEqual(handedOver?.releasedBy);
      expect(fixture.idRecords.replacementLedger).toEqual([
        { idRecordId: recordId, requestId, status },
      ]);
      expect(historyOf(applicationId)).toHaveLength(before.length);
    },
  );
});

describe('what deactivation refuses', () => {
  it('refuses a card that never left the office', async () => {
    const { recordId, applicationId } = await cardOnTheDesk();
    const before = historyOf(applicationId);

    const response = await deactivateRecord(await adminToken(), recordId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_DEACTIVABLE');
    expect(response.body.error.message).toContain('pending_print');

    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect(cardOf(recordId)?.deactivatedAt).toBeNull();
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it.each(['printed', 'ready_for_release'] as const)(
    'refuses a card that is "%s" rather than in the student\'s hands',
    async (status) => {
      // `ready_for_release` is the sharpest of the three: the office has said this card may be handed
      // over, which is not the same as having handed it over, and a withdrawal of a card nobody
      // received would leave a row claiming both.
      const { recordId, applicationId } =
        status === 'printed' ? await printedCard() : await readyCard();
      const before = historyOf(applicationId);

      const response = await deactivateRecord(await adminToken(), recordId);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('ID_RECORD_NOT_DEACTIVABLE');
      expect(response.body.error.message).toContain(status);
      expect(response.body.error.message).toContain('Only a released card is withdrawn');

      expect(cardOf(recordId)?.cardStatus).toBe(status);
      expect(cardOf(recordId)?.deactivatedAt).toBeNull();
      expect(cardOf(recordId)?.deactivatedBy).toBeNull();
      expect(cardOf(recordId)?.deactivatedByRole).toBeNull();
      expect(historyOf(applicationId)).toHaveLength(before.length);
    },
  );

  it('refuses a card a replacement already closed, in its own sentence', async () => {
    // Supplied: issuance moves the card to `replaced` as part of a transaction that also cuts a new
    // card and a new application, so reaching this status here would drag the whole replacement
    // workflow into a test about which refusals write nothing.
    const { recordId, applicationId } = await releasedCard();
    placeCard(recordId, 'replaced');
    const before = historyOf(applicationId);
    const stamped = cardOf(recordId);

    const response = await deactivateRecord(await adminToken(), recordId);

    // A different refusal from the shelf statuses, and the wording keeps it apart: "this card is still
    // the office's" would send the caller to the printer for a card that left the building.
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_DEACTIVABLE');
    expect(response.body.error.message).toContain('a replacement superseded');
    expect(response.body.error.message).not.toContain('still the office');

    expect(cardOf(recordId)).toEqual(stamped);
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });
});

describe('a pair that cannot exist', () => {
  it('alarms when the application behind the card is gone', async () => {
    // The foreign key says a card without an application is not a row PostgreSQL can hold, so this
    // branch has no integration equivalent and no route that reaches it. It is tested against the fake
    // because the answer it must give - a server error, not the 404 a missing id gets - is a decision
    // about what the office is told when the database contradicts itself.
    const { recordId } = await releasedCard();
    const applicationId = cardOf(recordId)!.applicationId;
    const index = fixture.applications.rows.findIndex((row) => row.id === applicationId);
    fixture.applications.rows.splice(index, 1);

    const response = await deactivateRecord(await adminToken(), recordId);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.cardStatus).toBe('released');
    expect(cardOf(recordId)?.deactivatedAt).toBeNull();
  });

  it('alarms when the card and its application name different students', async () => {
    // The ownership comparison is what judges this act, and it needs both halves to be about the same
    // person. Picking one would be stamping a withdrawal onto whichever student the office did not mean.
    const { recordId } = await releasedCard();
    fixture.idRecords.editCard(recordId, {
      cardStudentId: '11111111-1111-4111-8111-111111111111',
    });

    const response = await deactivateRecord(await adminToken(), recordId);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.cardStatus).toBe('released');
    expect(cardOf(recordId)?.deactivatedAt).toBeNull();
  });

  it('accepts a released card whose application never went through the desk', async () => {
    // Unlike release, this pair is not an alarm: the card really is at `released`, and the application
    // beside it is somebody else's business. Withdrawal asks no question of the application's status,
    // so an application that never went through the desk does not stop the office from taking the card
    // back - it only means the student's own status page will keep saying what it says.
    const { recordId, applicationId } = await readyCard();
    placeCard(recordId, 'released');
    placeApplication(applicationId, 'ready_for_release');

    const response = await deactivateRecord(await adminToken(), recordId);

    expect(response.status).toBe(200);
    expect(cardOf(recordId)?.cardStatus).toBe('deactivated');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('ready_for_release');
  });
});

describe('who may ask, and about what', () => {
  it('refuses a student and an anonymous caller', async () => {
    const { recordId } = await releasedCard();

    // The student whose card this is cannot withdraw it: taking a card out of circulation is the
    // institution's act, and the row that records it is only worth having if it names an office.
    expect((await deactivateRecord(await tokenFor(juan.email), recordId)).status).toBe(403);
    expect((await deactivateRecord('not-a-token', recordId)).status).toBe(401);

    expect(cardOf(recordId)?.cardStatus).toBe('released');
    expect(cardOf(recordId)?.deactivatedAt).toBeNull();
    expect(fixture.idRecords.deactivateWrites).toHaveLength(0);
  });

  it('answers a card that is not in the table with 404', async () => {
    await releasedCard();

    const response = await deactivateRecord(
      await adminToken(),
      '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b',
    );

    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('ID record');
    expect(fixture.idRecords.deactivateWrites).toHaveLength(1);
    expect(fixture.idRecords.cards[0]?.cardStatus).toBe('released');
  });

  it('answers a malformed id as a malformed request, not as a missing card', async () => {
    const { recordId } = await releasedCard();

    const malformed = await deactivateRecord(await adminToken(), 'not-a-uuid');

    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });
    expect(recordId).toBe(fixture.idRecords.cards[0]?.idRecordId);
    expect(fixture.idRecords.deactivateWrites).toHaveLength(0);
  });

  it('leaves a refused withdrawal out of the card, whatever the refusal', async () => {
    // The one promise every refusal above shares, gathered where a future branch can break it quietly:
    // a 404, a 422, a 403 and a 401 each add no timestamp, no name and no capacity to a row the office
    // still holds - and none of them touches the replacement request filed against it. The eligibility
    // refusals are covered one by one above, because the sentence each of them gives differs and this
    // list would have to be a card that is not deactivable - which would then answer 409 for the wrong
    // reason.
    const { recordId } = await releasedCard();
    const untouched = cardOf(recordId);
    const token = await adminToken();

    placeReplacement(recordId, 'open');

    const refusals = [
      deactivateRecord(token, '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b'),
      deactivateRecord(token, 'not-a-uuid'),
      deactivateRecord(await tokenFor(juan.email), recordId),
      deactivateRecord('not-a-token', recordId),
    ];

    for (const response of await Promise.all(refusals)) {
      expect([401, 403, 404, 422]).toContain(response.status);
    }

    // Nothing about the card the office asked to stop moved, and the open request is still open.
    expect(cardOf(recordId)).toEqual(untouched);
    expect(fixture.idRecords.replacementLedger).toHaveLength(1);
  });
});
