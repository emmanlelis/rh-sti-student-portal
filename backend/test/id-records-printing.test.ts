import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IdRecordStatus } from '@rh-sti/shared';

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
 * Group 2's print surface: one route, one event row per accepted attempt, and a card status that
 * moves in one direction only.
 *
 * The card every test starts from is earned the way the workflow earns it - draft, two real
 * uploads, submit, a real administrator's decision, a real verification of the student account,
 * then a real `POST /id-records` - so it sits at
 * `pending_print` because the office cut it, not because a fixture declared it. The physical
 * statuses this phase has no writer for (`ready_for_release`, `released`, `replaced`,
 * `deactivated`) are placed on that earned card with `editCard`, and the test that needs them names
 * the shortcut at the line it happens: printing only ever refuses those cards, so what is supplied
 * by hand is the card's earlier history, never a result this call could have produced.
 *
 * What is under test is which attempts move the card, which change nothing but the log, and what a
 * refusal costs. The row-level guarantees - the attempt unique index, the note CHECK, the
 * append-only trigger - belong to the integration suite, because a fake process cannot interleave
 * two transactions. {@link FakeIdRecordsRepository.loseAttemptNumberRace} stands in for the second
 * writer only where the guard exists because a count taken under a lock can be contradicted.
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
});

const tokenFor = (email: string) => bearerToken(app, email);
const adminToken = () => tokenFor(admin.email);

function printRecord(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

/** The attempts recorded so far, oldest first - the log, not the response. */
const logged = () => fixture.idRecords.printEvents;

/**
 * A card on the printing desk, and the application it was cut from.
 *
 * Every step is a real call: an earned card is the only thing a print attempt may legitimately be
 * pointed at, and the `pending_print` it arrives with is Phase 5C's own doing rather than a
 * hand-written status.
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

/**
 * Give an earned card a physical status no route in this phase writes.
 *
 * Release, replacement and deactivation are later groups; a card that has lived through them is
 * still a state a print attempt has to answer, so it is supplied here and named where it is used.
 */
function placeCard(recordId: string, cardStatus: IdRecordStatus): void {
  fixture.idRecords.editCard(recordId, { cardStatus });
}

describe('a card that has not been printed yet', () => {
  it('prints it once: the card moves, and the attempt is in the log', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await printRecord(await adminToken(), recordId, { result: 'printed_ok' });

    expect(response.status).toBe(200);
    expect(response.body.record).toMatchObject({ id: recordId, status: 'printed' });
    expect(response.body.event).toMatchObject({
      idRecordId: recordId,
      attempt: 1,
      result: 'printed_ok',
      note: null,
    });

    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatchObject({
      idRecordId: recordId,
      attempt: 1,
      result: 'printed_ok',
      performedBy: admin.id,
      performedByRole: 'admin',
    });
  });

  it('leaves a card that failed where it was, and keeps what went wrong', async () => {
    // The status is the answer to "is there a printed card?", and a jam does not change it. The
    // note is the answer to "why", and without the row neither question has a record.
    const { recordId } = await cardOnTheDesk();

    const response = await printRecord(await adminToken(), recordId, {
      result: 'printed_failed',
      note: 'Tray 2 jammed on the third sheet.',
    });

    expect(response.status).toBe(200);
    expect(response.body.record.status).toBe('pending_print');
    expect(response.body.event).toMatchObject({
      attempt: 1,
      result: 'printed_failed',
      note: 'Tray 2 jammed on the third sheet.',
    });
    expect(fixture.idRecords.cards[0]?.cardStatus).toBe('pending_print');
  });

  it('refuses a failure with no explanation, and writes nothing at all', async () => {
    const { recordId } = await cardOnTheDesk();

    const refused = await printRecord(await adminToken(), recordId, { result: 'printed_failed' });

    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('VALIDATION_FAILED');
    expect(refused.body.error.details[0]).toMatchObject({ path: 'note' });

    // The refusal is the schema's, taken before the repository is reached - so there is no attempt
    // to undo, and the card is exactly where the previous caller left it.
    expect(logged()).toHaveLength(0);
    expect(fixture.idRecords.printWrites).toHaveLength(0);
    expect(fixture.idRecords.cards[0]?.cardStatus).toBe('pending_print');
  });

  it('does not accept a space as an explanation', async () => {
    const { recordId } = await cardOnTheDesk();

    const blank = await printRecord(await adminToken(), recordId, {
      result: 'printed_failed',
      note: '   ',
    });

    expect(blank.status).toBe(422);
    expect(blank.body.error.details[0]).toMatchObject({ path: 'note' });
    expect(logged()).toHaveLength(0);
  });

  it('keeps a note offered with a success and stores its absence as null', async () => {
    const { recordId } = await cardOnTheDesk();

    const blankNote = await printRecord(await adminToken(), recordId, {
      result: 'printed_ok',
      note: '  ',
    });
    expect(blankNote.status).toBe(200);
    expect(blankNote.body.event.note).toBeNull();

    const annotated = await printRecord(await adminToken(), recordId, {
      result: 'printed_ok',
      note: 'Reprinted with the colour ribbon.',
    });
    expect(annotated.body.event.note).toBe('Reprinted with the colour ribbon.');

    expect(logged().map((event) => event.note)).toEqual([
      null,
      'Reprinted with the colour ribbon.',
    ]);
  });
});

