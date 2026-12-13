import {
  STUDENT_NUMBER_PATTERN,
  type EmergencyContact,
  type StudentAccountStatus,
  type UserRole,
} from '@rh-sti/shared';

import { accessTokenTtlSeconds } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { ERROR_CODES, conflict, forbidden, unauthorized } from '../../http/errors.js';
import { signAccessToken, type Principal } from './access-token.js';
import { EnrollmentGrantError, verifyEnrollmentGrant } from './enrollment-grant.js';
import {
  MfaChallengeError,
  mfaChallengeTtlSeconds,
  signMfaChallenge,
  verifyMfaChallenge,
} from './mfa-challenge.js';
import { burnPasswordVerificationTime, hashPassword, verifyPassword } from './password.js';
import {
  hashRefreshToken,
  issueRefreshToken,
  issueRefreshTokenInFamily,
  type IssuedRefreshToken,
} from './refresh-token.js';
import { AuthConflictError, SessionAlreadySpentError, type AuthRepository } from './repository.js';
import type {
  ChangePasswordForm,
  LoginForm,
  RegisterStudentForm,
  TotpDisableForm,
  TotpEnableForm,
  TotpVerifyForm,
} from './schemas.js';
import {
  TOTP_DIGITS,
  TOTP_PERIOD_SECONDS,
  generateTotpSecret,
  otpauthUri,
  verifyTotpCode,
} from './totp.js';
import type { StudentRow } from '../students/repository.js';
import type { UserRow } from '../users/repository.js';

/**
 * Authentication use cases: register, log in, rotate, log out, who-am-I, change password, bind a device.
 *
 * Three rules shape everything below.
 *
 * 1. A failed login is always the same answer. Missing account, wrong password and
 *    disabled account all return INVALID_CREDENTIALS, and the missing-account path
 *    spends a real argon2 verification so the response time does not whisper which
 *    one it was (requirement 17: never expose authentication information). The second
 *    factor keeps the same discipline: a wrong code, an expired challenge and a replayed
 *    one all return INVALID_TOTP_CODE.
 * 2. A refresh token is single-use. Presenting one that was already spent is treated
 *    as theft, not as a bug: the whole rotation family is revoked and the client is
 *    forced back to a password.
 * 3. A password alone opens an administrator's session only while no device is bound. The gate is on the
 *    account, not on the role's paperwork: `login` mints a challenge for an admin whose `totp_enabled_at`
 *    is set, and nothing else in the API has to know the difference.
 */

/** Where a session was created, recorded for the audit trail and never used to decide anything. */
export type SessionClient = {
  readonly userAgent: string | null;
  readonly ipAddress: string | null;
};

/** The only user fields that ever leave the API. `passwordHash` has no path out. */
export type PublicUser = {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly role: UserRole;
  readonly isActive: boolean;
  readonly lastLoginAt: Date | null;
  /**
   * Whether signing in as this account needs a code from an authenticator.
   *
   * Safe to publish, and useful: the sign-in form shows the second box when the answer is true, and the
   * office's own screen reports whether its account is protected. The key itself never appears here -
   * `UserRow` does not carry it, so nothing that maps a row into a response could.
   */
  readonly totpEnabled: boolean;
};

export type PublicStudent = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly gradeLevel: string | null;
  readonly yearLevel: string | null;
  /**
   * Who the office calls if the student cannot be reached, and the number the school holds.
   *
   * Null for an account opened before the field existed - those students were never asked, and
   * inventing a contact for them would put a number that may belong to nobody on the record. Nothing
   * blocks submitting an application on it: the requirement is on the registration, not on the
   * paperwork.
   */
  readonly emergencyContact: EmergencyContact;
  readonly accountStatus: StudentAccountStatus;
};

export type AuthSession = {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresInSeconds: number;
  readonly user: PublicUser;
};

export type CurrentUser = {
  readonly user: PublicUser;
  readonly student: PublicStudent | null;
};

/**
 * A service result that mints a session also carries the freshly issued token, because
 * writing `Set-Cookie` is the transport's job: the service decides who is signed in, the
 * route decides how the browser is told. `IssuedRefreshToken.token` is the only place
 * the raw value exists — the database holds just its digest.
 */
