import { describe, expect, it } from 'vitest';

import {
  DEFAULT_OIC_SIGNATURE_CELL,
  DEFAULT_OIC_SIGNATURE_CELLS,
  isCardStampRow,
  isCardStampRows,
  isOicSignatureCell,
  isOicSignatureCells,
  isPrincipalSignature,
  MAX_OIC_CELLS,
  MAX_OIC_CELL_ROW,
  MAX_PRINCIPAL_NAME_CHARACTERS,
  MAX_SIGNATURE_POINTS_PER_STROKE,
  MAX_SIGNATURE_POINTS_TOTAL,
  MAX_SIGNATURE_STROKES,
  MAX_STAMP_INITIALS_CHARACTERS,
  MAX_STAMP_ROWS,
  MAX_STAMP_YEAR_CHARACTERS,
  OIC_SIGNABLE_COLUMNS,
  quantizeUnit,
  sameOicCell,
  SIGNATURE_COORDINATE_PRECISION,
  type OicSignatureCell,
  type PrincipalSignature,
} from '../src/card-back.js';

/**
 * The three things the office puts on the back of a card that no student's record carries.
 *
 * A wrong name prints on plastic; so does a signature whose stroke arrived half-formed. These are
 * the shapes the `id_records` columns hold and the request body the print desk sends, and the same
 * numbers the migration's CHECKs restate - so the guards are tested against the boundary, on both
 * sides of it, rather than against a convenient example.
 */

/** A stroke of `count` points running along the middle of the pad. */
function stroke(count: number): { x: number; y: number }[] {
  return Array.from({ length: count }, (_, index) => ({
    x: quantizeUnit(index / 400),
    y: 0.5,
  }));
}

describe('a signature the card can draw', () => {
  it('accepts two strokes of ordinary ink', () => {
    const signature: PrincipalSignature = [stroke(30), stroke(12)];
    expect(isPrincipalSignature(signature)).toBe(true);
  });

  it('accepts a point at each corner of the pad, because the bounds are inclusive', () => {
    const corners = [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ];
    expect(isPrincipalSignature([corners])).toBe(true);
  });

  it('refuses nothing at all: an empty signature is a card nobody signed, stored as NULL', () => {
    expect(isPrincipalSignature([])).toBe(false);
  });

  it('refuses a stroke that never moved, which would draw a line of nothing', () => {
    expect(isPrincipalSignature([[{ x: 0.4, y: 0.4 }]])).toBe(false);
  });

  it('refuses a coordinate outside the pad, or one that is not a number', () => {
    for (const bad of [-0.0001, 1.0001, Number.NaN, Number.POSITIVE_INFINITY, '0.5', undefined]) {
      expect(
        isPrincipalSignature([
          [
            { x: 0.1, y: 0.2 },
            { x: 0.2, y: bad },
          ],
        ]),
        String(bad),
      ).toBe(false);
    }
  });

  it('refuses a stroke that is not a list of points', () => {
    expect(isPrincipalSignature([[0, 1]])).toBe(false);
    expect(isPrincipalSignature([null])).toBe(false);
    expect(isPrincipalSignature('not a signature')).toBe(false);
  });

  it('stops at the ceiling on strokes, and accepts the ceiling', () => {
    const one = stroke(2);
    expect(isPrincipalSignature(Array.from({ length: MAX_SIGNATURE_STROKES }, () => one))).toBe(
      true,
    );
    expect(isPrincipalSignature(Array.from({ length: MAX_SIGNATURE_STROKES + 1 }, () => one))).toBe(
      false,
    );
  });

  it('stops at the ceiling on one stroke, and on the whole signature', () => {
    expect(isPrincipalSignature([stroke(MAX_SIGNATURE_POINTS_PER_STROKE)])).toBe(true);
    expect(isPrincipalSignature([stroke(MAX_SIGNATURE_POINTS_PER_STROKE + 1)])).toBe(false);

    // Sixty strokes of thirty points each is inside both of the rules above and outside this one -
    // which is the point of counting them across the signature rather than per stroke alone.
    const many = Array.from({ length: 60 }, () => stroke(30));
    expect(isPrincipalSignature(many)).toBe(false);
    expect(MAX_SIGNATURE_STROKES * MAX_SIGNATURE_POINTS_PER_STROKE).toBeGreaterThan(
      MAX_SIGNATURE_POINTS_TOTAL,
    );
  });
});

