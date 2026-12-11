import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * RFC 6238 (TOTP) over RFC 4226 (HOTP), on `node:crypto`.
 *
 * Written by hand rather than installed for three reasons: the system already ships a QR encoder and a
 * JWT verifier, so a one-function HMAC is the whole of what a dependency would buy; the parameters the
 * office's authenticator apps will actually use are four constants, and a library that quietly defaults
 * to SHA-256 or eight digits would produce codes that never match the ones the phone shows; and the
 * primitive has to be testable against the vectors in RFC 6238 Appendix B, which is only worth doing to
 * something this small.
 *
 * The numbers are the industry defaults and are what Google Authenticator, Microsoft Authenticator,
 * Authy and FreeOTP all accept without configuration: SHA-1, 6 digits, a 30-second step, and a ±1 step
 * tolerance on verification so a phone whose clock is half a minute off - or a code typed as the window
 * turns - still opens. SHA-1 is the right hash here, not a legacy one: TOTP uses it as a truncated
 * keyed MAC, which has no known practical attack at this construction, and the interoperability cost of
 * anything else is that nobody's app would produce the code.
 *
 * Nothing in this file touches the database, HTTP or a user. It answers "does this code match this
 * secret at this instant", and the auth service is the only caller that decides what that means.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** The RFC 4226 recommendation, and what `generateTotpSecret` produces: 32 unpadded base32 characters. */
export const TOTP_SECRET_BYTES = 20;
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;

/** Steps accepted either side of the present one, so a skewed clock is not a locked-out office. */
export const TOTP_WINDOW_STEPS = 1;

/**
 * Characters that mean nothing inside a secret a human handled.
 *
 * An operator copying a key off a screen pastes it with the grouping the app displayed - spaces,
 * hyphens, sometimes an `otpauth://` fragment prefix - and every one of those is a login that fails with
 * a message nobody can act on. Case is folded too, because base32 apps differ on which they print. What
 * is *not* forgiven is a character outside the alphabet: a `1` typed for an `I` is a different key, and
 * guessing about a key is how a binding ends up half-usable.
 */
const BASE32_NOISE = /[\s\-/]/gu;

/** A secret in the shape this module and `users_totp_secret_base32` both insist on. */
export function isCanonicalTotpSecret(value: string): boolean {
  return /^[A-Z2-7]+$/.test(value) && value.length >= 16 && value.length % 8 === 0;
}

/**
 * Upper-case, unpadded, unsegmented base32, or null.
 *
 * The length test is not decoration: an octet encodes as exactly eight characters, so a multiple of
 * eight with a remainder is a key whose trailing bits are somebody's typo. The decode below would happily
 * produce a shorter buffer and every code from it would be wrong forever.
 */
export function normalizeTotpSecret(raw: string): string | null {
  const candidate = raw.replace(BASE32_NOISE, '').toUpperCase();
  return isCanonicalTotpSecret(candidate) ? candidate : null;
}

export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

/** The key bytes, or null for anything outside the alphabet - never a silently truncated key. */
export function decodeBase32(secret: string): Buffer | null {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const character of secret) {
    const index = BASE32_ALPHABET.indexOf(character);
    if (index === -1) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/** A fresh key for a device the office is about to bind. */
export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(TOTP_SECRET_BYTES));
}

/** RFC 4226 §5.3: the 4-byte dynamic truncation, reduced to `digits` decimal places. */
export function hotp(key: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));

  const digest = createHmac('sha1', key).update(buffer).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const truncated =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    (((digest[offset + 1] ?? 0) & 0xff) << 16) |
    (((digest[offset + 2] ?? 0) & 0xff) << 8) |
    ((digest[offset + 3] ?? 0) & 0xff);

  return String(truncated % 10 ** digits).padStart(digits, '0');
}

/** The step index a moment falls in. Negative times floor downwards, which is what the RFC's T means. */
export function totpStepAt(epochMs: number, periodSeconds = TOTP_PERIOD_SECONDS): number {
  return Math.floor(epochMs / 1000 / periodSeconds);
}

/** The code a correctly-set device shows at this instant. Only used by the enrollment confirmation. */
export function totpCodeAt(secret: string, epochMs = Date.now()): string | null {
  const key = decodeBase32(secret);
  if (!key) return null;
  return hotp(key, totpStepAt(epochMs));
}

export type TotpVerification =
  { readonly ok: true; readonly step: number } | { readonly ok: false };

/**
 * Does `code` open `secret` right now?
 *
 * Three things this has to get wrong to be a vulnerability, and so does every step through them:
 *
 * - A code with anything but `TOTP_DIGITS` digits is refused before any HMAC runs. An authenticator's
 *   output is a fixed-width string, and a caller that sends "1" or a 12-digit concatenation is probing
 *   the comparison rather than typing a code.
 * - Every candidate is compared, never short-circuited on the first unequal byte. `timingSafeEqual`
 *   does the per-step comparison; the loop runs its full window whether or not step -1 matched, so the
 *   time the request takes says nothing about which step was closest.
 * - The step returned is the *matched* one, so the caller can refuse to accept the same step twice.
 *   Without that, an observer of one login could replay its code for the rest of the window.
 *
 * A secret that will not decode answers `ok: false` rather than throwing: the login path must not be
 * able to tell a corrupt row from a wrong code, and both mean "this does not open anything".
 */
export function verifyTotpCode(
  secret: string,
  code: string,
  options: { readonly atMs?: number; readonly windowSteps?: number; readonly digits?: number } = {},
): TotpVerification {
  const digits = options.digits ?? TOTP_DIGITS;
  const windowSteps = options.windowSteps ?? TOTP_WINDOW_STEPS;
  const step = totpStepAt(options.atMs ?? Date.now());

  const candidate = code.trim();
  if (!new RegExp(`^[0-9]{${digits}}$`).test(candidate)) return { ok: false };

  const key = decodeBase32(secret);
  if (!key) return { ok: false };

  let matched: number | null = null;

  for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
    const expected = Buffer.from(hotp(key, step + offset, digits), 'utf8');
    if (matchesWithoutLeakingPosition(expected, candidate, digits)) matched = step + offset;
  }

  return matched === null ? { ok: false } : { ok: true, step: matched };
}

/**
 * Constant-time per comparison, and total over the window.
 *
 * `timingSafeEqual` throws on a length mismatch rather than leaking it, so the length is checked
 * against the fixed width first - a code of any other shape never reaches a comparison at all.
 */
function matchesWithoutLeakingPosition(
  expected: Buffer,
  candidate: string,
  digits: number,
): boolean {
  if (candidate.length !== digits) return false;
  return timingSafeEqual(expected, Buffer.from(candidate, 'utf8'));
}

/**
 * The provisioning URI an authenticator app reads out of a QR code.
 *
 * `secret` and `algorithm` are the parts RFC 6238 does not define and the apps still insist on: Google
 * Authenticator refuses to add an entry whose label is empty, and several clients default the algorithm
 * to something else if the parameter is absent rather than assuming SHA-1. The issuer is repeated inside
 * the label - `Issuer:account` - because that is the only part some apps show in their list.
 */
export function otpauthUri(input: {
  readonly secret: string;
  readonly accountName: string;
  readonly issuer: string;
}): string {
  const label = encodeURIComponent(`${input.issuer}:${input.accountName}`);
  const query = new URLSearchParams({
    secret: input.secret,
    issuer: input.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });

  return `otpauth://totp/${label}?${query.toString()}`;
}