export type NewSession = {
  readonly session: AuthSession;
  readonly refreshToken: IssuedRefreshToken;
};

/**
 * What a password buys: a session, or the right to ask for one.
 *
 * The two branches are what the owner ruled on 2026-11-24 for the administrator login - the password is
 * proven first and the code second, so the account's `totp_enabled_at` decides which of these the client
 * gets. Only the first mints a refresh token, which is the security property of the split: a challenge is
 * not a session, so an attacker who guesses a password on a bound account holds a five-minute ticket that
 * opens nothing at all. `recordSuccessfulLogin` waits for the same reason - a half-finished sign-in is not
 * a login, and `last_login_at` is the column an investigator reads.
 */
export type LoginOutcome =
  | ({ readonly kind: 'session' } & NewSession)
  | { readonly kind: 'mfa'; readonly challenge: string; readonly expiresInSeconds: number };

/**
 * What enrolling a device returns, and what the API forgets immediately.
 *
 * Nothing is persisted at this point: `users_totp_binding_coherent` allows no half-bound row, so the key
 * lives only in this response and in whatever the administrator's phone scans. The consequence is that the
 * confirmation call carries the key back, and the write happens once - with a code already proven against
 * it. See `confirmTotpSetup` for why that is not the weakness it looks like.
 */
export type TotpSetup = {
  readonly secret: string;
  readonly uri: string;
  readonly issuer: string;
  readonly accountName: string;
  readonly digits: number;
  readonly periodSeconds: number;
};

/**
 * What the confirmation call answers with: the fact the office asked for, and the count of the logins it
 * just cost them.
 *
 * `reauthRequired` is not carried here because it is not a fact about the account - it is the route's
 * sentence about the cookie it is clearing. The service reports the sessions it closed; the route says what
 * that means for the browser holding the response.
 */
export type TotpEnrollment = {
  readonly totpEnabled: true;
  readonly revokedSessions: number;
};

export type AuthService = {
  registerStudent(form: RegisterStudentForm, client: SessionClient): Promise<NewSession>;
  login(form: LoginForm, client: SessionClient): Promise<LoginOutcome>;
  /**
   * Spends a challenge: the code is checked against the key re-read from the row, and only then does the
   * session start. A challenge is not replayable once used, and a code is not usable twice.
   */
  completeMfaLogin(form: TotpVerifyForm, client: SessionClient): Promise<NewSession>;
  /** Begins enrollment for the signed-in administrator. Writes nothing. */
  beginTotpSetup(userId: string): Promise<TotpSetup>;
  /** Binds the device, proving the key works first, and closes the sessions opened without it. */
  confirmTotpSetup(userId: string, form: TotpEnableForm): Promise<TotpEnrollment>;
  /** Unbinds the device, proven by a live code, and signs the account out everywhere. */
  disableTotp(userId: string, form: TotpDisableForm): Promise<{ revokedSessions: number }>;
  refresh(rawToken: string | null, client: SessionClient): Promise<NewSession>;
  logout(rawToken: string | null): Promise<void>;
  currentUser(userId: string): Promise<CurrentUser>;
  /**
   * Whether an administrator's account still permits the access token it already holds.
   *
   * The read behind `requireLiveAdministrator`: an access token is signed for its whole lifetime, so the
   * only way a colleague's decision to shut an account off can reach a request already in flight is to ask
   * the row each time. Three facts count as no - the row is gone (a deleted account), `is_active` is off,
   * or the row is not an administrator at all, which would mean the token and the database disagree.
   */
  administratorIsLive(userId: string): Promise<boolean>;
  /**
   * Whether an administrator's account has a device bound to it right now.
   *
   * The read behind `requireTotpEnrollment`, and the same row the gate above reads for a different fact. Only
   * a confirmed binding counts: `totp_enabled_at` is written in the same statement as the secret, and only
   * after a code produced by that key matched, so an enrollment somebody opened and abandoned answers false
   * - which is the whole reason the deployment rule can be stated as "a device is bound" and mean it.
   * A missing row answers false too, and fails closed; the liveness gate would already have refused it.
   */
  administratorHasAuthenticator(userId: string): Promise<boolean>;
  changePassword(userId: string, form: ChangePasswordForm): Promise<{ revokedSessions: number }>;
  /**
   * Replaces an administrator's own credential without the current one, and signs that account out
   * everywhere. See the route: this is the only write in the API that changes a secret it was not
   * given the old value of, and the only account it can reach is the caller's.
   */
  resetAdminPassword(userId: string, password: string): Promise<{ revokedSessions: number }>;
};

