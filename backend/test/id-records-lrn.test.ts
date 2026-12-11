import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LRN_MESSAGE, type IdRecordStatus } from '@rh-sti/shared';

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
 * The number printed on the front of the card, and the one write this surface takes on a card that has
 * already left the office.
 *
 * The card every test starts from is earned the way the framing and back suites earn it - draft, two
 * real uploads, a real verification, a real submit, a real approval, a real `POST /id-records` - so the
 * request under test is asked about a card the desk actually has. What no route reaches is supplied by
 * hand and named where it happens: a card the office closed, a card that is not in the table at all.
 *
 * Four things are what most of these tests exist to keep.
 *
 * 1. **A released card takes its number.** The framing and the back close at `released` because the desk
 *    previews them; this column is read off the plastic the student is holding. Every card released
 *    before the column existed is in exactly that state, which is the case the office is catching up on.
 * 2. **One part, sent whole.** `{ lrn }` is the body, and `null` inside it is the desk saying this card
 *    has no recorded number - the same absence the column held before anyone typed one, not "leave the
 *    last answer alone".
 * 3. **The rule is the desk's rule.** Twelve digits, spaces trimmed on the way in, a separator refused
 *    with the sentence the box already shows. A number that prints as a gap is worse than a box the
 *    operator sees is empty.
 * 4. **Nothing else moves.** The status, the application, the print log and the history are untouched,
 *    a print run records no number on its own, and the same call twice leaves one fact.
 * 5. **A number is one learner's.** The owner's ruling of 2026-11-24: twelve digits already keyed onto
 *    another learner's card are refused, and the same twelve on the same learner's second card are not.
 *
 * What this suite cannot prove is what the column itself refuses: a thirteen-digit value reaching the
 * row, a `DEFAULT ''` where there should be NULL. Those belong to `lrn-schema-contract.test.ts` and to
 * the integration suite.
 */

const { juan, maria, admin } = people;

/** A card that exists and belongs to nobody's workflow but this suite's. */
const ABSENT_RECORD_ID = '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b';

const LRN = '107949150106';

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

