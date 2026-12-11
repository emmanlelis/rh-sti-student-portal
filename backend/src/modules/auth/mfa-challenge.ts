import { SignJWT, jwtVerify } from 'jose';
import type { UserRole } from '@rh-sti/shared';

import { accessTokenSecret } from '../../config/env.js';

/**
 * The ticket a password buys, and nothing else.
 *
 * When an administrator's password verifies and the account has a device bound, the API has to hold the
 * half-finished login somewhere while the six digits are typed on the other side of the counter. That
 * somewhere is this token: it is signed with the same key as an access token, expires in five minutes,
 * and names a different audience - which is the whole reason it cannot be used as one. `authenticate`
 * verifies an access token under `rh-sti-id-client`, so presenting a challenge there fails closed rather
 * than opening the API with a password alone. The reverse holds for the same reason: this verifier
 * refuses an access token, so a stolen 15-minute bearer token cannot be traded for a second factor and
 * a leaked challenge cannot be replayed as a session.
 *
 * It is a stateless ticket on purpose. The alternative - a row per pending login - is a table to migrate,
 * an index to sweep, and stale rows to reason about whenever somebody closes the tab. What the ticket
 * has to be worth is five minutes of one account's identity, and it carries no secret: the TOTP key is
 * re-read from the database when it is spent, so an administrator who unbinds a device between the two
 * calls is not signed in by a ticket issued before that happened.
 */

const ISSUER = 'rh-sti-id-api';
const MFA_AUDIENCE = 'rh-sti-id-mfa';
const MFA_PURPOSE = 'mfa_challenge';

/** Long enough to fumble a phone out of a bag, short enough that nobody leaves one lying around. */
export const mfaChallengeTtlSeconds = 300;

const signingKey = new TextEncoder().encode(accessTokenSecret);

export type MfaChallengeClaims = {
  readonly subject: string;
  readonly role: UserRole;
};

/**
 * Why the ticket was refused.
 *
 * The two reasons are separated because the office's next move differs: an expired one means the password
 * has to be typed again, and an invalid one means the bytes sent were never a ticket this API minted. Both
 * are safe to state because neither is decided by reading an account - the signature, the issuer and the
 * clock are all properties of the string the caller already holds - so the answer tells a stranger nothing
 * about who exists. The point where the account is consulted has its own sentence, in the service.
 */
export class MfaChallengeError extends Error {
  constructor(readonly reason: 'expired' | 'invalid') {
    super(reason === 'expired' ? 'Sign-in has expired.' : 'Sign-in challenge is not valid.');
    this.name = 'MfaChallengeError';
  }
}

export async function signMfaChallenge(claims: MfaChallengeClaims): Promise<string> {
  return new SignJWT({ kind: MFA_PURPOSE, role: claims.role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.subject)
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setAudience(MFA_AUDIENCE)
    .setExpirationTime(`${mfaChallengeTtlSeconds}s`)
    .sign(signingKey);
}

/**
 * Whose password was just proven, or the reason the ticket will not spend.
 *
 * `typ` is pinned to `JWT` and `alg` to HS256 by the signing side, and `jwtVerify` will not accept
 * `none` or an asymmetric algorithm signed with a key it was handed as a secret; the checks below are
 * about *claims*, not about cryptography. A ticket whose `exp` passed answers `expired`; a ticket that
 * fails for any other reason - a signature from a key that no longer exists, the wrong issuer, a body
 * this module never minted - answers `invalid`, because re-asking for a password would not fix it and
 * the operator needs to be told those are different facts.
 */
export async function verifyMfaChallenge(token: string): Promise<MfaChallengeClaims> {
  try {
    const { payload } = await jwtVerify(token, signingKey, {
      issuer: ISSUER,
      audience: MFA_AUDIENCE,
    });

    if (payload.kind !== MFA_PURPOSE) throw new MfaChallengeError('invalid');

    const subject = typeof payload.sub === 'string' ? payload.sub : null;
    const role = payload.role;
    if (!subject || (role !== 'student' && role !== 'admin')) {
      throw new MfaChallengeError('invalid');
    }

    return { subject, role };
  } catch (error) {
    if (error instanceof MfaChallengeError) throw error;
    // jose identifies the failure with a stable `code`; `error.name` is derived from the class name and
    // is not safe to switch on once the bundle is minified. Everything that is not the clock reaching
    // `exp` was never a ticket, and calling that "expired" sends an operator to re-type a password that
    // will buy them the same refusal.
    const code = (error as { code?: string } | null)?.code;
    throw new MfaChallengeError(code === 'ERR_JWT_EXPIRED' ? 'expired' : 'invalid');
  }
}
