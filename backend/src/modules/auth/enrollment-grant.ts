import { SignJWT, jwtVerify } from 'jose';
import type { Knex } from 'knex';

import { accessTokenSecret, usingEphemeralAccessTokenSecret } from '../../config/env.js';

/**
 * The permission a second machine has to hand the first one.
 *
 * Enrolling an authenticator is the one place in this system where a credential is *created* rather than
 * used, and until now the only proof a caller had was the one an attacker is most likely to have: the
 * administrator's password. A password buys a bearer token on an account with no device bound, and that
 * token reached `POST /auth/totp/enable` as fully as it reaches anything else - so whoever knew the
 * passphrase could bind their own key, answer the challenge that binding created, and be in with two
 * factors nobody else could reproduce. The second factor was only ever as strong as the first, which is
 * the property TOTP is bought to add.
 *
 * This token is the second fact. It is signed with the same key as an access token and expires in ten
 * minutes, and it names a third audience - `rh-sti-id-enrollment` - which is the whole reason the two are
 * not interchangeable. `authenticate` verifies under `rh-sti-id-client`, so a grant is not a session;
 * this verifier refuses an access token, so a stolen 15-minute bearer token is not a grant. Nothing about
 * either direction is a convention the code has to remember: the audience mismatch makes it a refusal.
 *
 * **What makes it single-use without a table.** The ledger is not in the token, it is in the row. The
 * binding is written by `bindTotpIfUnbound`, whose UPDATE carries `WHERE totp_enabled_at IS NULL`, so the
 * first successful enrollment is the only one that moves a row and every later one reports `already_bound`
 * - a fact PostgreSQL upholds across sessions, across processes and across a restart, because it is a
 * property of the account rather than of a cache. The write runs *after* the six digits verify, which is
 * what makes the code and the grant co-dependent: a wrong code consumes nothing, and a spent account
 * cannot be re-bound with a grant that is still inside its ten minutes.
 *
 * **The honest residual, stated where somebody will read it.** A grant taken before it is used stays
 * spendable until its expiry, because nothing on the server knows it was handed out; and if `db:clear-totp`
 * unbinds the account inside that window, the same grant becomes spendable again. Early revocation of a
 * live grant is not possible without storing one row per grant, which the deployment has not agreed to
 * migrate for. What the design does buy is the actual threat: the password alone is no longer enough, and
 * the attacker who has the password but not the server terminal now has to guess a signature.
 */

const ISSUER = 'rh-sti-id-api';
const ENROLLMENT_AUDIENCE = 'rh-sti-id-enrollment';
const ENROLLMENT_PURPOSE = 'admin_totp_enrollment';

/** Long enough to walk to the server and paste one string, short enough that nobody leaves one open. */
export const enrollmentGrantTtlSeconds = 600;

const signingKey = new TextEncoder().encode(accessTokenSecret);

/**
 * Whose enrollment this authorises - nothing else.
 *
 * The subject is the administrator's id rather than their address because the id is what the write is
 * keyed on, so the check that binds grant to session (`claims.subject === userId`) compares two values
 * that are already the same identifier and cannot be pulled apart by a case difference or a renamed
 * mailbox. No email travels in here: it would be personal data in a string that gets pasted into a
 * terminal, and it proves nothing the row does not already say better.
 */
export type EnrollmentGrantClaims = {
  readonly subject: string;
};

/**
 * Why the grant was refused.
 *
 * Split the same way `MfaChallengeError` is: `expired` means the ten minutes ran out and the operator
 * mints another, `invalid` means the bytes were never a grant this server signed - or were a grant for
 * somebody else's purpose. Both are decided from the string alone, before any account is read, so neither
 * answer tells a stranger whether an address exists.
 */
export class EnrollmentGrantError extends Error {
  constructor(readonly reason: 'expired' | 'invalid') {
    super(
      reason === 'expired'
        ? 'That enrollment grant has expired.'
        : 'That enrollment grant is not valid.',
    );
    this.name = 'EnrollmentGrantError';
  }
}

/**
 * Mint a grant for exactly one administrator.
 *
 * Reached from `db:grant-totp` and from the suite, and from no route: the point of the mechanism is that
 * the right to enroll is granted where the database connection string lives, not over the network.
 */
export async function signEnrollmentGrant(claims: EnrollmentGrantClaims): Promise<string> {
  return new SignJWT({ kind: ENROLLMENT_PURPOSE })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.subject)
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setAudience(ENROLLMENT_AUDIENCE)
    .setExpirationTime(`${enrollmentGrantTtlSeconds}s`)
    .sign(signingKey);
}

/**
 * Whose enrollment a presented grant authorises, or the reason it will not.
 *
 * `jwtVerify` is handed the issuer and the audience, so a well-signed access token fails here on the
 * `aud` claim rather than on a check somebody might forget to write; `kind` is re-checked anyway because
 * an audience is a name and this is the claim that says what the holder of the key agreed to. A subject
 * that is missing is `invalid` rather than an empty string, so the caller's own comparison
 * (`claims.subject === userId`) cannot be satisfied by a token that carries nobody.
 */
