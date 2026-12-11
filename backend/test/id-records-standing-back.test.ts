import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_OIC_CELL_ROW,
  MAX_OIC_CELLS,
  MAX_SIGNATURE_STROKES,
  MAX_STAMP_ROWS,
  type CardStampRow,
  type OicSignatureCell,
  type PrincipalSignature,
} from '@rh-sti/shared';

import type { StandingCardBack } from '../src/modules/id-records/repository.js';
import {
  API,
  bearerToken,
  makeTestApp,
  people,
  TEST_PASSWORD,
  type TestApp,
} from './support/make-test-app.js';
import { hashPassword } from '../src/modules/auth/password.js';

/**
 * The school's own back of the card: one route pair, one administrator drawing the ink once so that
 * every card after it prints without a signature being collected at the desk.
 *
 * Nothing here needs a card. That is the feature. `id_records.principal_signature` has always read
 * `NULL` as *use the school's standing answer*, and this table is the first thing that answer points
 * at - so the tests are about one row that is not anybody's, and the card-shaped fixtures the suite
 * beside this one builds would only add steps that decide nothing.
 *
 * Four things these tests exist to keep.
 *
 * 1. **A save is a whole state.** All four fields travel in every request and all four are written
 *    every time, so a `null` means *the school has no standing answer for that*, never "leave the
 *    previous one alone". A panel that shows two signatures and a grid cannot end up with this save's
 *    Principal over last term's OIC.
 * 2. **Absence is the normal state.** The table is created empty and nothing seeds it, so the first
 *    read of a fresh install answers with four `null`s - which is the same card the school printed
 *    the day before this existed.
 * 3. **Both hands are quantized.** The two ink documents share one column budget each, and the reason
 *    a card's signature is rounded to four decimals - the column counts bytes - is the same reason
 *    this one is, only louder: this row prints on everything.
 * 4. **The name stays out.** The standing record stores marks, not words. `CARD_BACK.signatory` and
 *    the per-card override own the name, and a test that let a name through here would be the day the
 *    panel grew a field nobody asked for. The one key that is not a mark - `oicCells` - says *where* a
 *    mark goes, which is the office's answer to a layout question, not to a question about anybody.
 *
 * What this suite cannot prove is what the row itself refuses - a second row, a 40 kB ink - which
 * belongs to `card-back-defaults-schema-contract.test.ts` and the integration suite, and one thing it
 * cannot prove at all: that the upsert on `id` merges rather than raising when two offices save at
 * once. The fake has one row because the table has one row, and only PostgreSQL knows what the
 * `ON CONFLICT` does.
 */

const { juan, admin } = people;

const PRINCIPAL_INK: PrincipalSignature = [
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

const OIC_INK: PrincipalSignature = [
  [
    { x: 0.05, y: 0.5 },
    { x: 0.95, y: 0.5 },
  ],
];

const GRID: readonly CardStampRow[] = [
  { schoolYear: '2025-2026', firstInitials: 'RAD', secondInitials: 'JLQ' },
  { schoolYear: '2026-2027', firstInitials: 'RAD', secondInitials: '' },
];

/** Boxes the standing default does *not* pick: the second row, the column furthest from the year. */
const OIC_CELLS: readonly OicSignatureCell[] = [{ row: 1, column: 'secondInitials' }];

const EMPTY_STANDING: StandingCardBack = {
  principalSignature: null,
  oicSignature: null,
  stampRows: null,
  oicCells: null,
};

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

const PATH = `${API}/id-records/back-defaults`;

function sendDefaults(token: string, body: Record<string, unknown>) {
  return request(app).patch(PATH).set('Authorization', `Bearer ${token}`).send(body);
}

function readDefaults(token: string) {
  return request(app).get(PATH).set('Authorization', `Bearer ${token}`);
}

const standing = (): StandingCardBack => fixture.idRecords.standingBackState;

const defaults = (
  principalSignature: unknown,
  oicSignature: unknown,
  stampRows: unknown,
  oicCells: unknown = null,
) => ({ principalSignature, oicSignature, stampRows, oicCells });

/** A stroke of `count` points marching along the bottom of the pad. */
function strokeOf(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    x: Math.min(1, index / count),
    y: 0.5,
  }));
}