describe('the precision a signature is kept to', () => {
  it('rounds to four decimals, which is a hundredth of a millimetre on the card', () => {
    expect(quantizeUnit(1 / 3)).toBeCloseTo(0.3333, 10);
    expect(quantizeUnit(0.99999)).toBe(1);
    expect(quantizeUnit(0)).toBe(0);
    expect(SIGNATURE_COORDINATE_PRECISION).toBe(10_000);
  });

  it('is fine enough that a rounded stroke still round-trips through the guard', () => {
    const signature = [stroke(20)];
    expect(isPrincipalSignature(signature)).toBe(true);
    expect(JSON.parse(JSON.stringify(signature))).toEqual(signature);
  });
});

describe('the school-year grid', () => {
  const row = { schoolYear: 'Grade 11 - 2026-2027', firstInitials: 'ADV', secondInitials: 'JPM' };

  it('accepts the shape the card prints', () => {
    expect(isCardStampRow(row)).toBe(true);
    expect(isCardStampRows([row, { ...row, schoolYear: 'Grade 12 - 2027-2028' }])).toBe(true);
  });

  it('holds the school year the reference card actually writes', () => {
    expect('Grade 11 - 2026-2027'.length).toBeLessThanOrEqual(MAX_STAMP_YEAR_CHARACTERS);
    expect('Grade 12 - 2027-2028'.length).toBeLessThanOrEqual(MAX_STAMP_YEAR_CHARACTERS);
  });

  it('refuses a cell wider than the cell that prints it', () => {
    expect(isCardStampRow({ ...row, schoolYear: 'x'.repeat(MAX_STAMP_YEAR_CHARACTERS + 1) })).toBe(
      false,
    );
    expect(
      isCardStampRow({ ...row, firstInitials: 'x'.repeat(MAX_STAMP_INITIALS_CHARACTERS + 1) }),
    ).toBe(false);
    expect(
      isCardStampRow({ ...row, secondInitials: 'x'.repeat(MAX_STAMP_INITIALS_CHARACTERS + 1) }),
    ).toBe(false);
  });

  it('refuses a cell that is not text, including a missing one', () => {
    expect(isCardStampRow({ ...row, firstInitials: null })).toBe(false);
    expect(isCardStampRow({ ...row, schoolYear: 2027 })).toBe(false);
    expect(isCardStampRow(null)).toBe(false);
  });

  it('wants at least one row and no more than the grid has room for', () => {
    expect(isCardStampRows([])).toBe(false);
    expect(isCardStampRows(Array.from({ length: MAX_STAMP_ROWS }, () => row))).toBe(true);
    expect(isCardStampRows(Array.from({ length: MAX_STAMP_ROWS + 1 }, () => row))).toBe(false);
  });
});

describe('the box the Officer in Charge signs in', () => {
  it('offers the two Initials columns of each row, and no other box', () => {
    expect(OIC_SIGNABLE_COLUMNS).toEqual(['firstInitials', 'secondInitials']);
    expect(isOicSignatureCell({ row: 0, column: 'firstInitials' })).toBe(true);
    expect(isOicSignatureCell({ row: 1, column: 'secondInitials' })).toBe(true);
    // The year column prints a year. A signature across it is a card nobody can read, and the desk
    // that offered it would be offering a mistake.
    expect(isOicSignatureCell({ row: 0, column: 'schoolYear' })).toBe(false);
  });

  it('stops at the row the grid stops at', () => {
    expect(MAX_OIC_CELL_ROW).toBe(MAX_STAMP_ROWS - 1);
    expect(isOicSignatureCell({ row: MAX_OIC_CELL_ROW, column: 'firstInitials' })).toBe(true);
    expect(isOicSignatureCell({ row: MAX_STAMP_ROWS, column: 'firstInitials' })).toBe(false);
  });

  it('refuses a row that is not a box, rather than clamping it into one', () => {
    // `row: 7` is not a request for the last box; it is a desk and a school that disagree about the
    // grid, and the honest answer is the route's sentence.
    expect(isOicSignatureCell({ row: -1, column: 'firstInitials' })).toBe(false);
    expect(isOicSignatureCell({ row: 0.5, column: 'firstInitials' })).toBe(false);
    expect(isOicSignatureCell({ row: '0', column: 'firstInitials' })).toBe(false);
    expect(isOicSignatureCell({ row: 0 })).toBe(false);
    expect(isOicSignatureCell(null)).toBe(false);
    expect(isOicSignatureCell('firstInitials')).toBe(false);
  });

  it('names the first Initials box of the first row as the answer nobody chose', () => {
    // Every database that stored a signature before this field existed reads as this cell, so adding
    // the option moves no card until somebody picks a different box.
    expect(DEFAULT_OIC_SIGNATURE_CELL).toEqual({ row: 0, column: 'firstInitials' });
    expect(isOicSignatureCell(DEFAULT_OIC_SIGNATURE_CELL)).toBe(true);
  });
});