export async function verifyEnrollmentGrant(token: string): Promise<EnrollmentGrantClaims> {
  try {
    const { payload } = await jwtVerify(token, signingKey, {
      issuer: ISSUER,
      audience: ENROLLMENT_AUDIENCE,
    });

    if (payload.kind !== ENROLLMENT_PURPOSE) throw new EnrollmentGrantError('invalid');

    const subject = typeof payload.sub === 'string' ? payload.sub : null;
    if (!subject) throw new EnrollmentGrantError('invalid');

    return { subject };
  } catch (error) {
    if (error instanceof EnrollmentGrantError) throw error;
    // jose identifies the failure with a stable `code`; `error.name` is derived from the class name and
    // is not safe to switch on once the bundle is minified. Anything that is not the clock reaching `exp`
    // was never a grant this server signed, and calling that "expired" would send an operator to re-mint
    // a token that a different secret would reject again.
    const code = (error as { code?: string } | null)?.code;
    throw new EnrollmentGrantError(code === 'ERR_JWT_EXPIRED' ? 'expired' : 'invalid');
  }
}

/**
 * ## Handing one out, from the server
 *
 * The minting side of the grant lives with the token it mints because the two share one fact that neither
 * can be written without: the signature is only worth what the process that verifies it can reproduce.
 * `accessTokenSecret` falls back to a random per-process key when `JWT_SECRET` is unset, so on a development
 * machine this command would mint a string the API rejects within the same minute - a grant that looks
 * identical to a real one and is unusable. That is why `key_not_configured` is the first refusal, asked
 * before the database is read, and why it says which variable to set.
 *
 * The rest of the refusals are the ones the brief for this command asked for, stated as data so the suite
 * can read them without a terminal: no such address, not an administrator, deleted, disabled, a device
 * already bound. Each names what was *not* minted, because the operator's question at the counter is
 * "can this account be enrolled now" and an error code alone does not answer it.
 */

/** The row `db:grant-totp` reads, in the column names the table uses. */
export type GrantTargetRow = {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly role: string;
  readonly isActive: boolean;
  readonly deletedAt: Date | string | null;
  readonly boundAt: Date | string | null;
};

/**
 * The account an address points at, deleted or not.
 *
 * The soft-delete column is deliberately *not* in the WHERE clause, unlike `listAdministratorBindings`: a
 * deleted administrator is the one case where "no account with that address" would send the operator to
 * retype an address they typed correctly, when the real answer is that the account is on the Recently
 * Deleted shelf. Email is unique, so this is at most one row either way.
 */
export async function findGrantTarget(db: Knex, rawEmail: string): Promise<GrantTargetRow | null> {
  const row = await db('users')
    .where({ email: normalizeGrantEmail(rawEmail) })
    .first<{
      id: string;
      email: string;
      full_name: string;
      role: string;
      is_active: boolean;
      deleted_at: Date | string | null;
      totp_enabled_at: Date | string | null;
    }>('id', 'email', 'full_name', 'role', 'is_active', 'deleted_at', 'totp_enabled_at');

  if (!row) return null;

  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    role: row.role,
    isActive: row.is_active,
    deletedAt: row.deleted_at,
    boundAt: row.totp_enabled_at,
  };
}

/** The address the way `users.email` holds it: trimmed and lower-case. */
export function normalizeGrantEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export type GrantRefusal =
  | { readonly kind: 'key_not_configured' }
  | { readonly kind: 'unknown_email' }
  | { readonly kind: 'not_an_administrator' }
  | { readonly kind: 'account_deleted'; readonly email: string }
  | { readonly kind: 'account_disabled'; readonly email: string }
  | {
      readonly kind: 'already_bound';
      readonly email: string;
      readonly boundAt: Date | string | null;
    };

export type MintedGrant = {
  readonly kind: 'minted';
  readonly email: string;
  readonly fullName: string;
  readonly grant: string;
  readonly expiresAt: Date;
};

export type GrantMintOutcome = GrantRefusal | MintedGrant;

type GrantCandidate = { readonly kind: 'eligible'; readonly target: GrantTargetRow };

/**
 * Whether a grant could be minted for what the read found, decided from data alone.
 *
 * A pure function so every refusal in this file is reachable from the suite without a database or a
 * terminal; `mintEnrollmentGrant` below is the same judgment plus the signature.
 *
 * The order is the order an operator needs the answers in: a deployment that cannot sign a usable grant is
 * told that first, because it applies to every address; then whether the account is the kind that can be
 * enrolled at all, from the least to the most recoverable mistake.
 */
