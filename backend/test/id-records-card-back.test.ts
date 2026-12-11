import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_PRINCIPAL_NAME_CHARACTERS,
  MAX_SIGNATURE_POINTS_PER_STROKE,
  MAX_SIGNATURE_STROKES,
  MAX_STAMP_ROWS,
  type CardStampRow,
  type IdRecordStatus,
  type PrincipalSignature,
} from '@rh-sti/shared';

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
 * The back of the card: one route, one administrator naming a Principal, drawing their signature and
 * typing the stamp grid onto a card that has not been printed yet.
 *
 * The card every test starts from is earned the way the framing suite earns it - draft, two real
 * uploads, a real verification, a real submit, a real approval, a real `POST /id-records` - so the
 * request under test is asked about a card the desk actually has. What no route reaches is supplied by
 * hand and named where it happens: a card the office closed, a card that is not in the table at all.
 *
 * Four things are what most of these tests exist to keep.
 *
 * 1. **A save is a whole state.** All three fields travel in every request and all three are written
 *    every time, so a `null` means *back to the school's standing card*, never "leave that one alone".
 *    A desk that previews name, ink and grid together cannot end up with the ink from this save and the
 *    grid from a save three minutes ago.
 * 2. **The ink is the school's Principal's, on this card only.** Nothing here is copied from the
 *    student's uploaded signature, and nothing here travels to another student's card - a second card
 *    on the same desk stays as blank as the day it was cut.
 * 3. **The points are quantized, not refused.** Four decimals is a hundredth of a millimetre printed,
 *    and the ceiling the column measures in bytes is reachable only at that precision, so the service
 *    rounds and reports what it stored rather than handing the office a constraint violation.
 * 4. **Nothing else moves.** The status, the application, the print log and the history are untouched,
 *    and the same call twice leaves one fact rather than two.
 *
 * What this suite cannot prove is what the columns themselves refuse: an out-of-range coordinate
 * reaching the row, a 41-character name, a fifth grid row. Those belong to
 * `card-back-schema-contract.test.ts` and to the integration suite.
 */

const { juan, maria, admin } = people;

/** A card that exists and belongs to nobody's workflow but this suite's. */
const ABSENT_RECORD_ID = '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b';

const PRINCIPAL = 'Dr. Reynaldo A. Dela Cruz';

const INK: PrincipalSignature = [
  [
    { x: 0.1, y: 0.82 },
    { x: 0.34, y: 0.21 },
    { x: 0.61, y: 0.74 },
    { x: 0.88, y: 0.3 },
  ],
  [
    { x: 0.18, y: 0.91 },
    { x: 0.79, y: 0.87 },
  ],
];

const GRID: readonly CardStampRow[] = [
  { schoolYear: '2025-2026', firstInitials: 'RAD', secondInitials: 'JLQ' },
  { schoolYear: '2026-2027', firstInitials: 'RAD', secondInitials: '' },
];

const BLANK_BACK = { principalName: null, principalSignature: null, stampRows: null };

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