function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    isActive: user.isActive,
    lastLoginAt: user.lastLoginAt,
    totpEnabled: user.totpEnabled,
  };
}

function toPublicStudent(student: StudentRow, accountStatus: StudentAccountStatus): PublicStudent {
  return {
    id: student.id,
    studentNumber: student.studentNumber,
    firstName: student.firstName,
    middleName: student.middleName,
    lastName: student.lastName,
    course: student.course,
    gradeLevel: student.gradeLevel,
    yearLevel: student.yearLevel,
    emergencyContact: student.emergencyContact,
    accountStatus,
  };
}

function principalOf(user: UserRow): Principal {
  return {
    subject: user.id,
    role: user.role,
    email: user.email,
    fullName: user.fullName,
  };
}

export const INVALID_CREDENTIALS_MESSAGE = 'Email, student ID number or password is incorrect.';

/**
 * Every refusal about the digits, in one sentence.
 *
 * A wrong code, a code whose window has passed, and a code already spent answer the same way. The reason is
 * the same one behind `INVALID_CREDENTIALS`: each of those facts tells an attacker something about how close
 * they got, and none of them changes what the person holding the phone has to do next.
 *
 * A refused challenge ticket used to answer with this sentence too. That was overturned on 2026-11-24,
 * because the two refusals send the office to different work, and the wording of this one talks about a
 * code that was never the problem: a dead ticket produced "your code has expired", so the digits were
 * retyped until the phone was believed to be broken. See `MFA_CHALLENGE_MESSAGE`.
 */
export const INVALID_TOTP_MESSAGE = 'That code is not valid, or has expired. Try the next one.';

/**
 * The one sentence two different guards say, because they refuse the same thing at two different moments.
 *
 * `beginTotpSetup` and `confirmTotpSetup` both refuse a second device on an account that has one: once from
 * the row read before the key is even issued, and once from the write itself when another enrollment won the
 * race. The office's fix is the same in both cases - remove the device first - so a wording difference would
 * only invite the question of which refusal was real.
 */
const ALREADY_BOUND_MESSAGE =
  'This account already has an authenticator. Remove it before adding another.';

/**
 * The password was proven, but the ticket that proved it is spent.
 *
 * Nothing about the account is named here, because nothing about the account was consulted: the answer comes
 * from the signature and the clock on a string the caller is holding. It says what to do next - sign in
 * again - which is the instruction this refusal has always needed and never carried.
 */
export const MFA_CHALLENGE_MESSAGE =
  'That sign-in request is no longer open. Enter your password again.';

/** The label an authenticator app shows in its list, next to the administrator's address. */
const TOTP_ISSUER = 'RH-STI';

/**
 * The enrollment is refused because the server was not asked.
 *
 * One sentence for three facts - a grant this API never signed, a grant whose ten minutes ran out under a
 * different claim than expiry, and a grant signed for somebody else's account - because the caller's next
 * move is identical in all three cases and because the differences are only ever informative to whoever is
 * guessing at signatures. The expired case keeps its own wording, since that one is not the operator's
 * mistake: they minted in time and were slow at the browser.
 */
const GRANT_REFUSED_MESSAGE =
  'Enrolling a device needs a grant from the server. Run npm run db:grant-totp and paste it in.';

const GRANT_EXPIRED_MESSAGE =
  'That enrollment grant has expired. Run npm run db:grant-totp again and paste the new one.';

/**
 * The second fact an enrollment needs, checked against the caller who is making it.
 *
 * Runs before the code is verified and before anything is written, so a request that will not bind a device
 * costs one signature check. Two properties are worth naming, because both are the reason this is a
 * separate step rather than a longer condition on the UPDATE below: the *audience* is what stops a stolen
 * 15-minute access token from being presented as an enrollment grant (and stops a leaked grant from opening
 * the API), and `claims.subject === userId` is what stops one administrator's grant from binding another's
 * device - the grant names the person the terminal authorized, and the session names the person typing.
 *
 * It logs the refusal and not the string. A grant is a credential while it is live, and a log line is the
 * one place this deployment cannot control who reads it later.
 */