describe('the school reads and sets the back every card falls back to', () => {
  it('answers a school that has never signed with four absences', async () => {
    const response = await readDefaults(await adminToken());

    expect(response.status).toBe(200);
    // One object, because one row is being read - and it is not a card, so there is no record beside it.
    expect(Object.keys(response.body)).toEqual(['defaults']);
    expect(response.body.defaults).toEqual(EMPTY_STANDING);
  });

  it('writes all three facts and answers with the row it wrote', async () => {
    const response = await sendDefaults(await adminToken(), defaults(PRINCIPAL_INK, OIC_INK, GRID));

    expect(response.status).toBe(200);
    expect(Object.keys(response.body)).toEqual(['defaults']);
    expect(response.body.defaults).toEqual({
      principalSignature: PRINCIPAL_INK,
      oicSignature: OIC_INK,
      stampRows: GRID,
      oicCells: null,
    });

    expect(standing()).toEqual({
      principalSignature: PRINCIPAL_INK,
      oicSignature: OIC_INK,
      stampRows: GRID,
      oicCells: null,
    });
    expect(fixture.idRecords.standingBackWrites).toHaveLength(1);
  });

  it('reads back the ink it was just given', async () => {
    const token = await adminToken();
    await sendDefaults(token, defaults(PRINCIPAL_INK, OIC_INK, GRID));

    const after = await readDefaults(token);

    // The two surfaces agree, which is the whole point of the feature: the panel a new administrator
    // opens shows the signature the last one drew rather than an empty pad inviting a second hand.
    expect(after.body.defaults).toEqual({
      principalSignature: PRINCIPAL_INK,
      oicSignature: OIC_INK,
      stampRows: GRID,
      oicCells: null,
    });
    expect(fixture.idRecords.standingBackWrites).toHaveLength(1);
  });

  it('puts the Officer in Charge in every box the office named', async () => {
    const token = await adminToken();
    // Two boxes at once, because one is what the office used to be allowed. A list that arrives whole on
    // the way out is the proof that nothing on the way narrowed it back to the mark it started with.
    const bothRows: readonly OicSignatureCell[] = [
      ...OIC_CELLS,
      { row: 1, column: 'firstInitials' },
    ];

    const response = await sendDefaults(token, defaults(PRINCIPAL_INK, OIC_INK, GRID, bothRows));

    // The third of these four that the office answers with its mouse rather than its hand. The ink
    // has no column of its own on `id_records` and neither do the boxes: a card cannot disagree with
    // either, and the positions that would otherwise have to be hard-coded travel in this one row.
    expect(response.status).toBe(200);
    expect(response.body.defaults.oicCells).toEqual(bothRows);
    expect((await readDefaults(token)).body.defaults.oicCells).toEqual(bothRows);
    expect(standing().oicCells).toEqual(bothRows);
  });

  it('answers the same save a second time with the same row', async () => {
    const token = await adminToken();

    const first = await sendDefaults(token, defaults(PRINCIPAL_INK, OIC_INK, GRID));
    const again = await sendDefaults(token, defaults(PRINCIPAL_INK, OIC_INK, GRID));

    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    // One row, twice replaced by the same four values - not a ledger, and not a second signature.
    expect(standing()).toEqual(first.body.defaults);
    expect(fixture.idRecords.standingBackWrites).toHaveLength(2);
  });

  it('replaces the standing record whole rather than merging into it', async () => {
    const token = await adminToken();
    await sendDefaults(token, defaults(PRINCIPAL_INK, OIC_INK, GRID, OIC_CELLS));

    const response = await sendDefaults(
      token,
      defaults(null, OIC_INK, [
        { schoolYear: '2027-2028', firstInitials: 'JLQ', secondInitials: '' },
      ]),
    );

    expect(response.status).toBe(200);
    // The desk previews ink and grid together, so a save that showed no Principal must not leave one
    // behind: four hundred cards would print a hand that the office just looked at and cleared.
    expect(response.body.defaults).toEqual({
      principalSignature: null,
      oicSignature: OIC_INK,
      stampRows: [{ schoolYear: '2027-2028', firstInitials: 'JLQ', secondInitials: '' }],
      oicCells: null,
    });
    expect(standing().principalSignature).toBeNull();
    // And the box travels with the rest of the panel. A choice left out of the second save would
    // otherwise keep the Officer's ink in the lower right of a grid that no longer has a lower row.
    expect(standing().oicCells).toBeNull();
  });

  it('rounds both hands to the precision the two columns are priced at', async () => {
    const precise = [
      [
        { x: 0.12345678, y: 0.98765432 },
        { x: 0.5, y: 0.5 },
      ],
    ];

    const response = await sendDefaults(await adminToken(), defaults(precise, precise, null));

    expect(response.status).toBe(200);
    // Neither signature reaches the row at full double precision, and the arithmetic is the card's:
    // 1,200 points at ~26 bytes each is 32,462 of a 32,768 ceiling, where the same ink unrounded is a
    // constraint violation on the one document every card prints.
    for (const key of ['principalSignature', 'oicSignature'] as const) {
      expect(response.body.defaults[key]).toEqual([
        [
          { x: 0.1235, y: 0.9877 },
          { x: 0.5, y: 0.5 },
        ],
      ]);
      expect(fixture.idRecords.standingBackWrites[0]![key]).toEqual(response.body.defaults[key]);
    }
  });

  it('carries no signatory name, because the standing record stores marks', async () => {
    const response = await sendDefaults(await adminToken(), {
      principalName: 'Someone Else',
      ...defaults(PRINCIPAL_INK, OIC_INK, GRID),
    });

    expect(response.status).toBe(200);
    // `CARD_BACK.signatory` and the per-card override own the word above the rule. The fourth key this
    // body does carry is `oicCells`, and it names a rectangle rather than a person: which box the
    // Officer's ink lands in is the office's layout answer, while who signs is the print layout's.
    expect(Object.keys(response.body.defaults)).toEqual([
      'principalSignature',
      'oicSignature',
      'stampRows',
      'oicCells',
    ]);
    expect(Object.keys(fixture.idRecords.standingBackWrites[0]!)).toEqual([
      'principalSignature',
      'oicSignature',
      'stampRows',
      'oicCells',
    ]);
  });

  it('writes no card while writing the school', async () => {
    await sendDefaults(await adminToken(), defaults(PRINCIPAL_INK, OIC_INK, GRID));

    // The inheritance is resolved where the card is drawn, so a standing save is not a bulk edit and
    // cannot be mistaken for one: no row of `id_records` was touched, locked or created.
    expect(fixture.idRecords.cards).toHaveLength(0);
    expect(fixture.idRecords.backWrites).toHaveLength(0);
    expect(fixture.idRecords.framingWrites).toHaveLength(0);
    expect(fixture.idRecords.printEvents).toHaveLength(0);
  });
});

