import qrcode from 'qrcode-generator';

import type { QrMatrix } from '../print-id/student-qr';

/**
 * The enrollment picture: an `otpauth://` URI as a matrix of modules.
 *
 * The card's QR (`print-id/student-qr`) is deliberately not reused for the encoding step: that function
 * refuses anything that is not a student number, which is the guard that keeps a printed symbol from
 * contradicting the number above it. An enrollment code carries the opposite risk - it must contain the
 * key, the issuer and the account, or the app stores an entry nobody can identify - so it needs its own
 * input rule and shares only the part that has no opinion about content.
 *
 * Recovery level M again, but for a different reason than the card: this symbol is read off a lit screen
 * by a camera that is not held perfectly still, and the string it carries is roughly eleven times longer
 * than a student number, so any extra density is paid for in module size at the same on-screen box. The
 * type number is left to the encoder for the same reason the card leaves it: a longer email address
 * should produce a denser code, not an exception while a panel is rendering.
 */
export const TOTP_QR_ERROR_CORRECTION_LEVEL = 'M';

export function otpauthMatrix(uri: string): QrMatrix {
  const symbol = qrcode(0, TOTP_QR_ERROR_CORRECTION_LEVEL);
  symbol.addData(uri);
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
