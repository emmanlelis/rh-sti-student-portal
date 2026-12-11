import qrcode from 'qrcode-generator';

import { STUDENT_NUMBER_PATTERN } from '@rh-sti/shared';

import { QR_SYMBOL_MM } from './print-layout';

/**
 * The student number turned into a symbol a scanner can read.
 *
 * The number is already printed in text on the front, and the desk searches the roster by it, so the
 * code adds no information - it removes the transcription. Somebody at a gate types `2026-00001` into
 * whatever system checks attendance; a scan replaces the typing, and with it the mistypes that send
 * one student's name up on another's record.
 *
 * **What goes in is exactly what is printed.** No prefix, no school code, no JSON, no URL: the ten
 * characters in the box above the square and nothing else. A gate reader therefore shows an operator
 * the same string the card shows a person, and the school's own lookup needs no rule to strip a
 * wrapper off first. It also means the symbol is a property of the number rather than of this
 * application - if the printing code ever moves, the cards already in wallets still say the same thing.
 *
 * **Nothing is stored.** The symbol is a function of `students.student_number`, which the row already
 * has, so generating it at render costs a millisecond and buys the whole feature with no column, no
 * migration and no API. The alternative - a picture in storage - is a second copy of a value that can
 * then disagree with the first, and a renumbered student would print an old code beside a new number.
 *
 * **Why error level M, at this size.** The symbol's own density is what a camera has to resolve, and
 * the black square is 12 mm (`QR_SYMBOL_MM` - the white panel is 15, less the quiet zone the
 * background forces it to carry), so the arithmetic runs the other way: fewer modules per side is a
 * bigger, more readable code. A student number is 10 bytes, which fits version 1 - 21 modules per
 * side, 0.57 mm each - at level M (14 bytes of capacity) with room to spare. Level H does not: 7
 * bytes, so it pushes the symbol to version 2 and 25 modules, 0.48 mm each, under the half-millimetre
 * a phone camera has needed so far, and buys recovery the card has no use for at the cost of a denser
 * code. M recovers roughly 15 % of a damaged code, which is what a scuffed card in a wallet needs;
 * anything higher is paid for in readability.
 *
 * **The format is checked, not assumed.** A value that is not a student number returns `null` and the
 * face prints its "missing" box instead. The card must never carry a symbol that contradicts the
 * number above it, and a scanner cannot tell a wrong code from a broken one - it just fails, at the
 * gate, in front of a line of students.
 */

/** The recovery level the symbol is built at. See the size arithmetic above. */
export const QR_ERROR_CORRECTION_LEVEL = 'M';

/** One symbol: its side length in modules, and the modules themselves, dark first. */
export type QrMatrix = {
  readonly modules: number;
  readonly rows: readonly (readonly boolean[])[];
};

/**
 * The symbol for one student number, or `null` when the value is not one.
 *
 * The type number is left to the encoder (0) rather than pinned to 1: the roster's format is bounded
 * at 10 characters, so version 1 is what it always picks, and a pinned type would turn a future
 * format change into an exception thrown in the middle of rendering a card.
 */
export function studentNumberMatrix(value: string): QrMatrix | null {
  if (!STUDENT_NUMBER_PATTERN.test(value)) return null;

  const symbol = qrcode(0, QR_ERROR_CORRECTION_LEVEL);
  symbol.addData(value);
  symbol.make();

  const modules = symbol.getModuleCount();
  const rows: boolean[][] = [];
  for (let row = 0; row < modules; row += 1) {
    const line: boolean[] = [];
    for (let column = 0; column < modules; column += 1) line.push(symbol.isDark(row, column));
    rows.push(line);
  }

  return { modules, rows };
}

/**
 * The matrix as one SVG path, in module units.
 *
 * One `<path>` rather than 441 `<rect>`s because the card renders twice per preview and four times
 * per two-sided print, and a printed symbol is a single flat shape anyway. The viewBox stays in
 * modules, so the millimetre size belongs to the element that draws it - the same number the budget
 * is checked against, which is the only reason the code on screen is the code on plastic.
 */
export function qrPathData(matrix: QrMatrix): string {
  const squares: string[] = [];

  matrix.rows.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) squares.push(`M${x} ${y}h1v1h-1z`);
    });
  });

  return squares.join('');
}

/** Millimetres per module at the card's black square - the number a scanner actually resolves. */
export function qrModuleSizeMm(matrix: QrMatrix): number {
  return QR_SYMBOL_MM / matrix.modules;
}