function sendLrn(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/id-records/${recordId}/lrn`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

const historyOf = (applicationId: string) =>
  fixture.applications.history.forApplication(applicationId);

const cardOf = (recordId: string): FakeIdRecord | undefined =>
  fixture.idRecords.cards.find((card) => card.idRecordId === recordId);

/** A card on the printing desk, and the application it was cut from - every step a real call. */
async function cardOnTheDesk(
  email = juan.email,
  { verdict = true }: { verdict?: boolean } = {},
): Promise<{ recordId: string; applicationId: string }> {
  const draft = await openDraft(app, email, COMPLETE_INFORMATION);
  await uploadBoth(app, email, draft.id);
  // A learner who has been through this journey once has the office's verdict already, which is what
  // the second card's test wants: a re-ask would be a second decision in a test about a number.
  if (verdict) await verifyAccount(app, studentIdOf(email));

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
  // A card nobody has keyed a number onto is the state every card in the school's history was in before
  // the column existed: an honest absence, which the student's virtual ID prints as an empty LRN line.
  expect(created.body.record.lrn).toBeNull();

  return { recordId: created.body.record.id as string, applicationId: draft.id };
}

/**
 * Give a card a status no earlier write path in this module would accept.
 *
 * Reaching `released` through the routes would put a readiness and two print calls into every test
 * about which statuses take a number, and `replaced` has no route in this file that reaches it at all.
 */
function placeCard(recordId: string, cardStatus: IdRecordStatus): void {
  fixture.idRecords.editCard(recordId, { cardStatus });
}

describe('the office keys the printed number onto a card', () => {
  it('writes the number onto the card and answers with the card', async () => {
    const { recordId, applicationId } = await cardOnTheDesk();
    const history = historyOf(applicationId);

    const response = await sendLrn(await adminToken(), recordId, { lrn: LRN });

    expect(response.status).toBe(200);
    // One object, because one column moved: no application beside it, no event under it.
    expect(Object.keys(response.body)).toEqual(['record']);
    expect(response.body.record).toMatchObject({ id: recordId, lrn: LRN });

    expect(cardOf(recordId)?.lrn).toBe(LRN);

    // The four things a number write must never do.
    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('for_printing');
    expect(historyOf(applicationId)).toHaveLength(history.length);
    expect(fixture.idRecords.printEvents).toHaveLength(0);
  });

  it.each(['printed', 'ready_for_release', 'released', 'replaced', 'deactivated'] as const)(
    'takes the number on a card at any status, including one that is "%s"',
    async (status) => {
      const { recordId } = await cardOnTheDesk();
      placeCard(recordId, status);

      const response = await sendLrn(await adminToken(), recordId, { lrn: LRN });

      // This is the reported bug in its narrowest form: a card the office already handed over, whose
      // student's virtual ID shows no number. A closed status is a fact about where the plastic is, not
      // a reason the row cannot carry the digits printed on it.
      expect(response.status).toBe(200);
      expect(response.body.record).toMatchObject({ status, lrn: LRN });
      expect(cardOf(recordId)).toMatchObject({ cardStatus: status, lrn: LRN });
    },
  );

  it('clears the number when the desk sends the absence', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    await sendLrn(token, recordId, { lrn: LRN });
    const cleared = await sendLrn(token, recordId, { lrn: null });

    // `null` is a value here, not an omitted field: the only way a wrongly keyed number can be taken off
    // a card, and the reason an empty box saves rather than doing nothing.
    expect(cleared.status).toBe(200);
    expect(cleared.body.record.lrn).toBeNull();
    expect(cardOf(recordId)?.lrn).toBeNull();
  });

  it('answers the same number a second time with the same card', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    const first = await sendLrn(token, recordId, { lrn: LRN });
    const keyed = cardOf(recordId);

    const second = await sendLrn(token, recordId, { lrn: LRN });

    // A restatement, not a second fact: no attempt to renumber and no second row to disagree with.
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(cardOf(recordId)).toEqual(keyed);
  });

  it('stores the copied number without the spaces it was typed with', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendLrn(await adminToken(), recordId, { lrn: `  ${LRN}  ` });

    // A number lifted out of a spreadsheet arrives padded, and the padded form is what the column would
    // hold if the rule did not trim before it matched. The card prints digits, so the digits are stored.
    expect(response.status).toBe(200);
    expect(response.body.record.lrn).toBe(LRN);
    expect(cardOf(recordId)?.lrn).toBe(LRN);
  });

  it('keeps one card’s number on that card', async () => {
    const juans = await cardOnTheDesk(juan.email);
    const marias = await cardOnTheDesk(maria.email);

    await sendLrn(await adminToken(), juans.recordId, { lrn: LRN });

    expect(cardOf(juans.recordId)?.lrn).toBe(LRN);
    expect(cardOf(marias.recordId)?.lrn).toBeNull();

    const queue = await request(app)
      .get(`${API}/id-records`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(queue.status).toBe(200);
    const byId = new Map(
      (queue.body.items as { id: string; lrn: unknown }[]).map((i) => [i.id, i]),
    );
    expect(byId.get(juans.recordId)?.lrn).toBe(LRN);
    expect(byId.get(marias.recordId)?.lrn).toBeNull();
  });
});

describe('one number belongs to one learner', () => {
  it('refuses digits another learner’s card already carries', async () => {
    const juans = await cardOnTheDesk(juan.email);
    const marias = await cardOnTheDesk(maria.email);
    const token = await adminToken();

    await sendLrn(token, juans.recordId, { lrn: LRN });
    const refused = await sendLrn(token, marias.recordId, { lrn: LRN });

    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ID_RECORD_LRN_TAKEN');
    // Not "already taken": the desk cannot act on that. Either it misread the plastic or the school
    // enrolled one learner twice, and the first thing it needs is the learner the register says owns
    // the number - which is the other card's student, never the one being written.
    expect(refused.body.error.message).toContain(juan.number);
    expect(refused.body.error.message).not.toContain(maria.number);

    // The refusal is a refusal, not a partial write, and it leaves the holder's row alone.
    expect(cardOf(marias.recordId)?.lrn).toBeNull();
    expect(cardOf(juans.recordId)?.lrn).toBe(LRN);
    expect(fixture.idRecords.lrnWrites.map((write) => write.recordId)).toEqual([
      juans.recordId,
      marias.recordId,
    ]);
  });

  it('refuses the number in the spelling it was trimmed to', async () => {
    const juans = await cardOnTheDesk(juan.email);
    const marias = await cardOnTheDesk(maria.email);

    await sendLrn(await adminToken(), juans.recordId, { lrn: LRN });

    // A number pasted out of a spreadsheet arrives padded. The rule trims it before the register is
    // asked, so the padded form is the same digits and meets the same refusal - otherwise two desks
    // could both hold one learner's number by typing it differently.
    const refused = await sendLrn(await adminToken(), marias.recordId, { lrn: `  ${LRN}  ` });

    expect(refused.status).toBe(409);
    expect(cardOf(marias.recordId)?.lrn).toBeNull();
  });

  it('refuses the number when the learner who holds it has already been handed their card', async () => {
    const juans = await cardOnTheDesk(juan.email);
    const marias = await cardOnTheDesk(maria.email);
    const token = await adminToken();

    await sendLrn(token, juans.recordId, { lrn: LRN });
    placeCard(juans.recordId, 'released');

    const refused = await sendLrn(token, marias.recordId, { lrn: LRN });

    // A card out the door is the case this whole column exists for; a number already given away is the
    // least movable number in the register, so no status makes the clash acceptable.
    expect(refused.status).toBe(409);
    expect(cardOf(juans.recordId)).toMatchObject({ cardStatus: 'released', lrn: LRN });
    expect(cardOf(marias.recordId)?.lrn).toBeNull();
  });

  it('lets one learner carry the number on two cards', async () => {
    const first = await cardOnTheDesk(juan.email);
    const token = await adminToken();
    await sendLrn(token, first.recordId, { lrn: LRN });

    // The learner lost the card, so the office cuts a successor and types the same twelve digits onto
    // it. This is the case a column-wide unique rule would refuse: the number is the learner's, and a
    // learner who has had two cards has two cards with one number. `replaced` is what the issuance of
    // a successor sets, and no route in this file reaches it, so the status is supplied by hand.
    placeCard(first.recordId, 'replaced');
    const second = await cardOnTheDesk(juan.email, { verdict: false });

    const keyed = await sendLrn(token, second.recordId, { lrn: LRN });

    expect(keyed.status).toBe(200);
    expect(keyed.body.record).toMatchObject({ id: second.recordId, lrn: LRN });
    expect(cardOf(first.recordId)?.lrn).toBe(LRN);
    expect(cardOf(second.recordId)?.lrn).toBe(LRN);
  });

  it('gives the number back to the register when its card is cleared', async () => {
    const juans = await cardOnTheDesk(juan.email);
    const marias = await cardOnTheDesk(maria.email);
    const token = await adminToken();

    await sendLrn(token, juans.recordId, { lrn: LRN });
    expect((await sendLrn(token, juans.recordId, { lrn: null })).status).toBe(200);

    const keyed = await sendLrn(token, marias.recordId, { lrn: LRN });

    // The question is what the register holds now, not what it ever held: a wrongly keyed number that
    // the office took off a card is free to be keyed onto the right one, and a rule that remembered
    // every value the column has carried would make a correction impossible without a database edit.
    expect(keyed.status).toBe(200);
    expect(cardOf(marias.recordId)?.lrn).toBe(LRN);
  });

  it('asks the register no question when the desk clears its box', async () => {
    const juans = await cardOnTheDesk(juan.email);
    const marias = await cardOnTheDesk(maria.email);
    const token = await adminToken();

    await sendLrn(token, juans.recordId, { lrn: LRN });

    const cleared = await sendLrn(token, marias.recordId, { lrn: null });

    // `null` is the absence of a claim about a person, so it cannot clash with anybody's.
    expect(cleared.status).toBe(200);
    expect(cardOf(marias.recordId)?.lrn).toBeNull();
  });
});

describe('the number travels with the card, not with the machine', () => {
  it('records no number when a print run is logged', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    await sendLrn(token, recordId, { lrn: LRN });

    const printed = await request(app)
      .post(`${API}/id-records/${recordId}/print`)
      .set('Authorization', `Bearer ${token}`)
      .send({ result: 'printed_ok' });

    // The print body says what came out of the machine and nothing else; an `lrn` key beside it would be
    // stripped rather than trusted, which is why the desk sends the number on its own request.
    expect(printed.status).toBe(200);
    expect(printed.body.record.lrn).toBe(LRN);
    expect(cardOf(recordId)).toMatchObject({ cardStatus: 'printed', lrn: LRN });

    const ignored = await request(app)
      .post(`${API}/id-records/${recordId}/ready-for-release`)
      .set('Authorization', `Bearer ${token}`)
      .send({ lrn: '999999999999' });

    expect(ignored.status).toBe(200);
    expect(cardOf(recordId)?.lrn).toBe(LRN);
  });

  it('takes no word about where the card is', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendLrn(await adminToken(), recordId, {
      lrn: LRN,
      status: 'released',
      releasedBy: '22222222-2222-4222-8222-222222222222',
    });

    // Unknown keys are stripped before the write, so a caller cannot move a card through its number -
    // and the one fact it did have the right to send still arrives.
    expect(response.status).toBe(200);
    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect(cardOf(recordId)?.lrn).toBe(LRN);
  });
});

describe('what the number route refuses', () => {
  it.each([
    ['eleven digits', '10794915010'],
    ['thirteen digits', '1079491501061'],
    ['a dash in it', '107-949-150-106'],
    ['a space in it', '1079 4915 0106'],
    ['a letter in it', '10794915010A'],
    ['nothing at all', ''],
    ['only spaces', '    '],
    ['a number that is not a string', 107949150106],
    ['a body that names nothing', undefined],
  ] as const)('refuses %s before the card is written', async (_label, value) => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendLrn(
      await adminToken(),
      recordId,
      value === undefined ? {} : { lrn: value },
    );

    expect(response.status).toBe(422);
    expect(response.body.error.details[0]).toMatchObject({ path: 'lrn' });
    expect(cardOf(recordId)?.lrn).toBeNull();
    expect(fixture.idRecords.lrnWrites).toHaveLength(0);
  });

  it('refuses with the sentence the box shows', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendLrn(await adminToken(), recordId, { lrn: '107-949-150-106' });

    // The desk validates while typing with `LRN_MESSAGE`; the route must refuse the same number with the
    // same words, or a request that arrives from somewhere else teaches the office a rule it has never
    // seen in either place.
    expect(response.status).toBe(422);
    expect(response.body.error.details[0]?.message).toContain(LRN_MESSAGE);
  });

  it('refuses a student and an anonymous caller', async () => {
    const { recordId } = await cardOnTheDesk();

    expect((await sendLrn(await tokenFor(juan.email), recordId, { lrn: LRN })).status).toBe(403);
    expect((await sendLrn('not-a-token', recordId, { lrn: LRN })).status).toBe(401);

    // The refusal is the route's, before the repository was asked: a learner cannot decide what is
    // printed as their own reference number.
    expect(fixture.idRecords.lrnWrites).toHaveLength(0);
    expect(cardOf(recordId)?.lrn).toBeNull();
  });

  it('answers a card that is not in the table with 404', async () => {
    await cardOnTheDesk();

    const response = await sendLrn(await adminToken(), ABSENT_RECORD_ID, { lrn: LRN });

    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('ID record');
    // The write was attempted and found nothing, which is what the fake records and the service maps.
    expect(fixture.idRecords.lrnWrites).toHaveLength(1);
  });

  it('answers a malformed id as a malformed request, not as a missing card', async () => {
    const { recordId } = await cardOnTheDesk();

    const malformed = await sendLrn(await adminToken(), 'not-a-uuid', { lrn: LRN });

    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });
    expect(cardOf(recordId)?.lrn).toBeNull();
  });
});

describe('every surface that shows the card shows its number', () => {
  it('reports it on the queue', async () => {
    const { recordId } = await cardOnTheDesk();
    await sendLrn(await adminToken(), recordId, { lrn: LRN });

    const queue = await request(app)
      .get(`${API}/id-records`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(queue.status).toBe(200);
    expect(queue.body.items[0]?.lrn).toBe(LRN);
  });

  it('reports it to the student whose card it is', async () => {
    const { recordId } = await cardOnTheDesk();
    await sendLrn(await adminToken(), recordId, { lrn: LRN });

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(me.status).toBe(200);
    // The whole point of the column: the virtual ID in the portal can only show the number that was
    // actually printed if the card's own row carries it out to the student's read.
    expect(me.body.idRecords[0]?.lrn).toBe(LRN);
    expect(me.body.liveIdRecord.lrn).toBe(LRN);
  });

  it('shows the blank to the student until the office keys the number', async () => {
    const { recordId } = await cardOnTheDesk();
    placeCard(recordId, 'released');
    const asStudent = async () =>
      request(app)
        .get(`${API}/me`)
        .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    // The reported bug, read from the student's side: a card handed over before the column existed
    // answers with an absence, which the front prints as an empty LRN line rather than as a guess.
    const blank = await asStudent();
    expect(blank.status).toBe(200);
    expect(blank.body.idRecords[0]).toMatchObject({ id: recordId, lrn: null });

    await sendLrn(await adminToken(), recordId, { lrn: LRN });

    const keyed = await asStudent();
    expect(keyed.body.idRecords[0]).toMatchObject({ id: recordId, lrn: LRN });
    expect(keyed.body.liveIdRecord.lrn).toBe(LRN);
  });
});
