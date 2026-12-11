import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ApplicationStatus, IdRecordStatus } from '@rh-sti/shared';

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
 * Group 6B's release surface: one route, one administrator saying the card changed hands, and the
 * three columns of one row that record whose hands it changed into.
 *
 * The card every test starts from is earned by the workflow that produces it - draft, two real
 * uploads, submit, a real approval, a real account verification, a real `POST /id-records`, a real
 * successful print, a real readiness - so it arrives at `ready_for_release` with a print log behind
 * it because the office did those things, not because a fixture declared a status. What no route in
 * this phase writes is still supplied by hand and named at the line it happens: a closed status, an
 * application readiness never moved, a card whose copy names a different student. Each is a *prior*
 * the call has to answer correctly, never a result this call could have produced.
 *
 * What is under test is which pairs leave the office, which are refused with a sentence the office can
 * act on, which are alarms rather than refusals, and - the promise that distinguishes a hand-over from
 * a status change - what a second request does to the timestamp and the attribution the first one
 * wrote. The guarantees that need two transactions, the guarded update matching zero rows, the lock
 * order and the rollback belong to the integration and concurrency suites, because a fake process
 * cannot interleave them.
 */

const { juan, admin } = people;

/** A second office account, so a replay can be asked by hands other than the ones that released. */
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

