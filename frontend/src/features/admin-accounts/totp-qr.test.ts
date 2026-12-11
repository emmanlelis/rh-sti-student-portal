import jsQR from 'jsqr';
import qrcode from 'qrcode-generator';
import { describe, expect, it } from 'vitest';

import { TOTP_QR_ERROR_CORRECTION_LEVEL, otpauthMatrix } from './totp-qr';
import { qrPathData } from '../print-id/student-qr';

/**
 * Proof that the enrollment square holds the key the panel prints beside it.
 *
 * The card's QR gets a ten-character number; this one gets a whole `otpauth://` URI, and the failure
 * mode is worse than a bad scan. A symbol that decodes to a truncated URI, or to one whose `secret`
 * parameter lost a character, is stored by the authenticator app as a perfectly-formed entry that
 * produces codes the server will never accept - and the only person who notices is an administrator
 * standing outside the office with a locked account and no way to tell that the picture, not the phone,
 * was wrong. So the encoding tests here go through jsQR, a decoder with no relationship to this
 * encoder, and ask it what the picture actually says.
 *
 * The card suite (`print-id/student-qr.test.ts`) already pins the path renderer against a mirrored
 * grid, and this file reuses that renderer rather than re-testing it; what is new here is a payload
 * eleven times longer, which pushes the symbol into a denser version and makes the on-screen box a
 * limit rather than a style choice. That arithmetic lives with the panel it constrains
 * (`pages/admin/admin-totp-wiring.test.ts`), because it needs the size the picture is drawn at.
 *
 * One blind spot is inherited rather than hidden: transposing the matrix inside the encoder cannot be
 * caught here, because a symbol mirrored across its own diagonal still decodes to the same string - the
 * finder patterns move to each other's corners, and every grid comparison in this file is against a
 * matrix produced by the code under test. What is pinned is that the picture drawn is the picture
 * encoded, which is the half a renderer can get wrong.
 */

/** Pixels per module in the test's bitmap - enough for the locator to find three finder patterns. */
const PIXELS_PER_MODULE = 4;

/** The spec's quiet zone, in modules. The panel gets this from its own white background. */
const QUIET_ZONE_MODULES = 4;

/** A 160-bit key as the server hands it out: 32 unpadded base32 characters. */
const KEY = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

/**
 * The URI the enrollment endpoint answers with.
 *
 * Built the way `backend/src/modules/auth/totp.ts` builds it rather than pasted, because the point of
 * these tests is what a phone sees when it reads the picture - and a hand-written string that drifts
 * from the real format would prove the renderer faithful to a payload nobody sends.
 */
function enrollmentUri(input: { issuer: string; account: string; secret?: string }): string {
  const label = encodeURIComponent(`${input.issuer}:${input.account}`);
  const query = new URLSearchParams({
    secret: input.secret ?? KEY,
    issuer: input.issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });

  return `otpauth://totp/${label}?${query.toString()}`;
}

const OFFICE_URI = enrollmentUri({
  issuer: 'RH-STI Registrar',
  account: 'registrar.office@rh-sti.edu.ph',
});

