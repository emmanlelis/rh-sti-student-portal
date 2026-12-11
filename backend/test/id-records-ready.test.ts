import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ApplicationStatus, IdRecordStatus } from '@rh-sti/shared';

import { hashPassword } from '../src/modules/auth/password.js';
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
 * Group 5D's readiness surface: one route, one explicit administrator word, and the pair of rows it
 * moves together.
 *
 * The card every test starts from is earned the way the workflow earns it - draft, two real
 * uploads, submit, a real administrator's decision, a real verification of the student account, a
 * real `POST /id-records`, then a real print attempt that succeeded - so it is at `printed` with a
 * success in its log because the office did those things, not
 * because a fixture declared it. The states no route in this phase writes are supplied by hand and
 * named at the line they happen: an application still at the legacy `rfid_assigned`, a `printed` card
 * whose log holds only jams, a card whose application has vanished. Each of those is a *prior* the call
 * has to answer correctly, never a result this call could have produced.
 *
 * What is under test is which pairs move, which are refused with a sentence the office can act on, and
 * which are alarms rather than refusals at all. The guarantees that need two transactions - the guarded
 * update matching zero rows, the lock order, the rollback - belong to the integration and concurrency
 * suites, because a fake process cannot interleave them.
 */

const { juan, admin } = people;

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