describe('the boxes the Officer in Charge signs in', () => {
  const first: OicSignatureCell = { row: 0, column: 'firstInitials' };
  const second: OicSignatureCell = { row: 0, column: 'secondInitials' };

  /** Every box the grid has, row by row and left column first. */
  const everyCell: OicSignatureCell[] = Array.from({ length: MAX_OIC_CELLS }, (_, at) => ({
    row: Math.floor(at / OIC_SIGNABLE_COLUMNS.length),
    column: OIC_SIGNABLE_COLUMNS[at % OIC_SIGNABLE_COLUMNS.length]!,
  }));

  it('is the grid counted out, and no number somebody liked', () => {
    // The ceiling is not a request limit: eight is what the office can check, so a list longer than
    // this repeats a box rather than naming a ninth one.
    expect(MAX_OIC_CELLS).toBe(MAX_STAMP_ROWS * OIC_SIGNABLE_COLUMNS.length);
    expect(everyCell[MAX_OIC_CELLS - 1]).toEqual({
      row: MAX_OIC_CELL_ROW,
      column: 'secondInitials',
    });
    expect(isOicSignatureCells(everyCell)).toBe(true);
  });

  it('takes as many boxes as the office checks', () => {
    expect(isOicSignatureCells([first])).toBe(true);
    expect(isOicSignatureCells([first, second])).toBe(true);
    expect(isOicSignatureCells([second, everyCell[6]!])).toBe(true);
  });

  it('takes none of them, which is not the same as never having been asked', () => {
    // `[]` is the office unchecking every box: the mark stays on file and prints nowhere. `null` is
    // nobody having chosen, which prints it in the first box. The two absences are two cards.
    expect(isOicSignatureCells([])).toBe(true);
    expect(isOicSignatureCells(null)).toBe(false);
    expect(isOicSignatureCells(first)).toBe(false);
  });

  it('refuses the same box twice, in the list or past the end of it', () => {
    expect(isOicSignatureCells([first, first])).toBe(false);
    expect(isOicSignatureCells([...everyCell, first])).toBe(false);
  });

  it('refuses a list over a box that is not a box', () => {
    expect(isOicSignatureCells([first, { row: MAX_STAMP_ROWS, column: 'firstInitials' }])).toBe(
      false,
    );
    expect(isOicSignatureCells([first, { row: 0, column: 'schoolYear' }])).toBe(false);
    expect(isOicSignatureCells(['firstInitials'])).toBe(false);
  });

  it('answers the absence of a choice with the box every card already printed in', () => {
    // A list of one, and the one the renderer fell back to before this column existed - so a school
    // that never opened the panel reads the same paper after the migration that converts the box.
    expect(DEFAULT_OIC_SIGNATURE_CELLS).toEqual([DEFAULT_OIC_SIGNATURE_CELL]);
    expect(isOicSignatureCells(DEFAULT_OIC_SIGNATURE_CELLS)).toBe(true);
  });

  it('calls two boxes the same when they name the same place on the paper', () => {
    // The desk compares boxes by position rather than by identity: the panel rebuilds the list on
    // every click, and an object that is a fresh copy of the same box is the same box.
    expect(sameOicCell(first, { row: 0, column: 'firstInitials' })).toBe(true);
    expect(sameOicCell(first, second)).toBe(false);
    expect(sameOicCell(first, { row: 1, column: 'firstInitials' })).toBe(false);
  });
});

describe('the name under the rule', () => {
  it('holds a long principal name with room to spare', () => {
    expect('Angelita D. Villasanta'.length).toBeLessThan(MAX_PRINCIPAL_NAME_CHARACTERS);
    expect('Hon. Maria Clara Santos-de los Reyes III'.length).toBeLessThanOrEqual(
      MAX_PRINCIPAL_NAME_CHARACTERS,
    );
  });
});