/** A lit screen, painted from the matrix: dark modules black on white. */
function paint(matrix: ReturnType<typeof otpauthMatrix>): {
  readonly data: Uint8ClampedArray;
  readonly size: number;
} {
  const side = (matrix.modules + QUIET_ZONE_MODULES * 2) * PIXELS_PER_MODULE;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);

  matrix.rows.forEach((row, y) => {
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

/** What a scanner reads off the picture this function produces. */
function scan(uri: string): string | null {
  const { data, size } = paint(otpauthMatrix(uri));
  return jsQR(data, size, size)?.data ?? null;
}

/** The modules a rendered `<path>` draws, as a matrix again. */
function pathToMatrix(uri: string): ReturnType<typeof otpauthMatrix> {
  const matrix = otpauthMatrix(uri);
  const rows: boolean[][] = Array.from({ length: matrix.modules }, () =>
    Array.from({ length: matrix.modules }, () => false),
  );

  for (const square of qrPathData(matrix).matchAll(/M(\d+) (\d+)h1v1h-1z/gu)) {
    const x = Number(square[1]);
    const y = Number(square[2]);
    const row = rows[y];
    if (row) row[x] = true;
  }

  return { modules: matrix.modules, rows };
}

function darkCount(matrix: ReturnType<typeof otpauthMatrix>): number {
  return matrix.rows.reduce((total, row) => total + row.filter(Boolean).length, 0);
}

describe('the enrollment picture', () => {
  it('says the whole otpauth URI to a decoder that has never seen this encoder', () => {
    expect(scan(OFFICE_URI)).toBe(OFFICE_URI);
  });

  it('carries the key the panel prints beside it', () => {
    const decoded = scan(OFFICE_URI);
    if (decoded === null) throw new Error('The picture decoded to nothing.');

    // The app stores what it reads, so these are the fields the administrator's entry is made of. A
    // silently dropped character here is an entry that looks right and produces wrong codes forever.
    const params = new URL(decoded.replace(/^otpauth:/u, 'https:')).searchParams;
    expect(params.get('secret')).toBe(KEY);
    expect(params.get('digits')).toBe('6');
    expect(params.get('period')).toBe('30');
    expect(params.get('issuer')).toBe('RH-STI Registrar');
  });

  it('survives the longest address the office could be given', () => {
    // Encoded twice over: the label percent-escapes `@`, and the issuer escapes its spaces. Nothing in
    // the renderer assumes a length, so a long address has to decode intact rather than overflow.
    const long = enrollmentUri({
      issuer: 'RH-STI Senior High School - Registrar Office',
      account: 'registrar.office.front.desk.secondary@rh-sti.edu.ph',
    });

    expect(scan(long)).toBe(long);
  });

  it('draws the path the panel renders as the same matrix it was given', () => {
    // The card suite pins this renderer against a symbol mirrored across its own diagonal, which a
    // decoder can miss; comparing module for module is the same check on the denser payload here.
    const matrix = otpauthMatrix(OFFICE_URI);
    const drawn = pathToMatrix(OFFICE_URI);

    expect(drawn.modules).toBe(matrix.modules);
    expect(drawn.rows).toEqual(matrix.rows);
  });
});

describe('the level and version the picture is built at', () => {
  it('is built at the recovery level the module documents', () => {
    expect(TOTP_QR_ERROR_CORRECTION_LEVEL).toBe('M');
  });

  it('agrees with that level and not with a denser one', () => {
    // The helper hard-codes 'M' rather than reading the constant, so this fails if the function and the
    // documented level drift apart in either direction. Level H is the density the module argues
    // against: recovery the office has no use for, paid for in pixels per module on a lit screen.
    const matrix = otpauthMatrix(OFFICE_URI);
    const at = (level: 'L' | 'M' | 'Q' | 'H'): number => {
      const symbol = qrcode(0, level);
      symbol.addData(OFFICE_URI);
      symbol.make();
      return symbol.getModuleCount();
    };

    expect(matrix.modules).toBe(at('M'));
    expect(at('M')).toBeLessThan(at('H'));
  });
});

describe('the shape of the matrix', () => {
  it('is a square with one value per module', () => {
    const matrix = otpauthMatrix(OFFICE_URI);

    expect(matrix.rows).toHaveLength(matrix.modules);
    matrix.rows.forEach((row) => expect(row).toHaveLength(matrix.modules));
  });

  it('is a symbol big enough to carry the URI, not a degenerate grid', () => {
    // 21 modules is version 1, which a URI this long cannot fit, so a count at or under it would mean
    // the encoder was handed an empty or truncated string and quietly drew a code for nothing.
    const matrix = otpauthMatrix(OFFICE_URI);

    expect(matrix.modules).toBeGreaterThan(21);
    expect(darkCount(matrix)).toBeGreaterThan(0);
    expect(darkCount(matrix)).toBeLessThan(matrix.modules * matrix.modules);
  });

  it('grows denser rather than throwing when the URI grows', () => {
    // The card pins its type number; this deliberately does not, which is why a longer email address
    // has to buy a denser code instead of an exception in the middle of a panel rendering.
    const short = otpauthMatrix(enrollmentUri({ issuer: 'RH', account: 'a@b.co' }));
    const long = otpauthMatrix(
      enrollmentUri({
        issuer: 'RH-STI Senior High School - Registrar Office',
        account: 'registrar.office.front.desk.secondary@rh-sti.edu.ph',
      }),
    );

    expect(long.modules).toBeGreaterThan(short.modules);
    expect(scan(enrollmentUri({ issuer: 'RH', account: 'a@b.co' }))).not.toBeNull();
  });
});