describe('the standing back belongs to the office', () => {
  it('refuses a student and an anonymous caller on both verbs', async () => {
    const student = await tokenFor(juan.email);
    const body = defaults(PRINCIPAL_INK, OIC_INK, GRID);

    expect((await readDefaults(student)).status).toBe(403);
    expect((await sendDefaults(student, body)).status).toBe(403);
    expect((await readDefaults('not-a-token')).status).toBe(401);
    expect((await sendDefaults('not-a-token', body)).status).toBe(401);

    // Refused before the repository was asked, and the school is left exactly as it was.
    expect(fixture.idRecords.standingBackWrites).toHaveLength(0);
    expect(standing()).toEqual(EMPTY_STANDING);
  });
});

describe('the standing record is bounded before it is stored', () => {
  it.each([
    ['no principal signature key at all', defaults(undefined, OIC_INK, GRID), 'principalSignature'],
    ['no OIC signature key at all', defaults(PRINCIPAL_INK, undefined, GRID), 'oicSignature'],
    ['no school years at all', defaults(PRINCIPAL_INK, OIC_INK, undefined), 'stampRows'],
    ['a signature with no strokes', defaults([], OIC_INK, GRID), 'principalSignature'],
    ['an OIC signature that is an object', defaults(PRINCIPAL_INK, { x: 1 }, GRID), 'oicSignature'],
    [
      'a stroke that drew nothing',
      defaults([[{ x: 0.4, y: 0.4 }]], OIC_INK, GRID),
      'principalSignature.0',
    ],
    [
      'a point off the pad',
      defaults(
        [
          [
            { x: 1.2, y: 0.5 },
            { x: 0, y: 0 },
          ],
        ],
        OIC_INK,
        GRID,
      ),
      'principalSignature.0.0.x',
    ],
    [
      'more strokes than a signature holds',
      defaults(
        Array.from({ length: MAX_SIGNATURE_STROKES + 1 }, () => strokeOf(2)),
        OIC_INK,
        GRID,
      ),
      'principalSignature',
    ],
    [
      'more school years than the grid has rows',
      defaults(
        PRINCIPAL_INK,
        OIC_INK,
        Array.from({ length: MAX_STAMP_ROWS + 1 }, () => GRID[0]),
      ),
      'stampRows',
    ],
    [
      'no answer about the boxes at all',
      { principalSignature: PRINCIPAL_INK, oicSignature: OIC_INK, stampRows: GRID },
      'oicCells',
    ],
    [
      'a single box where the office sends a list',
      defaults(PRINCIPAL_INK, OIC_INK, GRID, { row: 0, column: 'firstInitials' }),
      'oicCells',
    ],
    [
      'a box with no row',
      defaults(PRINCIPAL_INK, OIC_INK, GRID, [{ column: 'firstInitials' }]),
      'oicCells.0.row',
    ],
    [
      'a box half-way down a row',
      defaults(PRINCIPAL_INK, OIC_INK, GRID, [{ row: 0.5, column: 'firstInitials' }]),
      'oicCells.0.row',
    ],
    [
      'a box below the last row of the grid',
      defaults(PRINCIPAL_INK, OIC_INK, GRID, [
        { row: MAX_OIC_CELL_ROW + 1, column: 'firstInitials' },
      ]),
      'oicCells.0.row',
    ],
    [
      'a box in the School Year column',
      defaults(PRINCIPAL_INK, OIC_INK, GRID, [{ row: 0, column: 'schoolYear' }]),
      'oicCells.0.column',
    ],
    [
      'a box named as a string',
      defaults(PRINCIPAL_INK, OIC_INK, GRID, ['secondInitials']),
      'oicCells.0',
    ],
    [
      'the same box checked twice',
      defaults(PRINCIPAL_INK, OIC_INK, GRID, [OIC_CELLS[0], OIC_CELLS[0]]),
      'oicCells',
    ],
    [
      // Eight is every box the grid has, so a ninth cannot be written without repeating one: both
      // sentences point at `oicCells`, and which one the office hears first is not the contract.
      'more boxes than the grid has',
      defaults(
        PRINCIPAL_INK,
        OIC_INK,
        GRID,
        Array.from({ length: MAX_OIC_CELLS + 1 }, (_, at) => ({
          row: Math.floor(at / 2) % (MAX_OIC_CELL_ROW + 1),
          column: at % 2 === 0 ? 'firstInitials' : 'secondInitials',
        })),
      ),
      'oicCells',
    ],
  ])('refuses %s as a field error', async (_label, body, path) => {
    const response = await sendDefaults(await adminToken(), body as Record<string, unknown>);

    expect(response.status).toBe(422);
    expect(response.body.error.details[0]).toMatchObject({ path });
    expect(fixture.idRecords.standingBackWrites).toHaveLength(0);
    expect(standing()).toEqual(EMPTY_STANDING);
  });

  it('accepts a grid row whose initials are blank', async () => {
    const response = await sendDefaults(await adminToken(), {
      principalSignature: null,
      oicSignature: null,
      oicCells: null,
      stampRows: [{ schoolYear: '2027-2028', firstInitials: '', secondInitials: '' }],
    });

    // The same licence the per-card grid has: the year begins for the whole school, and the initials
    // belong to the term the card is paid in, which is a row nobody has signed yet.
    expect(response.status).toBe(200);
    expect(response.body.defaults.stampRows).toEqual([
      { schoolYear: '2027-2028', firstInitials: '', secondInitials: '' },
    ]);
  });
});