function printRecord(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function markReady(token: string, recordId: string) {
  return request(app)
    .post(`${API}/id-records/${recordId}/ready-for-release`)
    .set('Authorization', `Bearer ${token}`);
}

/** The route under test: no body, because who handed a card over is a fact the token already states. */
function releaseRecord(token: string, recordId: string, body?: Record<string, unknown>) {
  const call = request(app)
    .post(`${API}/id-records/${recordId}/release`)
    .set('Authorization', `Bearer ${token}`);

  return body ? call.send(body) : call;
}

const historyOf = (applicationId: string) =>
  fixture.applications.history.forApplication(applicationId);

const cardOf = (recordId: string): FakeIdRecord | undefined =>
  fixture.idRecords.cards.find((card) => card.idRecordId === recordId);

const releasedLines = (applicationId: string) =>
  historyOf(applicationId).filter((entry) => entry.toStatus === 'released');

/**
 * A card on the printing desk, and the application it was cut from.
 *
 * Every step is a real call, as in the readiness suite: `pending_print` and `for_printing` are Phase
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

  const printed = await printRecord(await adminToken(), card.recordId, { result: 'printed_ok' });
  expect(printed.status).toBe(200);
  expect(printed.body.record.status).toBe('printed');

  return card;
}

/** A card the office has said may be handed over: the exact state a release request is made about. */
async function readyCard(email = juan.email): Promise<{ recordId: string; applicationId: string }> {
  const card = await printedCard(email);

  const ready = await markReady(await adminToken(), card.recordId);
  expect(ready.status).toBe(200);
  expect(ready.body.record.status).toBe('ready_for_release');

  return card;
}

/**
 * Give a card, or the application behind it, a status no implemented route reaches.
 *
 * Release reads both halves and answers differently for each combination, and the vocabulary holds
 * statuses that only a later phase - or a legacy row - can leave behind. Supplying one is the only way
 * to ask about it, and the request under test never writes the state it refuses or alarms on.
 */
function placeCard(recordId: string, cardStatus: IdRecordStatus): void {
  fixture.idRecords.editCard(recordId, { cardStatus });
}

function placeApplication(applicationId: string, status: ApplicationStatus): void {
  fixture.applications.setStatus(applicationId, status);
}

describe('the office hands a ready card over', () => {
  it('moves the card and its application together', async () => {
    const { recordId, applicationId } = await readyCard();

    const response = await releaseRecord(await adminToken(), recordId);

    expect(response.status).toBe(200);
    // D-4's pair, in the shape readiness already used: the card, and the three fields of the
    // application that moved with it.
    expect(Object.keys(response.body).sort()).toEqual(['application', 'record']);
    expect(response.body.record).toMatchObject({ id: recordId, status: 'released' });
    expect(response.body.application).toMatchObject({ id: applicationId, status: 'released' });

    expect(cardOf(recordId)?.cardStatus).toBe('released');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('released');
  });

  it('describes the application with the three fields the office acts on', async () => {
    const { recordId, applicationId } = await readyCard();
    const applicationNumber = fixture.applications.rows.find(
      (row) => row.id === applicationId,
    )?.applicationNumber;

    const response = await releaseRecord(await adminToken(), recordId);

    // An exact key set, because the release answer is the readiness answer: no fourth object, and no
    // copy of the application row for a second surface to keep in step.
    expect(response.body.application).toEqual({
      id: applicationId,
      applicationNumber,
      status: 'released',
    });
  });

  it('records who handed it over, in whose capacity, and when', async () => {
    const { recordId } = await readyCard();
    const created = cardOf(recordId)!.createdAt;

    await releaseRecord(await adminToken(), recordId);

    const card = cardOf(recordId);
    expect(card?.releasedBy).toBe(admin.id);
    expect(card?.releasedByRole).toBe('admin');
    // The stamp is the transaction's own clock rather than a caller's claim: nothing in the request
    // named a time, and nothing named a person beyond the token they signed in with.
    expect(card?.releasedAt).toBeInstanceOf(Date);
    expect(card?.releasedAt!.getTime()).toBeGreaterThanOrEqual(created.getTime());
  });

  it('records one transition, signed by the administrator who asked', async () => {
    const { recordId, applicationId } = await readyCard();
    const before = historyOf(applicationId);

    await releaseRecord(await adminToken(), recordId);

    const history = historyOf(applicationId);
    expect(history).toHaveLength(before.length + 1);
    expect(history.at(-1)).toMatchObject({
      fromStatus: 'ready_for_release',
      toStatus: 'released',
      changedBy: admin.id,
      changedByRole: 'admin',
      // The hand-over is neither a refusal nor a correction, so the reason CHECK stays unsatisfied and
      // the audit trail does not claim the office had to explain itself.
      reason: null,
    });
  });

  it('asks with the actor snapshot and nothing else', async () => {
    const { recordId } = await readyCard();

    await releaseRecord(await adminToken(), recordId);

    expect(fixture.idRecords.releaseWrites.at(-1)).toEqual({
      recordId,
      actorUserId: admin.id,
      actorRole: 'admin',
    });
  });

  it('takes no word from the caller', async () => {
    const { recordId } = await readyCard();

    // The route has no body schema, so a caller that sends one is ignored rather than refused - and
    // what it tried to say reaches neither row. `releasedBy` is the interesting one: the attribution
    // this route exists to write is the one the token supports.
    const response = await releaseRecord(await adminToken(), recordId, {
      status: 'deactivated',
      releasedBy: '22222222-2222-4222-8222-222222222222',
      releasedAt: '2020-01-01T00:00:00.000Z',
    });

    expect(response.status).toBe(200);
    expect(response.body.record.status).toBe('released');
    expect(cardOf(recordId)?.cardStatus).toBe('released');
    expect(cardOf(recordId)?.releasedBy).toBe(admin.id);
  });
});

describe('the same hand-over asked about twice', () => {
  it('answers 200 and rewrites nothing', async () => {
    const { recordId, applicationId } = await readyCard();
    const token = await adminToken();

    const first = await releaseRecord(token, recordId);
    const stamped = cardOf(recordId);
    const history = historyOf(applicationId);

    const second = await releaseRecord(token, recordId);

    // The card's own status is the key, so a double-clicked button restates the first call instead of
    // adding a second fact: the same answer, the same row, the same timestamp, no new line.
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(cardOf(recordId)).toEqual(stamped);
    expect(historyOf(applicationId)).toHaveLength(history.length);
  });

  it('keeps the first administrator on the row when a second one asks', async () => {
    const { recordId, applicationId } = await readyCard();

    const first = await releaseRecord(await adminToken(), recordId);
    const stamped = cardOf(recordId);

    const replay = await releaseRecord(await otherToken(), recordId);

    // A replay is not a signature. The assistant who answers the second click did not hand the card
    // over, and the row that says who did is untouched - which is the promise the three columns exist
    // to keep, and the reason this cannot be the same write as the first call.
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(cardOf(recordId)).toEqual(stamped);
    expect(releasedLines(applicationId)).toHaveLength(1);
  });

  it('reports a card the student has since asked to replace as already handed over', async () => {
    // Not a split: Stage A suspends the application and deliberately leaves the card at `released`, so
    // this pair is one the replacement workflow produces on every eligible request. The office asking
    // about its release is asking about something that genuinely happened, and the answer it needs is
    // the card's - not a server error that sends it looking for a bug.
    const { recordId, applicationId } = await readyCard();
    const token = await adminToken();

    await releaseRecord(token, recordId);
    const stamped = cardOf(recordId);

    placeApplication(applicationId, 'replacement_requested');

    const replay = await releaseRecord(token, recordId);

    expect(replay.status).toBe(200);
    expect(replay.body.record.status).toBe('released');
    expect(replay.body.application.status).toBe('replacement_requested');
    expect(cardOf(recordId)).toEqual(stamped);
    expect(releasedLines(applicationId)).toHaveLength(1);
  });
});

describe('what release refuses', () => {
  it('refuses a card the office has not said is ready', async () => {
    const { recordId, applicationId } = await cardOnTheDesk();
    const before = historyOf(applicationId);

    const response = await releaseRecord(await adminToken(), recordId);

    expect(response.status).toBe(409);
    // The readiness code, widened rather than duplicated: both refusals send the caller back to the
    // desk, and neither is a reason to re-send the request.
    expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
    expect(response.body.error.message).toContain('pending_print');

    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect(cardOf(recordId)?.releasedAt).toBeNull();
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('refuses a printed card nobody has declared ready', async () => {
    const { recordId, applicationId } = await printedCard();
    const before = historyOf(applicationId);

    const response = await releaseRecord(await adminToken(), recordId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
    expect(response.body.error.message).toContain('printed');
    expect(cardOf(recordId)?.cardStatus).toBe('printed');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('refuses a card the office has replaced or deactivated', async () => {
    const { recordId, applicationId } = await readyCard();
    const before = historyOf(applicationId);

    for (const closed of ['replaced', 'deactivated'] as const) {
      placeCard(recordId, closed);

      const response = await releaseRecord(await adminToken(), recordId);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
      expect(response.body.error.message).toContain(closed);
    }

    // Two refusals are not two partial writes: the card carries no hand-over, and the application is
    // exactly where readiness left it.
    expect(cardOf(recordId)?.releasedAt).toBeNull();
    expect((await fixture.applications.findById(applicationId))?.status).toBe('ready_for_release');
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it.each(['replaced', 'deactivated'] as const)(
    'refuses a card the office closed "%s" after handing it over, whose application is still released',
    async (status) => {
      // The other half of the split rule, and the reason it is narrow: closing a card keeps the
      // hand-over on the row, so an application at `released` beside a closed card is what a card
      // that was given and then withdrawn or replaced actually looks like. It is the office having no
      // card to hand over - a 409 - not a database that disagrees with itself. The `deactivated` half
      // is now a pair Phase 6C's own route produces; `replaced` still arrives only with an issuance,
      // so the fake is the shorter way to put the card in the other status and prove the release route
      // does not care which of them closed it.
      const { recordId, applicationId } = await readyCard();
      const token = await adminToken();
      expect((await releaseRecord(token, recordId)).status).toBe(200);

      placeCard(recordId, status);
      const before = historyOf(applicationId);

      const response = await releaseRecord(token, recordId);

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
      expect(response.body.error.message).toContain(status);
      // The hand-over the closed row remembers is still the one the first call wrote, and a refusal
      // adds nothing to the timeline.
      expect(cardOf(recordId)?.releasedBy).toBe(admin.id);
      expect(historyOf(applicationId)).toHaveLength(before.length);
    },
  );

  it('refuses a ready card whose application is not where readiness left it', async () => {
    // The card is supplied at `ready_for_release` because readiness moves both halves and this pair has
    // only one moved: it is a prior, not a result.
    const { recordId, applicationId } = await printedCard();
    placeCard(recordId, 'ready_for_release');
    const before = historyOf(applicationId);

    const response = await releaseRecord(await adminToken(), recordId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_RELEASABLE');
    expect(response.body.error.message).toContain('for_printing');

    expect(cardOf(recordId)?.cardStatus).toBe('ready_for_release');
    expect(cardOf(recordId)?.releasedAt).toBeNull();
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });
});

describe('a pair that cannot exist', () => {
  it('alarms when the application is released and the card is still on the shelf', async () => {
    const { recordId, applicationId } = await readyCard();
    placeApplication(applicationId, 'released');
    const before = historyOf(applicationId);

    const response = await releaseRecord(await adminToken(), recordId);

    // The application is ahead of its card, which is the direction of this contradiction a second call
    // cannot resolve: making the pair agree would mean deciding which row is the wrong one.
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.cardStatus).toBe('ready_for_release');
    expect(cardOf(recordId)?.releasedAt).toBeNull();
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it.each(['pending_print', 'printed'] as const)(
    'alarms when the application is released and the card has only reached "%s"',
    async (status) => {
      // The same contradiction arrived at two steps earlier. `released` is a status only the
      // hand-over writes, and it writes the card's own `released` in the same transaction, so this
      // pair is not an office that is early - no request sequence leaves a card behind the
      // application it moved. And it is not the 409 case either: the 409 sends the desk to the
      // printer, and nothing at the printer will change this application row.
      const { recordId, applicationId } =
        status === 'printed' ? await printedCard() : await cardOnTheDesk();
      placeApplication(applicationId, 'released');
      const before = historyOf(applicationId);

      const response = await releaseRecord(await adminToken(), recordId);

      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');

      // No repair, and no invented half: the card stays where the print left it with no
      // attribution, the application stays ahead, and no transition names a hand-over.
      expect(cardOf(recordId)?.cardStatus).toBe(status);
      expect(cardOf(recordId)?.releasedAt).toBeNull();
      expect(cardOf(recordId)?.releasedBy).toBeNull();
      expect(cardOf(recordId)?.releasedByRole).toBeNull();
      expect((await fixture.applications.findById(applicationId))?.status).toBe('released');
      expect(historyOf(applicationId)).toHaveLength(before.length);
    },
  );

  it('alarms when a released card belongs to an application that was never released', async () => {
    const { recordId, applicationId } = await readyCard();
    const token = await adminToken();

    await releaseRecord(token, recordId);
    placeApplication(applicationId, 'approved');
    const history = historyOf(applicationId);

    const response = await releaseRecord(token, recordId);

    // The other half of the same impossible pair, and the reason "the card says released" is not by
    // itself a sufficient idempotency key: an application at `approved` behind a released card is not a
    // hand-over that completed, and answering 200 would be the API agreeing with the corruption.
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.releasedBy).toBe(admin.id);
    expect(historyOf(applicationId)).toHaveLength(history.length);
  });

  it('alarms when the card and its application name different students', async () => {
    const { recordId, applicationId } = await readyCard();
    fixture.idRecords.editCard(recordId, {
      cardStudentId: '11111111-1111-4111-8111-111111111111',
    });
    const before = historyOf(applicationId);

    const response = await releaseRecord(await adminToken(), recordId);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.releasedAt).toBeNull();
    expect(historyOf(applicationId)).toHaveLength(before.length);
  });

  it('alarms when the application behind the card is gone', async () => {
    // The foreign key says a card without an application is not a row PostgreSQL can hold, so this
    // branch has no integration equivalent and no route that reaches it. It is tested against the fake
    // because the answer it must give - a server error, not the 404 a missing id gets - is a decision
    // about what the office is told when the database contradicts itself.
    const { recordId } = await readyCard();
    const applicationId = cardOf(recordId)!.applicationId;
    const index = fixture.applications.rows.findIndex((row) => row.id === applicationId);
    fixture.applications.rows.splice(index, 1);

    const response = await releaseRecord(await adminToken(), recordId);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(cardOf(recordId)?.cardStatus).toBe('ready_for_release');
  });
});

describe('who may ask, and about what', () => {
  it('refuses a student and an anonymous caller', async () => {
    const { recordId } = await readyCard();

    expect((await releaseRecord(await tokenFor(juan.email), recordId)).status).toBe(403);
    expect((await releaseRecord('not-a-token', recordId)).status).toBe(401);

    expect(cardOf(recordId)?.cardStatus).toBe('ready_for_release');
    expect(cardOf(recordId)?.releasedAt).toBeNull();
    expect(fixture.idRecords.releaseWrites).toHaveLength(0);
  });

  it('answers a card that is not in the table with 404', async () => {
    await readyCard();

    const response = await releaseRecord(
      await adminToken(),
      '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b',
    );

    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('ID record');
    expect(fixture.idRecords.releaseWrites).toHaveLength(1);
    expect(fixture.idRecords.cards[0]?.cardStatus).toBe('ready_for_release');
  });

  it('answers a malformed id as a malformed request, not as a missing card', async () => {
    const { recordId } = await readyCard();

    const malformed = await releaseRecord(await adminToken(), 'not-a-uuid');

    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });
    expect(recordId).toBe(fixture.idRecords.cards[0]?.idRecordId);
    expect(fixture.idRecords.releaseWrites).toHaveLength(0);
  });
});