export function judgeGrantMint(input: {
  row: GrantTargetRow | null;
  signingKeyIsConfigured: boolean;
}): GrantCandidate | GrantRefusal {
  if (!input.signingKeyIsConfigured) return { kind: 'key_not_configured' };

  const row = input.row;
  if (!row) return { kind: 'unknown_email' };
  if (row.role !== 'admin') return { kind: 'not_an_administrator' };
  if (row.deletedAt !== null) return { kind: 'account_deleted', email: row.email };
  if (!row.isActive) return { kind: 'account_disabled', email: row.email };
  if (row.boundAt !== null) {
    return { kind: 'already_bound', email: row.email, boundAt: row.boundAt };
  }

  return { kind: 'eligible', target: row };
}

/**
 * Read the account, decide, sign.
 *
 * There is no write. Minting a grant changes no row, which is what lets the command be re-run without
 * consequence when the operator pastes the wrong thing into the wrong box - and what leaves the single-use
 * guarantee where it belongs, in the enrollment transaction that consumes it.
 */
export async function mintEnrollmentGrant(db: Knex, rawEmail: string): Promise<GrantMintOutcome> {
  const judged = judgeGrantMint({
    row: await findGrantTarget(db, rawEmail),
    signingKeyIsConfigured: !usingEphemeralAccessTokenSecret,
  });

  if (judged.kind !== 'eligible') return judged;

  const grant = await signEnrollmentGrant({ subject: judged.target.id });

  return {
    kind: 'minted',
    email: judged.target.email,
    fullName: judged.target.fullName,
    grant,
    expiresAt: new Date(Date.now() + enrollmentGrantTtlSeconds * 1000),
  };
}

export type GrantMintReport = {
  readonly lines: readonly string[];
  readonly exitCode: number;
};

/**
 * What the operator is told, as data.
 *
 * Only `minted` exits 0. The grant appears on exactly one line, in a block the copy names as the only
 * printing it will get, because the value's whole life is the ten minutes after it leaves this terminal:
 * not in the database, not in a log, not in any response body, and not reproducible by running anything
 * except this command for the same account.
 */
export function describeGrantMintOutcome(outcome: GrantMintOutcome): GrantMintReport {
  switch (outcome.kind) {
    case 'minted':
      return {
        exitCode: 0,
        lines: [
          `Grant for ${outcome.email} (${outcome.fullName}).`,
          '',
          'Paste this into the enrollment screen. This terminal prints it once and nothing',
          'in the system can print it again:',
          '',
          `  ${outcome.grant}`,
          '',
          `It expires at ${utc(outcome.expiresAt)} and authorises one enrollment.`,
          'No row was written and no log holds this value.',
        ],
      };

    case 'key_not_configured':
      return {
        exitCode: 1,
        lines: [
          'This process has no JWT_SECRET, so it signs with a key that lives only in this terminal.',
          'Nothing was minted: the API could not verify a grant signed here, so the string would be',
          'useless the moment it was pasted.',
          'Set JWT_SECRET to the value the running service uses and re-run this command.',
        ],
      };

    case 'unknown_email':
      return {
        exitCode: 1,
        lines: [
          'No account on this database signs in with that address.',
          'Nothing was minted.',
          'The list above shows every administrator account; copy the address from it rather than from memory.',
        ],
      };

    case 'not_an_administrator':
      return {
        exitCode: 1,
        lines: [
          'That address belongs to a student account, which cannot hold an authenticator binding.',
          'Nothing was minted. The account, its applications and its card are untouched.',
        ],
      };

    case 'account_deleted':
      return {
        exitCode: 1,
        lines: [
          `${outcome.email} was deleted and is on the Recently Deleted shelf.`,
          'Nothing was minted: a deleted account has no session to enroll from.',
          'Restore it first if this person is an administrator again.',
        ],
      };

    case 'account_disabled':
      return {
        exitCode: 1,
        lines: [
          `${outcome.email} is disabled, so it cannot sign in to use a grant.`,
          'Nothing was minted.',
          'Re-enable the account from Admin Accounts, or leave it shut off.',
        ],
      };

    case 'already_bound':
      return {
        exitCode: 1,
        lines: [
          `${outcome.email} already has an authenticator bound${whenBound(outcome.boundAt)}.`,
          'Nothing was minted: enrollment refuses a second device over a live binding, so a grant here',
          'could never be spent.',
          'To replace the device, remove the binding first with npm run db:clear-totp.',
        ],
      };
  }
}

/** The same sentence in both halves of the confirmation prompt: who is about to get what. */
export function describeGrantTarget(target: GrantTargetRow): string[] {
  return [
    `Account: ${target.email}`,
    `  name: ${target.fullName}`,
    '  role: administrator',
    `    id: ${target.id}`,
  ];
}

/** A date the operator can read, or the honest sentence when the stored value is not one. */
function whenBound(value: Date | string | null): string {
  const date = value instanceof Date ? value : value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime())
    ? ` since ${date.toISOString().slice(0, 10)}`
    : ' (date unreadable)';
}

/** A minute the operator can compare with their watch, in the one zone nobody argues about. */
function utc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
