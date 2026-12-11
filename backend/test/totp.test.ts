import { describe, expect, it } from 'vitest';

import {
  TOTP_DIGITS,
  TOTP_PERIOD_SECONDS,
  decodeBase32,
  encodeBase32,
  generateTotpSecret,
  hotp,
  isCanonicalTotpSecret,
  normalizeTotpSecret,
  otpauthUri,
  totpCodeAt,
  totpStepAt,
  verifyTotpCode,
} from '../src/modules/auth/totp.js';

/**
 * The arithmetic every admin sign-in will rest on.
 *
 * The claim worth proving is not "this function returns six characters" - it is that this function
 * returns the same six characters a phone's authenticator does, because a primitive that disagrees with
 * the industry produces a screen that shows a QR code and a login that never opens. That is why the first
 * group below is the published vector table from RFC 6238 Appendix B rather than expected values computed
 * from this implementation: an implementation can be wrong and self-consistent, and cannot be wrong and
 * match the RFC.
 *
 * The rest of the file is the shape of the input. Everything on this path arrives from a human - a
 * pasted key at enrollment, six digits typed under time pressure at sign-in - so the refusals matter as
 * much as the matches: a secret with one stray character must fail loudly at enrollment rather than
 * quietly at every login afterwards.
 */

/** RFC 6238's own test key: the ASCII string "12345678901234567890", as base32. */
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const RFC_SECRET_BYTES = Buffer.from('12345678901234567890', 'ascii');

describe('the TOTP the apps on the office phones actually compute', () => {
  it('reproduces the RFC 6238 Appendix B vectors for SHA-1, read at each listed instant', () => {
    const key = decodeBase32(RFC_SECRET);
    expect(key).not.toBeNull();
    expect(key!.equals(RFC_SECRET_BYTES)).toBe(true);

    // The RFC tabulates eight digits; this system uses six, which is the same value taken modulo 10^6.
    for (const [seconds, eightDigit] of [
      [59, '94287082'],
      [1_111_111_109, '07081804'],
      [1_111_111_111, '14050471'],
      [1_234_567_890, '89005924'],
      [2_000_000_000, '69279037'],
      [20_000_000_000, '65353130'],
    ] as const) {
      const step = totpStepAt(seconds * 1000);
      expect(hotp(key!, step), `T at ${seconds}s`).toBe(eightDigit.slice(-TOTP_DIGITS));
      expect(
        verifyTotpCode(RFC_SECRET, eightDigit.slice(-TOTP_DIGITS), { atMs: seconds * 1000 }),
      ).toEqual({ ok: true, step });
    }
  });

  it('walks the step with the clock, and holds one code for a whole window', () => {
    // Anchored on a step boundary rather than on a round number of seconds, because 1_700_000_000
    // lands two-thirds through a window - which is exactly the case a ±1 step tolerance exists for.
    const anchor = totpStepAt(1_700_000_000_000) * TOTP_PERIOD_SECONDS * 1000;

    expect(totpStepAt(anchor)).toBe(totpStepAt(anchor + TOTP_PERIOD_SECONDS * 1000 - 1));
    expect(totpStepAt(anchor + TOTP_PERIOD_SECONDS * 1000)).toBe(totpStepAt(anchor) + 1);
  });

  it('floors a time before the epoch downwards instead of truncating toward zero', () => {
    // A device whose clock is a minute fast is verified at a step in the past; both halves of that
    // sentence have to be arithmetic the same function produces, not two branches.
    expect(totpStepAt(-1000)).toBe(-1);
    expect(totpStepAt(-(TOTP_PERIOD_SECONDS * 1000) - 1)).toBe(-2);
  });
});

describe('a code the office types', () => {
  const now = 1_700_000_000_000;
  const current = totpCodeAt(RFC_SECRET, now)!;

  it('accepts the step before and the step after, because a phone clock is never exactly the server clock', () => {
    expect(
      verifyTotpCode(RFC_SECRET, totpCodeAt(RFC_SECRET, now - TOTP_PERIOD_SECONDS * 1000)!, {
        atMs: now,
      }),
    ).toEqual({
      ok: true,
      step: totpStepAt(now) - 1,
    });
    expect(
      verifyTotpCode(RFC_SECRET, totpCodeAt(RFC_SECRET, now + TOTP_PERIOD_SECONDS * 1000)!, {
        atMs: now,
      }),
    ).toEqual({
      ok: true,
      step: totpStepAt(now) + 1,
    });
    expect(current).toHaveLength(TOTP_DIGITS);
  });

  it('refuses a code from outside the window', () => {
    for (const offset of [-2, 2, 20]) {
      const stale = totpCodeAt(RFC_SECRET, now + offset * TOTP_PERIOD_SECONDS * 1000)!;
      expect(verifyTotpCode(RFC_SECRET, stale, { atMs: now }), `step ${offset}`).toEqual({
        ok: false,
      });
    }
  });

  it('reports which step matched, so the caller can refuse the same code twice', () => {
    expect(verifyTotpCode(RFC_SECRET, current, { atMs: now })).toEqual({
      ok: true,
      step: totpStepAt(now),
    });
  });

  it('refuses every shape that is not six digits, before running a single HMAC', () => {
    for (const wrong of [
      '',
      '     ',
      '12345',
      '1234567',
      'abcdef',
      '12 34 56',
      '12345a',
      current + '0',
    ]) {
      expect(verifyTotpCode(RFC_SECRET, wrong, { atMs: now }), JSON.stringify(wrong)).toEqual({
        ok: false,
      });
    }
  });

  it('treats a secret that will not decode as no answer at all, not as a crash', () => {
    // The login path must not be able to distinguish a corrupt row from a mistyped code, and a throw
    // on this line would be a 500 that says exactly that.
    expect(verifyTotpCode('NOT-BASE32!!!', current, { atMs: now })).toEqual({ ok: false });
    expect(verifyTotpCode('', current, { atMs: now })).toEqual({ ok: false });
  });
});