async function requireEnrollmentGrant(grant: string, userId: string): Promise<void> {
  let subject: string;

  try {
    subject = (await verifyEnrollmentGrant(grant)).subject;
  } catch (error) {
    if (error instanceof EnrollmentGrantError) {
      logger.warn({ userId, reason: error.reason }, 'Enrollment grant refused.');
      throw forbidden(
        error.reason === 'expired' ? GRANT_EXPIRED_MESSAGE : GRANT_REFUSED_MESSAGE,
        ERROR_CODES.enrollmentGrantInvalid,
      );
    }
    throw error;
  }

  if (subject !== userId) {
    logger.warn({ userId }, 'Enrollment grant names a different account.');
    throw forbidden(GRANT_REFUSED_MESSAGE, ERROR_CODES.enrollmentGrantInvalid);
  }
}

const REUSED_TOKEN_MESSAGE = 'This session is no longer valid. Sign in again.';

export function createAuthService(deps: { repository: AuthRepository }): AuthService {
  const { repository } = deps;

  /**
   * The last time-window a code was accepted in, per account.
   *
   * A TOTP value is good for at least thirty seconds and, with the ±1 step tolerance, up to ninety, so
   * without this an observer of one sign-in - a shoulder, a proxy, a screenshot - could replay the digits
   * they saw and be in. Accepted steps only move forward, which is also what makes an unbind safe: the
   * entry is deleted, and a key bound later starts from no history at all.
   *
   * It is per process, and that is enough here. This deployment runs one API, the entry is one number per
   * administrator, and the guarantee being bought is "the same code does not open two logins" rather than a
   * ledger nobody reads. A future multi-instance install needs this in the database; it does not need a
   * silently weaker rule, which is why the note is here and not in a comment on a line.
   */
  const lastAcceptedStep = new Map<string, number>();

  function acceptStep(userId: string, step: number): boolean {
    const previous = lastAcceptedStep.get(userId);
    if (previous !== undefined && step <= previous) return false;
    lastAcceptedStep.set(userId, step);
    return true;
  }

  /**
   * The caller of an enrollment endpoint, checked for the two things that make it theirs.
   *
   * `requireRole('admin')` has already run at the route, so the role test here is not the guard - it is
   * what keeps the service honest when a token is handed to it by something other than the router, and the
   * reason a non-admin answer is a refusal rather than a write that the database would reject anyway
   * (`users_totp_admin_only`).
   */
  async function requireAdministrator(userId: string): Promise<UserRow> {
    const user = await repository.findUserById(userId);
    if (!user) throw unauthorized(ERROR_CODES.unauthorized, 'This account no longer exists.');
    if (!user.isActive) {
      throw unauthorized(ERROR_CODES.accountDisabled, 'This account has been disabled.');
    }
    if (user.role !== 'admin') {
      throw forbidden('Only an administrator account can hold an authenticator.');
    }
    return user;
  }

  async function sessionPayload(user: UserRow, issued: IssuedRefreshToken): Promise<NewSession> {
    return {
      session: {
        accessToken: await signAccessToken(principalOf(user)),
        tokenType: 'Bearer',
        expiresInSeconds: accessTokenTtlSeconds,
        user: toPublicUser(user),
      },
      refreshToken: issued,
    };
  }

  /** Opens a new rotation family and records it. */
  async function startSession(
    user: UserRow,
    issued: IssuedRefreshToken,
    client: SessionClient,
  ): Promise<NewSession> {
    await repository.insertSession({
      userId: user.id,
      tokenHash: issued.tokenHash,
      familyId: issued.familyId,
      expiresAt: issued.expiresAt,
      userAgent: client.userAgent,
      ipAddress: client.ipAddress,
    });

    return sessionPayload(user, issued);
  }

  return {
    async registerStudent(form, client) {
      const passwordHash = await hashPassword(form.password);
      const fullName = [form.firstName, form.lastName].join(' ');

      let result;
      try {
        result = await repository.registerStudent({
          email: form.email,
          passwordHash,
          fullName,
          student: {
            studentNumber: form.studentNumber,
            firstName: form.firstName,
            middleName: form.middleName,
            lastName: form.lastName,
            dateOfBirth: form.dateOfBirth,
            address: form.address,
            contactNumber: form.contactNumber,
          },
        });
      } catch (error) {
        if (error instanceof AuthConflictError) {
          throw error.field === 'email'
            ? conflict('That email is already registered.', ERROR_CODES.emailInUse)
            : conflict(
                'That student number already has an account.',
                ERROR_CODES.studentNumberInUse,
              );
        }
        throw error;
      }

      // The account starts pending, and registration returns a working session with it. Pending
      // means the ID office has not confirmed the person against the roster yet, which is a
      // question about issuing a card and not about filling in an application: nothing in the
      // applications module reads this status.
      logger.info(
        { userId: result.user.id, accountId: result.account.id, status: result.account.status },
        'Student account registered.',
      );

      return startSession(result.user, issueRefreshToken(), client);
    },

    async login(form, client) {
      // Two doors, one account behind each. The choice is made on the shape of the value, which
      // the schema has already reduced to exactly one of the two, so a number that belongs to no
      // login and an address that belongs to no login take the same branch as each other.
      const user = STUDENT_NUMBER_PATTERN.test(form.credential)
        ? await repository.findUserByStudentNumber(form.credential)
        : await repository.findUserByEmail(form.credential);

      if (!user) {
        await burnPasswordVerificationTime(form.password);
        throw unauthorized(ERROR_CODES.invalidCredentials, INVALID_CREDENTIALS_MESSAGE);
      }

      const passwordMatches = await verifyPassword(user.passwordHash, form.password);
      if (!passwordMatches) {
        logger.warn({ userId: user.id }, 'Failed sign-in attempt.');
        throw unauthorized(ERROR_CODES.invalidCredentials, INVALID_CREDENTIALS_MESSAGE);
      }

      if (!user.isActive) {
        throw unauthorized(ERROR_CODES.accountDisabled, 'This account has been disabled.');
      }

      // The office's account, with a device bound: the password has bought the right to enter the code, and
      // nothing else. No session row, no cookie, no `last_login_at` - a sign-in that stops here is one that
      // did not happen, and the column is the one a reader trusts.
      if (user.role === 'admin' && user.totpEnabled) {
        const challenge = await signMfaChallenge({ subject: user.id, role: user.role });
        logger.info({ userId: user.id }, 'Administrator password accepted; code required.');
        return { kind: 'mfa', challenge, expiresInSeconds: mfaChallengeTtlSeconds };
      }

      await repository.recordSuccessfulLogin(user.id);
      const session = await startSession(user, issueRefreshToken(), client);
      return { kind: 'session', ...session };
    },

    /**
     * The second half of an administrator sign-in.
     *
     * Three reads behind the answer, in this order, because each one can be stale in a way the previous
     * one cannot detect: the ticket says whose password was proven, the user row says that account is still
     * live and still an administrator, and the secret column says a device is *still* bound. The last of the
     * three is why the key is re-read instead of carried - an office that unbinds a laptop mid-signin does
     * not sign in with it.
     */
    async completeMfaLogin(form, client) {
      let subject: string;

      try {
        const claims = await verifyMfaChallenge(form.challenge);
        // Every challenge this service mints is for an administrator, so a ticket naming anyone else was
        // not minted here. It is answered as a spent ticket, because that is the only thing the caller can
        // do about it: get a new one from the password.
        if (claims.role !== 'admin') throw new MfaChallengeError('invalid');
        subject = claims.subject;
      } catch (error) {
        if (error instanceof MfaChallengeError) {
          logger.warn({ reason: error.reason }, 'Second-factor challenge was refused.');
          throw unauthorized(ERROR_CODES.mfaChallengeExpired, MFA_CHALLENGE_MESSAGE);
        }
        throw error;
      }

      const user = await repository.findUserById(subject);
      if (!user) throw unauthorized(ERROR_CODES.invalidTotpCode, INVALID_TOTP_MESSAGE);
      if (!user.isActive) {
        throw unauthorized(ERROR_CODES.accountDisabled, 'This account has been disabled.');
      }
      if (user.role !== 'admin') {
        throw unauthorized(ERROR_CODES.invalidTotpCode, INVALID_TOTP_MESSAGE);
      }

      const secret = await repository.findTotpSecret(user.id);
      if (!secret) {
        logger.warn({ userId: user.id }, 'Challenge presented after the device was unbound.');
        throw unauthorized(ERROR_CODES.invalidTotpCode, INVALID_TOTP_MESSAGE);
      }

      const verified = verifyTotpCode(secret, form.code);
      if (!verified.ok) {
        logger.warn({ userId: user.id }, 'Failed second-factor attempt.');
        throw unauthorized(ERROR_CODES.invalidTotpCode, INVALID_TOTP_MESSAGE);
      }
      if (!acceptStep(user.id, verified.step)) {
        logger.warn({ userId: user.id }, 'Second-factor code was replayed.');
        throw unauthorized(ERROR_CODES.invalidTotpCode, INVALID_TOTP_MESSAGE);
      }

      await repository.recordSuccessfulLogin(user.id);
      return startSession(user, issueRefreshToken(), client);
    },

    /**
     * A key, a QR code, and no write.
     *
     * The office ruled on 2026-11-24 that a lost device is cleared by the server-side command, so there is
     * no enrollment state the API has to hold between "shown the QR" and "confirmed the code": a key that
     * was never proven is a key nobody is protected by, and `users_totp_binding_coherent` says the same
     * thing in the schema. Calling this twice before confirming is therefore harmless, and it is also why
     * an already-bound account is refused rather than re-keyed - two live bindings for one login would mean
     * the office could not say which device its rules were protecting it with.
     */
    async beginTotpSetup(userId) {
      const user = await requireAdministrator(userId);
      if (user.totpEnabled) {
        throw conflict(ALREADY_BOUND_MESSAGE, ERROR_CODES.totpAlreadyBound);
      }

      const secret = generateTotpSecret();
      logger.info({ userId }, 'Administrator authenticator enrollment started.');

      return {
        secret,
        uri: otpauthUri({ secret, accountName: user.email, issuer: TOTP_ISSUER }),
        issuer: TOTP_ISSUER,
        accountName: user.email,
        digits: TOTP_DIGITS,
        periodSeconds: TOTP_PERIOD_SECONDS,
      };
    },

    /**
     * The binding, written once the code proves the key and a grant proves the terminal.
     *
     * The secret arrives from the client, because nothing was stored when it was issued. The value has to be
     * canonical 160-bit base32 (the schema refuses anything else), and the write cannot be talked into binding
     * a key that has not produced a matching code, which is why a mistyped scan or an app on the wrong account
     * fails here instead of locking the office out ten minutes later.
     *
     * What this endpoint no longer accepts is the session on its own. Reaching it takes a bearer token, and on
     * an unbound account a token is what the password alone buys - so until now the caller's proof that they
     * were the administrator was the same fact an attacker holding the passphrase already had, and binding a
     * device was one call away: their own key, their own answer to the challenge that key created. `grant` is
     * the second, independent fact. It is signed with `JWT_SECRET` and minted only by `npm run db:grant-totp`,
     * which runs where the connection string lives, so the enrollment now requires the password *and* the
     * server. Verified here before any write, and bound to this caller: a grant minted for another
     * administrator is refused by `claims.subject === userId`, which is why one leaked string cannot enroll a
     * colleague's account.
     *
     * **Single-use without a table of spent grants.** Nothing is recorded when the grant is accepted. The
     * ledger is the binding itself: `bindTotpIfUnbound` carries `WHERE totp_enabled_at IS NULL`, so the first
     * enrollment to reach it moves the row and every later one - same grant, other grant, other process,
     * after a restart - reports `already_bound`. That is a guarantee PostgreSQL upholds, which is why a
     * replay cannot be beaten by restarting the API or by running a second instance of it, and why a wrong
     * code leaves the grant spendable: a failed verification never reaches the write.
     *
     * What this endpoint does is treat a binding as the security-relevant change it is. The account stops
     * being one that signs in with a password, so every session opened while it was one is closed in the same
     * transaction that writes the key - the same rule `disableTotp` applies in the other direction. A partial
     * failure is not reachable: either the guard bound the device and the sessions went with it, or nothing
     * moved and the caller is told which.
     */
    async confirmTotpSetup(userId, form) {
      const user = await requireAdministrator(userId);
      if (user.totpEnabled) {
        throw conflict(ALREADY_BOUND_MESSAGE, ERROR_CODES.totpAlreadyBound);
      }

      await requireEnrollmentGrant(form.grant, userId);

      const verified = verifyTotpCode(form.secret, form.code);
      if (!verified.ok) {
        logger.warn({ userId }, 'Enrollment code did not match the key.');
        throw unauthorized(ERROR_CODES.invalidTotpCode, INVALID_TOTP_MESSAGE);
      }

      const outcome = await repository.bindTotpAndRevokeSessions(userId, form.secret);

      if (outcome.kind === 'not_an_administrator') {
        // The row is no longer an administrator's the schema would bind: soft-deleted, or moved to a student
        // role while this call was in flight. The same sentence `requireAdministrator` uses, because the
        // caller's problem is identical.
        throw forbidden('Only an administrator account can hold an authenticator.');
      }
      if (outcome.kind === 'already_bound') {
        // A second enrollment won the guard between the read above and the write. Nothing was bound and no
        // session was closed by this call, and the office's answer is the same as for the pre-check.
        logger.warn({ userId }, 'Enrollment lost the race against another binding.');
        throw conflict(ALREADY_BOUND_MESSAGE, ERROR_CODES.totpAlreadyBound);
      }

      lastAcceptedStep.delete(userId);
      logger.info(
        { userId, revokedSessions: outcome.revokedSessions },
        'Administrator authenticator bound; sessions opened without it revoked.',
      );

      return { totpEnabled: true, revokedSessions: outcome.revokedSessions };
    },

    /**
     * Unbinding, asked for in the voice of the device.
     *
     * A live code is required, not because removing a second factor is dangerous to the account - it is
     * deliberately the office's choice - but because the bearer token that reaches this route is exactly
     * what an attacker who found a laptop would have. Without the code, `POST /auth/totp/disable` would be
     * a one-call downgrade of the protection the other three endpoints exist to add.
     *
     * Sessions die with the binding, and this has no longer been the only direction of that rule: since the
     * enrollment revokes too, adding a device closes what the older sessions were - so an account is never
     * running under weaker proof than the one it currently requires.
     */
    async disableTotp(userId, form) {
      await requireAdministrator(userId);

      const secret = await repository.findTotpSecret(userId);
      if (!secret) {
        throw conflict('This account has no authenticator bound.', ERROR_CODES.totpNotBound);
      }

      const verified = verifyTotpCode(secret, form.code);
      if (!verified.ok) {
        logger.warn({ userId }, 'Failed authenticator removal.');
        throw unauthorized(ERROR_CODES.invalidTotpCode, INVALID_TOTP_MESSAGE);
      }

      await repository.clearTotp(userId);
      lastAcceptedStep.delete(userId);

      const revokedSessions = await repository.revokeAllSessions(userId);
      logger.info(
        { userId, revokedSessions },
        'Administrator authenticator unbound; sessions revoked.',
      );

      return { revokedSessions };
    },

    async refresh(rawToken, client) {
      if (!rawToken) {
        throw unauthorized(ERROR_CODES.unauthorized, 'No session cookie was sent.');
      }

      const spent = await repository.findSessionByTokenHash(hashRefreshToken(rawToken));
      if (!spent) {
        throw unauthorized(ERROR_CODES.unauthorized, REUSED_TOKEN_MESSAGE);
      }

      if (spent.revokedAt) {
        // Rotation guarantees exactly one live token per family position, so a revoked
        // value arriving again means either a stolen cookie or a client that replayed
        // one. Both are handled the same way: burn the lineage.
        const revoked = await repository.revokeSessionFamily(spent.familyId);
        logger.warn(
          { userId: spent.userId, familyId: spent.familyId, revokedSessions: revoked },
          'Refresh token reuse detected; the session family was revoked.',
        );
        throw unauthorized(ERROR_CODES.unauthorized, REUSED_TOKEN_MESSAGE);
      }

      if (spent.expiresAt.getTime() <= Date.now()) {
        await repository.revokeSession(spent.id);
        throw unauthorized(ERROR_CODES.tokenExpired, REUSED_TOKEN_MESSAGE);
      }

      const user = await repository.findUserById(spent.userId);
      if (!user || !user.isActive) {
        await repository.revokeSessionFamily(spent.familyId);
        throw unauthorized(
          user ? ERROR_CODES.accountDisabled : ERROR_CODES.unauthorized,
          user ? 'This account has been disabled.' : REUSED_TOKEN_MESSAGE,
        );
      }

      const next = issueRefreshTokenInFamily(spent.familyId);
      try {
        await repository.rotateSession(spent.id, {
          userId: user.id,
          tokenHash: next.tokenHash,
          familyId: next.familyId,
          expiresAt: next.expiresAt,
          userAgent: client.userAgent,
          ipAddress: client.ipAddress,
        });
      } catch (error) {
        if (error instanceof SessionAlreadySpentError) {
          throw unauthorized(ERROR_CODES.unauthorized, REUSED_TOKEN_MESSAGE);
        }
        throw error;
      }

      return sessionPayload(user, next);
    },

    async logout(rawToken) {
      if (!rawToken) return;
      const session = await repository.findSessionByTokenHash(hashRefreshToken(rawToken));
      if (!session) return;

      // Revoking the family, not just this row, means "log out" also ends any session
      // the same credentials opened elsewhere - the behaviour a user expects when they
      // sign out of a shared or forgotten machine.
      await repository.revokeSessionFamily(session.familyId);
    },

    async currentUser(userId) {
      const user = await repository.findUserById(userId);
      if (!user) throw unauthorized(ERROR_CODES.unauthorized, 'This account no longer exists.');

      const account = await repository.findAccountByUserId(userId);
      const student = account ? await repository.findStudentByUserId(userId) : null;

      return {
        user: toPublicUser(user),
        student: student && account ? toPublicStudent(student, account.status) : null,
      };
    },

    async administratorIsLive(userId) {
      const user = await repository.findUserById(userId);
      return user !== null && user.isActive && user.role === 'admin';
    },

    async administratorHasAuthenticator(userId) {
      const user = await repository.findUserById(userId);
      return user !== null && user.totpEnabled;
    },

    async changePassword(userId, form) {
      const user = await repository.findUserById(userId);
      if (!user) throw unauthorized(ERROR_CODES.unauthorized, 'This account no longer exists.');

      if (!(await verifyPassword(user.passwordHash, form.currentPassword))) {
        throw unauthorized(ERROR_CODES.invalidCredentials, 'Current password is incorrect.');
      }

      await repository.setPasswordHash(userId, await hashPassword(form.newPassword));

      // Every other session dies with the old password; the caller's cookie dies with
      // it, which is why the route answers 204 and the client redirects to sign-in.
      const revokedSessions = await repository.revokeAllSessions(userId);
      logger.info({ userId, revokedSessions }, 'Password changed; sessions revoked.');

      return { revokedSessions };
    },

    /**
     * The administrator's credential, replaced by the administrator holding it.
     *
     * No current password is verified, which is the whole point of the route and the reason it is
     * guarded by `requireRole('admin')` rather than by a secret. `userId` is the subject of the caller's
     * own verified token - the route takes no target - so an administrator can settle its own login and
     * nobody else's. The office ruled it that way on 2026-11-24 because it keeps one administrator
     * account; an account that cannot sign in is not reachable from here, and stays the
     * `db:provision-admin` script's business.
     */
    async resetAdminPassword(userId, password) {
      const user = await repository.findUserById(userId);
      if (!user) throw unauthorized(ERROR_CODES.unauthorized, 'This account no longer exists.');

      await repository.setPasswordHash(userId, await hashPassword(password));

      // The caller's own session is among those revoked, which is the ruling rather than an accident:
      // the account is signed out of every browser, including the one that pressed the button.
      const revokedSessions = await repository.revokeAllSessions(userId);
      logger.info({ userId, revokedSessions }, 'Administrator password reset; sessions revoked.');

      return { revokedSessions };
    },
  };
}
