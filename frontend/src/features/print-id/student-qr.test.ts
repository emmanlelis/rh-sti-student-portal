import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';

import { QR_BOX_MM, QR_QUIET_ZONE_MM, QR_SYMBOL_MM } from './print-layout';
import { qrModuleSizeMm, qrPathData, studentNumberMatrix, type QrMatrix } from './student-qr';

/**
 * Proof that the square on the card is a code a stranger's scanner can read.
 *
 * The encoder is a library and the renderer is ours, so the failure this file is written against is
 * the one nobody sees until a student is standing at a gate: a symbol that looks exactly right and
 * decodes to nothing, or to the wrong number. Asserting the matrix against a snapshot would not
 * catch that - a snapshot of a broken symbol is a stable broken symbol. So every encoding test here
 * goes through jsQR, a decoder written by people who had nothing to do with this encoder, and asks it
 * what the picture actually says.
 *
 * One more seam is covered as well: the card prints a `<path>`, not the matrix, so the path is read
 * back into a grid. Decoding that grid turned out not to be enough - a symbol mirrored across its own
 * diagonal still came back with the right number from this decoder - so the comparison is module for
 * module against the encoder's matrix. That assertion is what stands between a renderer bug and a
 * card that scans for the wrong student.
 */

/** Pixels per module in the test's bitmap - enough for the locator to find three finder patterns. */
const PIXELS_PER_MODULE = 4;

/** The spec's quiet zone, in modules. The card gets this from its own white ground. */
const QUIET_ZONE_MODULES = 4;

type Grid = QrMatrix;

/**
 * The symbol for a number the roster would accept.
 *
 * The `null` this function refuses to hand back is the subject of its own test below; everywhere else
 * in this file a missing symbol is a broken fixture, and saying so here keeps a `?? []` from turning a
 * fixture mistake into a decode that passes for the wrong reason.
 */
function encode(value: string): Grid {
  const matrix = studentNumberMatrix(value);
  if (matrix === null) throw new Error(`The card would not encode ${value}.`);
  return matrix;
}

/**
 * A grid as an RGBA bitmap, dark modules painted black on white.
 *
 * jsQR takes the red channel of every pixel, so the other three are padding for its signature rather
 * than information - but the stride has to be exact or the decoder reads a skewed symbol and reports
 * nothing, which would look like an encoder bug from the outside.
 */
function paint(grid: Grid): { readonly data: Uint8ClampedArray; readonly size: number } {
  const side = (grid.modules + QUIET_ZONE_MODULES * 2) * PIXELS_PER_MODULE;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);

  grid.rows.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (!dark) return;
      for (let dy = 0; dy < PIXELS_PER_MODULE; dy += 1) {
        for (let dx = 0; dx < PIXELS_PER_MODULE; dx += 1) {
          const pixelX = (x + QUIET_ZONE_MODULES) * PIXELS_PER_MODULE + dx;
          const pixelY = (y + QUIET_ZONE_MODULES) * PIXELS_PER_MODULE + dy;
          const at = (pixelY * side + pixelX) * 4;
          data[at] = 0;
          data[at + 1] = 0;
          data[at + 2] = 0;
        }
      }
    });
  });

  return { data, size: side };
}

function readBack(grid: Grid): string | null {
  const { data, size } = paint(grid);
  return jsQR(data, size, size)?.data ?? null;
}

/** The dark squares a path draws, as a grid again. */
function parse(grid: Grid, path: string): Grid {
  const rows: boolean[][] = Array.from({ length: grid.modules }, () =>
    Array.from({ length: grid.modules }, () => false),
  );

  for (const square of path.matchAll(/M(\d+) (\d+)h1v1h-1z/gu)) {
    const x = Number(square[1]);
    const y = Number(square[2]);
    const row = rows[y];
    if (row) row[x] = true;
  }

  return { modules: grid.modules, rows };
}