describe('a card that has already come out of the machine', () => {
  it('reprints it as another attempt, not as a second printing', async () => {
    const { recordId } = await cardOnTheDesk();
    expect((await printRecord(await adminToken(), recordId, { result: 'printed_ok' })).status).toBe(
      200,
    );

    const reprint = await printRecord(await adminToken(), recordId, { result: 'printed_ok' });

    // `printed` in, `printed` out. A reprint is an additional pass at the printer; the status would
    // only move backwards if an attempt could reverse one, and none of them can.
    expect(reprint.status).toBe(200);
    expect(reprint.body.record.status).toBe('printed');
    expect(reprint.body.event).toMatchObject({ attempt: 2, result: 'printed_ok' });
    expect(logged().map((event) => event.attempt)).toEqual([1, 2]);
  });

  it('records a failed reprint without touching the status', async () => {
    const { recordId } = await cardOnTheDesk();
    await printRecord(await adminToken(), recordId, { result: 'printed_ok' });

    const failed = await printRecord(await adminToken(), recordId, {
      result: 'printed_failed',
      note: 'The second card came out smudged.',
    });

    expect(failed.status).toBe(200);
    expect(failed.body.record.status).toBe('printed');
    expect(failed.body.event).toMatchObject({ attempt: 2, result: 'printed_failed' });
  });

  it('treats a card waiting for release exactly the same way', async () => {
    // `ready_for_release` has no writer until the release route exists, so the physical state is
    // placed by hand on the earned card. What is under test is only that printing cannot demote it.
    const { recordId } = await cardOnTheDesk();
    placeCard(recordId, 'ready_for_release');

    const reprint = await printRecord(await adminToken(), recordId, { result: 'printed_ok' });

    expect(reprint.status).toBe(200);
    expect(reprint.body.record.status).toBe('ready_for_release');
    expect(reprint.body.event.attempt).toBe(1);

    const failed = await printRecord(await adminToken(), recordId, {
      result: 'printed_failed',
      note: 'Ran out of white card stock.',
    });
    expect(failed.body.record.status).toBe('ready_for_release');
    expect(failed.body.event.attempt).toBe(2);
  });
});

describe('a card the printer has nothing to do with', () => {
  // Every one of these statuses is placed by hand for the same reason: no route in this phase
  // writes them, and none of them is reachable from a print attempt either - which is the rule.
  it.each(['released', 'replaced', 'deactivated'] as const)(
    'refuses a %s card with a specific code and no event',
    async (cardStatus) => {
      const { recordId } = await cardOnTheDesk();
      placeCard(recordId, cardStatus);

      const response = await printRecord(await adminToken(), recordId, { result: 'printed_ok' });

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('ID_RECORD_NOT_PRINTABLE');
      expect(response.body.error.message).toContain(cardStatus);

      // The refusal costs the log nothing. An office that printed a released card would have to be
      // told about it, and a row written for an attempt that never reached the machine would be a
      // lie about a card that is already in a student's hand. The card is still read and locked
      // first - that is how the status is known - so the absence of an event, not of a query, is
      // the guarantee.
      expect(logged()).toHaveLength(0);
      expect(fixture.idRecords.cards[0]?.cardStatus).toBe(cardStatus);
    },
  );

  it('refuses a released card although released is a live status', async () => {
    // Live and printable are two different questions - `ID_RECORD_LIVE_STATUSES` holds `released`
    // because the student still holds the card, `PRINTABLE_ID_RECORD_STATUSES` excludes it because
    // the office no longer has the card to print. A test that used one list for the other would
    // pass against a repository that confused them.
    const { recordId } = await cardOnTheDesk();
    placeCard(recordId, 'released');

    const response = await printRecord(await adminToken(), recordId, { result: 'printed_ok' });

    expect(response.status).toBe(409);
    expect(
      (
        await request(app)
          .get(`${API}/me`)
          .set('Authorization', `Bearer ${await tokenFor(juan.email)}`)
      ).body.liveIdRecord,
    ).toMatchObject({ id: recordId, status: 'released' });
  });
});