describe('base32, the form the apps speak', () => {
  it('round-trips a key of every length an operator might paste', () => {
    for (const length of [10, 16, 20, 24, 32]) {
      const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 37) % 256));
      const encoded = encodeBase32(bytes);
      expect(decodeBase32(encoded)?.equals(bytes), `${length} bytes`).toBe(true);
    }
  });

  it('forgives the grouping a human copies and nothing else', () => {
    expect(normalizeTotpSecret(RFC_SECRET.toLowerCase())).toBe(RFC_SECRET);
    expect(normalizeTotpSecret('GEZD GNBV-GY3T/QOJQ\nGEZDGNBVGY3TQOJQ')).toBe(RFC_SECRET);
    // `1` is not in the base32 alphabet at all - it is what a hand reads as an `I` - so it is refused
    // rather than folded. `O` and `I` on their own are legitimate characters, and guessing that a
    // reader meant something else is how one ends up with a key that is quietly not the one on the phone.
    expect(normalizeTotpSecret('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQO1I')).toBeNull();
  });

  it('refuses a key that cannot decode whole, and a key too short to be a key', () => {
    // Eight characters is five bytes, so a length that is not a multiple of eight is a key with bits
    // somebody lost on the way into the box. Sixteen characters is 10 bytes - under that is a keyspace
    // worth refusing even when the shape is perfect, and this system generates 32.
    expect(normalizeTotpSecret('GEZDGNBV')).toBeNull();
    expect(normalizeTotpSecret('GEZDGNBVGY3TQOJQGEZD')).toBeNull();
    expect(normalizeTotpSecret('GEZDGNBVGY3TQOJQ')).toBe('GEZDGNBVGY3TQOJQ');
    expect(isCanonicalTotpSecret('GEZDGNBVGY3TQOJQGEZD')).toBe(false);
    expect(isCanonicalTotpSecret('GEZDGNBVGY3TQOJQ')).toBe(true);
  });

  it('accepts only what the database CHECK accepts, and only what the CHECK is written to accept', () => {
    // Two directions, because the migration and this file enforce the same rule from opposite ends: a
    // value that passes here and fails there is a binding written and then refused at the next read.
    const pattern = /^[A-Z2-7]+$/;
    for (const candidate of [generateTotpSecret(), RFC_SECRET, 'GEZDGNBVGY3TQOJQ']) {
      expect(pattern.test(candidate), candidate).toBe(true);
      expect(candidate.length % 8, candidate).toBe(0);
    }
    for (const rejected of [
      'GEZDGNBVGY3TQOJQ1',
      'gezdgnbvgy3tqojq',
      'GEZDGNBVGY3TQOJQ=',
      'GEZDGNBVGY3TQO',
      'GEZDGNBVGY3TQOJQGEZD',
    ]) {
      expect(pattern.test(rejected) && rejected.length % 8 === 0, rejected).toBe(false);
    }
  });
});

describe('a key this system generates', () => {
  it('is 160 bits of fresh entropy in 32 base32 characters, twice over different', () => {
    const first = generateTotpSecret();
    const second = generateTotpSecret();

    expect(first).toHaveLength(32);
    expect(first).not.toBe(second);
    expect(decodeBase32(first)).toHaveLength(20);
    expect(isCanonicalTotpSecret(first)).toBe(true);
  });
});

describe('the URI the QR code carries', () => {
  it('names the issuer twice, and states every parameter an app refuses to assume', () => {
    const uri = otpauthUri({
      secret: RFC_SECRET,
      accountName: 'office@rh-sti.edu.ph',
      issuer: 'RH-STI ID Office',
    });

    expect(uri.startsWith('otpauth://totp/')).toBe(true);
    expect(decodeURIComponent(uri.slice('otpauth://totp/'.length).split('?')[0]!)).toBe(
      'RH-STI ID Office:office@rh-sti.edu.ph',
    );

    const query = new URL(uri.replace('otpauth://', 'https://example.test/'));
    expect(Object.fromEntries(query.searchParams)).toEqual({
      secret: RFC_SECRET,
      issuer: 'RH-STI ID Office',
      algorithm: 'SHA1',
      digits: '6',
      period: '30',
    });
  });
});