describe('a student number encoded for the card', () => {
  it('says the number the card prints, to a decoder that has never seen this encoder', () => {
    // The whole feature rests on this one line: scan the square, get the student number back.
    expect(readBack(encode('2026-00001'))).toBe('2026-00001');
  });

  it('carries every number the roster format allows, not just the example', () => {
    // The format is `\d{4}-\d{5}`, so 10^9 numbers are possible and each has to survive. Three from
    // the corners of that space, each decoded on its own, is the honest share of that claim a unit
    // test can make: the earliest year, the latest, and one that is neither.
    const numbers = ['1999-00000', '2026-00001', '2099-99999'];

    for (const value of numbers) {
      expect(readBack(encode(value))).toBe(value);
    }
  });

  it('draws a different symbol for a different student', () => {
    // A library call that ignored its input would still produce a beautiful, decodable, identical
    // square for every card - and every scan at the gate would return whoever printed first.
    const first = encode('2026-00001');
    const second = encode('2026-00002');
    expect(qrPathData(first)).not.toBe(qrPathData(second));
  });

  it('is a version-1 symbol, which is what keeps the modules printable after the frame', () => {
    // The panel is 15 mm and the white margin 1.5 mm on each side, so what the camera resolves is 12 mm
    // of code: 21 modules across it is 0.571 mm each. The floor a phone camera will accept sits nearer
    // 0.33, and the half-millimetre is the line this card agreed never to cross - the frame is paid for
    // out of the black square, so a test that measured the square against the panel would sign a
    // cheque the code cannot cash.
    const matrix = encode('2026-00001');
    expect(matrix.modules).toBe(21);
    expect(QR_BOX_MM - QR_QUIET_ZONE_MM * 2).toBe(QR_SYMBOL_MM);
    expect(qrModuleSizeMm(matrix)).toBeCloseTo(QR_SYMBOL_MM / 21, 10);
    expect(qrModuleSizeMm(matrix)).toBeGreaterThanOrEqual(0.5);
  });

  it('refuses a value that is not a student number', () => {
    // No symbol rather than a wrong one: the number is printed in text directly above the square, so a
    // code that disagrees with the number over it is a card the school cannot trust at all - and a
    // scanner gives no signal that anything is wrong. The hyphen-less and padded forms are the two
    // shapes a hand-typed or migrated value actually arrives in.
    for (const value of ['', ' ', '202600001', '2026-000001', ' 2026-00001 ', 'abcd-00001']) {
      expect(studentNumberMatrix(value)).toBeNull();
    }
  });
});

describe('the path the card prints', () => {
  it('draws, from its squares alone, the same number the encoder was given', () => {
    // The face renders this string inside an <svg>, so nothing else stands between the library's
    // matrix and the plastic. Reading the squares back is what proves the path carries the payload at
    // all; which square carries which module is the next test's job, because a mirrored symbol was
    // measured to decode happily.
    const matrix = encode('2026-00001');
    expect(readBack(parse(matrix, qrPathData(matrix)))).toBe('2026-00001');
  });

  it('names one square per dark module and no square for a light one', () => {
    // The position guard, and the only thing that catches a renderer which swaps the two coordinates:
    // the count alone would still match, and the decode above still returns the right number.
    const matrix = encode('2026-00001');
    const dark = matrix.rows.flat().filter(Boolean).length;
    const squares = [...qrPathData(matrix).matchAll(/M/gu)];
    const drawn = parse(matrix, qrPathData(matrix));

    expect(squares).toHaveLength(dark);
    expect(drawn.rows).toStrictEqual(matrix.rows);
  });

  it('keeps every square inside the module grid it is drawn on', () => {
    // A path with a coordinate outside the viewBox is a symbol with a piece bitten off, and the bite
    // lands on whichever edge - which is exactly the kind of fault that decodes on one card and not
    // the next.
    const matrix = encode('2026-00001');
    const edges = [...qrPathData(matrix).matchAll(/M(\d+) (\d+)/gu)].map((square) => [
      Number(square[1]),
      Number(square[2]),
    ]);

    for (const [x, y] of edges) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(matrix.modules);
      expect(y).toBeLessThan(matrix.modules);
    }
  });
});