describe('the attempt number', () => {
  it('counts every accepted request, and only the server chooses the number', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    const attempts = [];
    for (const body of [
      { result: 'printed_failed', note: 'First sheet misaligned.' },
      { result: 'printed_ok' },
      { result: 'printed_ok' },
    ]) {
      const response = await printRecord(token, recordId, body);
      expect(response.status).toBe(200);
      attempts.push(response.body.event.attempt);
    }

    expect(attempts).toEqual([1, 2, 3]);
    expect(logged().map((event) => event.result)).toEqual([
      'printed_failed',
      'printed_ok',
      'printed_ok',
    ]);
  });

  it('counts per card, so two students do not share a sequence', async () => {
    const juans = await cardOnTheDesk();
    const marias = await cardOnTheDesk(maria.email);
    const token = await adminToken();

    // Both are the office's first pass at their own card. A global counter would make an attempt
    // number mean "the nth card this printer ever touched" rather than "the nth try at this card".
    const first = await printRecord(token, juans.recordId, { result: 'printed_ok' });
    const second = await printRecord(token, marias.recordId, { result: 'printed_ok' });

    expect(first.body.event).toMatchObject({ idRecordId: juans.recordId, attempt: 1 });
    expect(second.body.event).toMatchObject({ idRecordId: marias.recordId, attempt: 1 });
  });

  it('records the same request twice as two attempts, because there is no idempotency key', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();
    const body = { result: 'printed_ok' };

    const first = await printRecord(token, recordId, body);
    const second = await printRecord(token, recordId, body);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.event.id).not.toBe(first.body.event.id);
    expect(second.body.event.attempt).toBe(2);
    expect(logged()).toHaveLength(2);

    // The card moved once and stayed there: the second attempt is a log entry, not a state change.
    expect(second.body.record.status).toBe('printed');
  });

  it('alarms when two attempts claim the same number, and records neither', async () => {
    // The count is taken under the card's own lock, so the index can only be contradicted by a
    // writer that did not take it. That is a bug to log, not a collision to retry.
    const { recordId } = await cardOnTheDesk();
    fixture.idRecords.loseAttemptNumberRace = true;

    const response = await printRecord(await adminToken(), recordId, { result: 'printed_ok' });

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(logged()).toHaveLength(0);
    expect(fixture.idRecords.cards[0]?.cardStatus).toBe('pending_print');
  });
});

describe('what an attempt is signed with, and what printing never touches', () => {
  it('records who stood at the machine and when it ran', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await printRecord(await adminToken(), recordId, { result: 'printed_ok' });

    const write = fixture.idRecords.printWrites.at(-1);
    expect(write).toMatchObject({
      recordId,
      result: 'printed_ok',
      actorUserId: admin.id,
      actorRole: 'admin',
    });
    expect(new Date(response.body.event.occurredAt).toISOString()).toBe(
      response.body.event.occurredAt,
    );
    expect(logged()[0]).toMatchObject({ performedBy: admin.id, performedByRole: 'admin' });
  });

  it('never moves the application and never adds a line to its history', async () => {
    const { recordId, applicationId } = await cardOnTheDesk();

    const before = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);
    expect(before.body.application.status).toBe('for_printing');
    const history = fixture.applications.history.forApplication(applicationId);
    expect(history.length).toBeGreaterThan(0);
    expect(history.at(-1)?.toStatus).toBe('for_printing');

    const token = await adminToken();
    await printRecord(token, recordId, { result: 'printed_ok' });
    await printRecord(token, recordId, { result: 'printed_failed', note: 'Faded on the right.' });
    await printRecord(token, recordId, { result: 'printed_ok' });

    const after = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    // `for_printing` means there is a card to print, which three attempts neither confirm nor
    // cancel; the application leaves that status when the office says the card may be handed over,
    // an action on a different object with its own route.
    expect(after.body.application.status).toBe('for_printing');
    expect(fixture.applications.history.forApplication(applicationId)).toHaveLength(history.length);
    expect(fixture.applications.history.forApplication(applicationId).at(-1)?.toStatus).toBe(
      'for_printing',
    );
  });
});

describe('who may report an attempt', () => {
  it('refuses a student and an anonymous caller', async () => {
    const { recordId } = await cardOnTheDesk();

    expect(
      (await printRecord(await tokenFor(juan.email), recordId, { result: 'printed_ok' })).status,
    ).toBe(403);
    expect((await printRecord('not-a-token', recordId, { result: 'printed_ok' })).status).toBe(401);

    expect(logged()).toHaveLength(0);
  });

  it('answers a card that is not in the table with 404', async () => {
    await cardOnTheDesk();

    const response = await printRecord(await adminToken(), '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b', {
      result: 'printed_ok',
    });

    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('ID record');
    expect(logged()).toHaveLength(0);
  });

  it('answers a malformed id as a malformed request, not as a missing card', async () => {
    const { recordId } = await cardOnTheDesk();

    const malformed = await printRecord(await adminToken(), 'not-a-uuid', { result: 'printed_ok' });

    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });

    // The refusal is not an empty table talking: the desk holds exactly the card whose id would have
    // been printed, and the malformed request reached neither it nor the log.
    expect(recordId).toBe(fixture.idRecords.cards[0]?.idRecordId);
    expect(logged()).toHaveLength(0);
  });

  it('refuses a result the vocabulary does not contain', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await printRecord(await adminToken(), recordId, { result: 'printed_maybe' });

    expect(response.status).toBe(422);
    expect(response.body.error.details[0]).toMatchObject({ path: 'result' });
    expect(logged()).toHaveLength(0);
  });
});