function sendBack(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/id-records/${recordId}/back`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

const historyOf = (applicationId: string) =>
  fixture.applications.history.forApplication(applicationId);

const cardOf = (recordId: string): FakeIdRecord | undefined =>
  fixture.idRecords.cards.find((card) => card.idRecordId === recordId);

const back = (principalName: unknown, principalSignature: unknown, stampRows: unknown) => ({
  principalName,
  principalSignature,
  stampRows,
});

/** A stroke of `count` points marching along the bottom of the pad. */
function strokeOf(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    x: Math.min(1, index / count),
    y: 0.5,
  }));
}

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
  // A card nobody has signed is the school's standing card, which the columns hold as three absences
  // rather than as a name typed the same way the standing one reads.
  expect(created.body.record.cardBack).toEqual(BLANK_BACK);

  return { recordId: created.body.record.id as string, applicationId: draft.id };
}

/**
 * Give a card a status the back route only refuses.
 *
 * `released` is reachable through the routes above it, but reaching it would put a hand-over, a
 * readiness and two print calls into every test about which statuses take an ink - and `replaced` and
 * `deactivated` have no route in this file that reaches them at all.
 */
function placeCard(recordId: string, cardStatus: IdRecordStatus): void {
  fixture.idRecords.editCard(recordId, { cardStatus });
}

describe('the office signs and stamps the back of a card', () => {
  it('writes all three facts onto the card and answers with the card', async () => {
    const { recordId, applicationId } = await cardOnTheDesk();
    const history = historyOf(applicationId);

    const response = await sendBack(await adminToken(), recordId, back(PRINCIPAL, INK, GRID));

    expect(response.status).toBe(200);
    // One object, because one row moved: no application beside it, no event under it.
    expect(Object.keys(response.body)).toEqual(['record']);
    expect(response.body.record).toMatchObject({
      id: recordId,
      status: 'pending_print',
      cardBack: { principalName: PRINCIPAL, principalSignature: INK, stampRows: GRID },
    });

    expect(cardOf(recordId)).toMatchObject({
      principalName: PRINCIPAL,
      principalSignature: INK,
      stampRows: GRID,
    });

    // The four things a back write on this surface must never do.
    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('for_printing');
    expect(historyOf(applicationId)).toHaveLength(history.length);
    expect(fixture.idRecords.printEvents).toHaveLength(0);
  });

  it('answers the same save a second time with the same card', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    const first = await sendBack(token, recordId, back(PRINCIPAL, INK, GRID));
    const stamped = cardOf(recordId);

    const second = await sendBack(token, recordId, back(PRINCIPAL, INK, GRID));

    // A restatement, not a second fact: no timestamp to double and no attempt to renumber.
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(cardOf(recordId)).toEqual(stamped);
  });

  it('prints the school’s standing back when all three fields come back null', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    await sendBack(token, recordId, back(PRINCIPAL, INK, GRID));
    const cleared = await sendBack(token, recordId, back(null, null, null));

    expect(cleared.status).toBe(200);
    expect(cleared.body.record.cardBack).toEqual(BLANK_BACK);
    expect(cardOf(recordId)).toMatchObject(BLANK_BACK);
  });

  it('erases the ink the desk wiped, and keeps the name it did not touch', async () => {
    const { recordId } = await cardOnTheDesk();
    const token = await adminToken();

    await sendBack(token, recordId, back(PRINCIPAL, INK, GRID));
    await sendBack(token, recordId, back(PRINCIPAL, null, GRID));

    // The sharpest reading of `null` this route has: the signature is not "unchanged", it is gone, and
    // the card that comes out of the machine has the Principal's name over an empty rule.
    expect(cardOf(recordId)).toMatchObject({
      principalName: PRINCIPAL,
      principalSignature: null,
      stampRows: GRID,
    });
  });

  it('takes no word about where the card is', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendBack(await adminToken(), recordId, {
      ...back(PRINCIPAL, INK, GRID),
      status: 'released',
      releasedBy: '22222222-2222-4222-8222-222222222222',
    });

    // Unknown keys are stripped before the transaction, so a caller cannot write a status through a
    // back request - and the three facts it did have the right to send still arrive.
    expect(response.status).toBe(200);
    expect(cardOf(recordId)?.cardStatus).toBe('pending_print');
    expect(cardOf(recordId)?.releasedBy).toBeNull();
    expect(cardOf(recordId)?.principalName).toBe(PRINCIPAL);
  });

  it('keeps one card’s ink on that card', async () => {
    const juans = await cardOnTheDesk(juan.email);
    const marias = await cardOnTheDesk(maria.email);

    await sendBack(await adminToken(), juans.recordId, back(PRINCIPAL, INK, GRID));

    // The school's instruction is that a card must not inherit another card's Principal, and the shape
    // that guarantees it is that these columns sit on `id_records`, not on `students` or on a setting
    // row. Maria's card was cut after the ink was written and carries none of it.
    expect(cardOf(juans.recordId)?.principalSignature).toEqual(INK);
    expect(cardOf(marias.recordId)).toMatchObject(BLANK_BACK);

    const queue = await request(app)
      .get(`${API}/id-records`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(queue.status).toBe(200);
    const byId = new Map(
      (queue.body.items as { id: string; cardBack: unknown }[]).map((item) => [item.id, item]),
    );
    expect(byId.get(juans.recordId)?.cardBack).toEqual({
      principalName: PRINCIPAL,
      principalSignature: INK,
      stampRows: GRID,
    });
    expect(byId.get(marias.recordId)?.cardBack).toEqual(BLANK_BACK);
  });
});

describe('the ink is stored at the precision the card prints at', () => {
  it('rounds a point to four decimals and reports what it stored', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendBack(
      await adminToken(),
      recordId,
      back(
        null,
        [
          [
            { x: 0.123456789, y: 0.987654321 },
            { x: 0.5, y: 0.5 },
          ],
        ],
        null,
      ),
    );

    // Quantized rather than refused, and rather than stored whole: the bytes a signature costs are the
    // digits it carries, and the ceiling the column measures in bytes is only reachable at this
    // precision. A drag on a 600-pixel pad cannot produce a sixth decimal that means anything.
    expect(response.status).toBe(200);
    expect(response.body.record.cardBack.principalSignature).toEqual([
      [
        { x: 0.1235, y: 0.9877 },
        { x: 0.5, y: 0.5 },
      ],
    ]);
    expect(cardOf(recordId)?.principalSignature).toEqual([
      [
        { x: 0.1235, y: 0.9877 },
        { x: 0.5, y: 0.5 },
      ],
    ]);
  });

  it('leaves a point the desk already quantized exactly as it was sent', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendBack(await adminToken(), recordId, back(null, INK, null));

    // The rounding is a guard, not a resample: what the preview drew is what the card replays, which is
    // the only way the signature on the screen can be the signature under the name.
    expect(response.status).toBe(200);
    expect(response.body.record.cardBack.principalSignature).toEqual(INK);
  });

  it('rounds every point of every stroke, not just the first', async () => {
    const { recordId } = await cardOnTheDesk();
    const messy = [
      strokeOf(3).map((point, index) => ({ x: point.x + 0.00004 * (index + 1), y: 0.5 })),
      [
        { x: 0.99999, y: 0.00001 },
        { x: 0.00004, y: 0.99996 },
      ],
    ];

    const response = await sendBack(await adminToken(), recordId, back(null, messy, null));

    const stored = response.body.record.cardBack.principalSignature as {
      x: number;
      y: number;
    }[][];
    for (const stroke of stored) {
      for (const point of stroke) {
        expect(point.x).toBeCloseTo(Math.round(point.x * 10_000) / 10_000, 10);
        expect(point.y).toBeCloseTo(Math.round(point.y * 10_000) / 10_000, 10);
      }
    }
    expect(stored[1]?.[0]).toEqual({ x: 1, y: 0 });
  });
});

describe('what the back route refuses', () => {
  it.each(['released', 'replaced', 'deactivated'] as const)(
    'refuses a card that is "%s", and writes nothing on it',
    async (status) => {
      const { recordId } = await cardOnTheDesk();
      placeCard(recordId, status);
      const stamped = cardOf(recordId);

      const response = await sendBack(await adminToken(), recordId, back(PRINCIPAL, INK, GRID));

      expect(response.status).toBe(409);
      // The framing's code, with its own sentence: the office's next move is on the card's lifecycle
      // either way, whether it was the picture's position or the Principal's ink that would not fit.
      expect(response.body.error.code).toBe('ID_RECORD_NOT_FRAMEABLE');
      expect(response.body.error.message).toContain(status);

      expect(cardOf(recordId)).toEqual(stamped);
      expect(fixture.idRecords.backWrites).toHaveLength(1);
    },
  );

  it('refuses a student and an anonymous caller', async () => {
    const { recordId } = await cardOnTheDesk();

    expect(
      (await sendBack(await tokenFor(juan.email), recordId, back(PRINCIPAL, INK, GRID))).status,
    ).toBe(403);
    expect((await sendBack('not-a-token', recordId, back(PRINCIPAL, INK, GRID))).status).toBe(401);

    // The refusal is the route's, before the repository was asked - and the student signs their own
    // application, never the school's side of the card.
    expect(fixture.idRecords.backWrites).toHaveLength(0);
    expect(cardOf(recordId)).toMatchObject(BLANK_BACK);
  });

  it('answers a card that is not in the table with 404', async () => {
    await cardOnTheDesk();

    const response = await sendBack(
      await adminToken(),
      ABSENT_RECORD_ID,
      back(PRINCIPAL, null, null),
    );

    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('ID record');
    expect(fixture.idRecords.backWrites).toHaveLength(1);
  });

  it('answers a malformed id as a malformed request, not as a missing card', async () => {
    const { recordId } = await cardOnTheDesk();

    const malformed = await sendBack(await adminToken(), 'not-a-uuid', back(PRINCIPAL, null, null));

    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'recordId' });
    expect(cardOf(recordId)?.principalName).toBeNull();
  });

  it('refuses a blank name rather than storing an empty one', async () => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendBack(await adminToken(), recordId, back('   ', INK, GRID));

    // The desk's own Clear button sends `null`, which means the school's standing name. An empty string
    // is a name that prints as a gap over the rule, so it is refused with the field path that tells the
    // form where to put the message.
    expect(response.status).toBe(422);
    expect(response.body.error.details[0]).toMatchObject({ path: 'principalName' });
    expect(cardOf(recordId)?.principalName).toBeNull();
    expect(fixture.idRecords.backWrites).toHaveLength(0);
  });

  it.each([
    ['no name at all', back(undefined, INK, GRID)],
    ['a signature with no strokes', back(PRINCIPAL, [], GRID)],
    ['a stroke that drew nothing', back(PRINCIPAL, [[{ x: 0.4, y: 0.4 }]], GRID)],
    [
      'a point off the pad',
      back(
        PRINCIPAL,
        [
          [
            { x: 1.2, y: 0.5 },
            { x: 0, y: 0 },
          ],
        ],
        GRID,
      ),
    ],
    [
      'more strokes than a signature',
      back(
        PRINCIPAL,
        Array.from({ length: MAX_SIGNATURE_STROKES + 1 }, () => strokeOf(2)),
        GRID,
      ),
    ],
    [
      'more ink than a card can carry',
      back(
        PRINCIPAL,
        Array.from({ length: 5 }, () => strokeOf(MAX_SIGNATURE_POINTS_PER_STROKE)),
        GRID,
      ),
    ],
    ['a name longer than a card', back('R'.repeat(MAX_PRINCIPAL_NAME_CHARACTERS + 1), INK, GRID)],
    ['a signature that is not ink', back(PRINCIPAL, 'a photograph of one', GRID)],
    ['no grid rows', back(PRINCIPAL, INK, [])],
    [
      'more grid rows than the table has',
      back(
        PRINCIPAL,
        INK,
        Array.from({ length: MAX_STAMP_ROWS + 1 }, () => GRID[0]),
      ),
    ],
    [
      'a school year too long for its cell',
      back(PRINCIPAL, INK, [
        { schoolYear: 'A'.repeat(25), firstInitials: 'RAD', secondInitials: '' },
      ]),
    ],
    [
      'initials too long for their cell',
      back(PRINCIPAL, INK, [
        { schoolYear: '2026-2027', firstInitials: 'ABCDEFGHII', secondInitials: '' },
      ]),
    ],
    [
      'a grid row missing a cell',
      back(PRINCIPAL, INK, [{ schoolYear: '2026-2027', firstInitials: 'RAD' }]),
    ],
    ['a grid that is not a grid', back(PRINCIPAL, INK, '2026-2027')],
    ['a body that names nothing', {}],
  ] as const)('refuses %s before the card is locked', async (_label, body) => {
    const { recordId } = await cardOnTheDesk();

    const response = await sendBack(await adminToken(), recordId, body as Record<string, unknown>);

    expect(response.status).toBe(422);
    expect(fixture.idRecords.backWrites).toHaveLength(0);
    expect(cardOf(recordId)).toMatchObject(BLANK_BACK);
  });
});

describe('every surface that shows the card shows its back', () => {
  it('reports it on the queue', async () => {
    const { recordId } = await cardOnTheDesk();
    await sendBack(await adminToken(), recordId, back(PRINCIPAL, INK, GRID));

    const queue = await request(app)
      .get(`${API}/id-records`)
      .set('Authorization', `Bearer ${await adminToken()}`);

    expect(queue.status).toBe(200);
    expect(queue.body.items[0]?.cardBack).toEqual({
      principalName: PRINCIPAL,
      principalSignature: INK,
      stampRows: GRID,
    });
  });

  it('reports it to the student whose card it is', async () => {
    const { recordId } = await cardOnTheDesk();
    await sendBack(await adminToken(), recordId, back(PRINCIPAL, INK, GRID));

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(me.status).toBe(200);
    // The student cannot sign the school's side of their own card, and they see it all the same: it is
    // the only way their screen can show the back that will actually be printed, including on a reprint
    // a week later.
    expect(me.body.idRecords[0]?.cardBack).toEqual({
      principalName: PRINCIPAL,
      principalSignature: INK,
      stampRows: GRID,
    });
    expect(me.body.liveIdRecord.cardBack).toEqual({
      principalName: PRINCIPAL,
      principalSignature: INK,
      stampRows: GRID,
    });
  });
});