function printRecord(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

/** The route under test: no body, because nothing it decides could be supplied by one. */
function markReady(token: string, recordId: string) {
  return request(app)
    .post(`${API}/id-records/${recordId}/ready-for-release`)
    .set('Authorization', `Bearer ${token}`);
}

const logged = () => fixture.idRecords.printEvents;

/** The transition lines recorded for one application, oldest first. */
const historyOf = (applicationId: string) =>
  fixture.applications.history.forApplication(applicationId);

/**
 * A card on the printing desk, and the application it was cut from.
 *
 * Every step is a real call, as in the printing suite: `pending_print` on the card and
 * `for_printing` on the application are Phase 5C's own doing rather than a hand-written status.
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

/** A card that has been through the printer once, successfully: what readiness is asked about. */
async function printedCard(
  email = juan.email,
): Promise<{ recordId: string; applicationId: string }> {
  const card = await cardOnTheDesk(email);

  const printed = await printRecord(await adminToken(), card.recordId, { result: 'printed_ok' });
  expect(printed.status).toBe(200);
  expect(printed.body.record.status).toBe('printed');

  return card;
}

const cardOf = (recordId: string) =>
  fixture.idRecords.cards.find((card) => card.idRecordId === recordId);

/**
 * Give a card, or the application behind it, a status no implemented route reaches.
 *
 * Readiness reads both halves and answers differently for each combination, and the vocabulary holds
 * statuses that only a later phase - or a legacy row - can leave behind. Supplying one is the only way
 * to ask about it, and the request under test never writes the state it refuses or alarms on.
 */
function placeCard(recordId: string, cardStatus: IdRecordStatus): void {
  fixture.idRecords.editCard(recordId, { cardStatus });
}

function placeApplication(applicationId: string, status: ApplicationStatus): void {
  fixture.applications.setStatus(applicationId, status);
}

describe('a printed card the office says may be handed over', () => {
  it('moves the card and its application together', async () => {
    const { recordId, applicationId } = await printedCard();

    const response = await markReady(await adminToken(), recordId);

    expect(response.status).toBe(200);
    expect(response.body.record).toMatchObject({ id: recordId, status: 'ready_for_release' });
    expect(response.body.application).toMatchObject({
      id: applicationId,
      status: 'ready_for_release',
    });

    // The pair, not just the card: a ready card whose application still says `for_printing` is the
    // half-committed state the guarded updates exist to make impossible.
    expect(cardOf(recordId)?.cardStatus).toBe('ready_for_release');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('ready_for_release');
  });

  it('describes the application with the three fields the office acts on', async () => {
    const { recordId, applicationId } = await printedCard();
    const applicationNumber = fixture.applications.rows.find(
      (row) => row.id === applicationId,
    )?.applicationNumber;

    const response = await markReady(await adminToken(), recordId);

    // An exact key set, because the promise is that this half is a pointer into the application
    // surface rather than a second copy of the row to keep in step with the first.
    expect(response.body.application).toEqual({
      id: applicationId,
      applicationNumber,
      status: 'ready_for_release',
    });
  });

  it('records one transition, signed by the administrator who asked', async () => {
    const { recordId, applicationId } = await printedCard();
    const before = historyOf(applicationId);

    await markReady(await adminToken(), recordId);

    const history = historyOf(applicationId);
    expect(history).toHaveLength(before.length + 1);
    expect(history.at(-1)).toMatchObject({
      fromStatus: 'for_printing',
      toStatus: 'ready_for_release',
      changedBy: admin.id,
      changedByRole: 'admin',
      // `application_status_history_reason_when_negative` wants an explanation of a refusal or a
      // correction. A card being declared ready is neither, and an invented reason would be the audit
      // trail claiming it needed one.
      reason: null,
    });
  });

  it('asks with the actor snapshot and nothing else', async () => {
    const { recordId } = await printedCard();

    await markReady(await adminToken(), recordId);

    expect(fixture.idRecords.readyWrites.at(-1)).toEqual({
      recordId,
      actorUserId: admin.id,
      actorRole: 'admin',
    });
  });

  it('leaves a ready card ready when the printer runs again', async () => {
    // Rules 5 and 6 meet here: the reprint is accepted, and it neither reverses the readiness nor
    // re-states it. The card's status is the office's word, not a count of passes.
    const { recordId, applicationId } = await printedCard();
    const token = await adminToken();

    expect((await markReady(token, recordId)).status).toBe(200);
    const reprint = await printRecord(token, recordId, { result: 'printed_ok' });

    expect(reprint.status).toBe(200);
    expect(reprint.body.record.status).toBe('ready_for_release');
    expect(reprint.body.event.attempt).toBe(2);
    expect(historyOf(applicationId).at(-1)?.toStatus).toBe('ready_for_release');
  });
});

describe('the same request a second time', () => {
  it('answers 200 and writes nothing', async () => {
    const { recordId, applicationId } = await printedCard();
    const token = await adminToken();

    const first = await markReady(token, recordId);
    const history = historyOf(applicationId);

    const second = await markReady(token, recordId);

    // The card's own status is the idempotency key, so a double-clicked button is the same fact twice
    // rather than two facts: the same answer, no second line, no new attempt in the log.
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(historyOf(applicationId)).toHaveLength(history.length);
    expect(historyOf(applicationId).at(-1)?.toStatus).toBe('ready_for_release');
    expect(logged()).toHaveLength(1);
  });

  it('records the transition once however many times the office asks', async () => {
    const { recordId, applicationId } = await printedCard();
    const token = await adminToken();

    await markReady(token, recordId);
    await markReady(token, recordId);
    await markReady(token, recordId);

    expect(
      historyOf(applicationId).filter((entry) => entry.toStatus === 'ready_for_release'),
    ).toHaveLength(1);
  });
});

describe('what readiness refuses', () => {
  it('refuses a card that has never been through the printer', async () => {
    const { recordId, applicationId } = await cardOnTheDesk();
    const before = historyOf(applicationId);

    const response = await markReady(await adminToken(), recordId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
    expect(response.body.error.message).toContain('pending_print');

    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('for_printing');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('refuses a printed card whose log holds nothing but jams', async () => {
    // The `printed` status is supplied here because no route of this phase can produce it without a
    // success - `movesCard` writes `printed` only from `printed_ok`. A card that arrived at the status
    // some other way is the state D-1 is about, and the failed attempt below is earned by a real call.
    const { recordId, applicationId } = await cardOnTheDesk();
    placeCard(recordId, 'printed');

    const failed = await printRecord(await adminToken(), recordId, {
      result: 'printed_failed',
      note: 'Lamination bubble on every sheet.',
    });
    expect(failed.status).toBe(200);
    expect(logged().every((event) => event.result === 'printed_failed')).toBe(true);

    const before = historyOf(applicationId);
    const response = await markReady(await adminToken(), recordId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
    expect(response.body.error.message).toContain('not ready for release');
    expect(cardOf(recordId)?.cardStatus).toBe('printed');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('refuses a card that has left the office', async () => {
    const { recordId, applicationId } = await printedCard();
    const before = historyOf(applicationId);

    for (const closed of ['released', 'replaced', 'deactivated'] as const) {
      placeCard(recordId, closed);

      const response = await markReady(await adminToken(), recordId);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
      expect(response.body.error.message).toContain(closed);
    }

    // Three refusals are not three partial writes: both rows are exactly where the last successful
    // call left them, which for the application is still `for_printing`.
    expect((await fixture.applications.findById(applicationId))?.status).toBe('for_printing');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('refuses a printed card whose application is not in a status readiness moves from', async () => {
    const { recordId, applicationId } = await printedCard();
    placeApplication(applicationId, 'approved');
    const before = historyOf(applicationId);

    const response = await markReady(await adminToken(), recordId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
    expect(response.body.error.message).toContain('approved');

    expect(cardOf(recordId)?.cardStatus).toBe('printed');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });
});

describe('a legacy rfid_assigned application', () => {
  it('is accepted, and moves with the card', async () => {
    // An RFID scan used to be the step between printing and readiness, so rows written under that
    // lifecycle sit at `rfid_assigned` with a printed card behind them. Refusing them would strand a
    // card the office could no longer hand over by any route this phase offers.
    const { recordId, applicationId } = await printedCard();
    placeApplication(applicationId, 'rfid_assigned');

    const response = await markReady(await adminToken(), recordId);

    expect(response.status).toBe(200);
    expect(response.body.application.status).toBe('ready_for_release');
    expect(cardOf(recordId)?.cardStatus).toBe('ready_for_release');
    expect(historyOf(applicationId).at(-1)).toMatchObject({
      fromStatus: 'rfid_assigned',
      toStatus: 'ready_for_release',
    });
  });
});

describe('a pair that cannot exist', () => {
  it('alarms when the card is ready and the application is not', async () => {
    const { recordId, applicationId } = await printedCard();
    placeCard(recordId, 'ready_for_release');
    const before = historyOf(applicationId);

    const response = await markReady(await adminToken(), recordId);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('for_printing');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('alarms when the application is ready and the card is still printed', async () => {
    const { recordId, applicationId } = await printedCard();
    placeApplication(applicationId, 'ready_for_release');
    const before = historyOf(applicationId);

    const response = await markReady(await adminToken(), recordId);

    // The other direction of the same contradiction, and the same answer: writing the half the office
    // did not ask about is not this route's call to make.
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.cardStatus).toBe('printed');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('alarms when the card and its application name different students', async () => {
    const { recordId, applicationId } = await printedCard();
    fixture.idRecords.editCard(recordId, {
      cardStudentId: '11111111-1111-4111-8111-111111111111',
    });
    const before = historyOf(applicationId);

    const response = await markReady(await adminToken(), recordId);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.cardStatus).toBe('printed');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('alarms when the application behind the card is gone', async () => {
    // The foreign key says a card without an application is not a row PostgreSQL can hold, so this
    // branch has no integration equivalent and no route that reaches it. It is tested against the fake
    // because the answer it must give - a server error, not the 404 a missing id gets - is a decision
    // about what the office is told when the database contradicts itself.
    const { recordId } = await printedCard();
    const applicationId = cardOf(recordId)!.applicationId;
    const index = fixture.applications.rows.findIndex((row) => row.id === applicationId);
    fixture.applications.rows.splice(index, 1);

    const response = await markReady(await adminToken(), recordId);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.cardStatus).toBe('printed');
  });
});

describe('who may ask, and about what', () => {
  it('refuses a student and an anonymous caller', async () => {
    const { recordId } = await printedCard();

    expect((await markReady(await tokenFor(juan.email), recordId)).status).toBe(403);
    expect((await markReady('not-a-token', recordId)).status).toBe(401);

    expect(cardOf(recordId)?.cardStatus).toBe('printed');
    expect(fixture.idRecords.readyWrites).toHaveLength(0);
  });

  it('answers a card that is not in the table with 404', async () => {
    await printedCard();

    const response = await markReady(await adminToken(), '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b');

    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('ID record');
    expect(fixture.idRecords.readyWrites).toHaveLength(1);
    expect(fixture.idRecords.cards[0]?.cardStatus).toBe('printed');
  });

  it('answers a malformed id as a malformed request, not as a missing card', async () => {
    const { recordId } = await printedCard();

    const malformed = await markReady(await adminToken(), 'not-a-uuid');

    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });
    expect(recordId).toBe(fixture.idRecords.cards[0]?.idRecordId);
    expect(fixture.idRecords.readyWrites).toHaveLength(0);
  });
});
