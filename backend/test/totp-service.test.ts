import { decodeJwt } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError, ERROR_CODES } from '../src/http/errors.js';
import { verifyAccessToken } from '../src/modules/auth/access-token.js';
import {
  MfaChallengeError,
  mfaChallengeTtlSeconds,
  signMfaChallenge,
  verifyMfaChallenge,
} from '../src/modules/auth/mfa-challenge.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { createAuthService, type AuthService } from '../src/modules/auth/service.js';
import { isCanonicalTotpSecret, totpCodeAt } from '../src/modules/auth/totp.js';
import {
  FakeAuthRepository,
  RIVAL_TOTP_SECRET,
  studentRow,
  userRow,
} from './support/fake-auth-repository.js';

/**
 * The office's second factor, end to end through the service, with no database.
 *
 * What is worth proving is not that a code can be computed - `totp.test.ts` pins that against the RFC
 * vectors - but the five decisions the login path makes about it:
 *
 * - **who is asked**: an administrator with a bound device and nobody else, so the migration that adds
 *   two NULL columns cannot possibly lock the school out of its own system;
 * - **what a half-sign-in is worth**: a challenge opens nothing. Not a session row, not a cookie, not
 *   `last_login_at`, and - because the ticket carries a different audience - not a bearer token either;
 * - **what a spent code is worth**: one step per device, so a code seen over someone's shoulder is spent
 *   rather than reusable until the minute turns;
 * - **what binding a device costs the rooms already open**: the key is written and every session signed in
 *   under the password alone is closed by the same call, so enrollment is a rule for the present, not only
 *   for the next sign-in;
 * - **what removing a device means**: the key goes and every session goes with it, because the sessions
 *   were opened under a rule the account no longer has.
 *
 * Every binding below is earned by calling the enrollment endpoints, never by writing `totpEnabled` or a
 * secret into a fixture: the state a test asserts about has to be the state the write path produces, or
 * the test proves the fixture instead of the code.
 */

const PASSWORD = 'correct horse battery staple';
const CLIENT = { userAgent: 'vitest', ipAddress: '127.0.0.1' };

const ADMIN_EMAIL = 'office@rh-sti.edu.ph';
const STUDENT_EMAIL = 'juan@rh-sti.edu.ph';

const adminLogin = { credential: ADMIN_EMAIL, password: PASSWORD };
const studentLogin = { credential: STUDENT_EMAIL, password: PASSWORD };

let repository: FakeAuthRepository;
let service: AuthService;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(PASSWORD);
}, 60_000);

beforeEach(() => {
  repository = new FakeAuthRepository();
  repository.addUser(
    userRow({ id: 'u-admin', email: ADMIN_EMAIL, passwordHash: storedHash, role: 'admin' }),
  );
  repository.addUser(userRow({ id: 'u-student', email: STUDENT_EMAIL, passwordHash: storedHash }));

  const student = studentRow({
    id: 's-1',
    studentNumber: '2026-00001',
    firstName: 'Juan',
    lastName: 'Dela Cruz',
  });
  repository.students.push(student);
  repository.linkAccount('u-student', student);

  service = createAuthService({ repository });
});

afterEach(() => {
  vi.useRealTimers();
});

function codeOf(error: unknown): string | undefined {
  return error instanceof AppError ? error.code : undefined;
}

function statusOf(error: unknown): number | undefined {
  return error instanceof AppError ? error.status : undefined;
}

function messageOf(error: unknown): string | undefined {
  return error instanceof AppError ? error.message : undefined;
}

function codeOutsideWindow(secret: string): string {
  const currentStep = Math.floor(Date.now() / 30_000);
  const valid = new Set(
    [-1, 0, 1]
      .map((offset) => totpCodeAt(secret, (currentStep + offset) * 30_000 + 1))
      .filter((code): code is string => code !== null),
  );
  let candidate = 0;
  while (valid.has(String(candidate).padStart(6, '0'))) candidate += 1;
  return String(candidate).padStart(6, '0');
}

function codeInNextStep(secret: string): string {
  const timestamp = (Math.floor(Date.now() / 30_000) + 1) * 30_000 + 1;
  const code = totpCodeAt(secret, timestamp);
  if (code === null) throw new Error('The stored key does not decode.');
  return code;
}

async function expectRejection(callback: () => Promise<unknown>): Promise<unknown> {
  try {
    await callback();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the call to reject, but it resolved.');
}

/** The enrollment, run the way the screen runs it. Returns the key that ends up stored. */
async function bindDevice(userId: string): Promise<string> {
  const setup = await service.beginTotpSetup(userId);
  const code = totpCodeAt(setup.secret);
  if (code === null)
    throw new Error('The generated key does not decode; enrollment cannot be earned.');

  const enrollment = await service.confirmTotpSetup(userId, {
    secret: setup.secret,
    code,
  });
  expect(enrollment.totpEnabled).toBe(true);
  return setup.secret;
}

describe('who gets challenged', () => {
  it('opens a student on the password alone, as it did before this feature existed', async () => {
    const outcome = await service.login(studentLogin, CLIENT);

    expect(outcome.kind).toBe('session');
    expect(repository.liveSessionCount()).toBe(1);
  });

  it('opens an administrator that never bound a device on the password alone', async () => {
    const outcome = await service.login(adminLogin, CLIENT);

    expect(outcome.kind).toBe('session');
    expect(outcome.kind === 'session' && outcome.session.user.role).toBe('admin');
    expect(repository.totpSecrets.size).toBe(0);
  });

  it('refuses a disabled administrator before it asks for a code', async () => {
    await bindDevice('u-admin');
    const index = repository.users.findIndex((user) => user.id === 'u-admin');
    repository.users[index] = { ...repository.users[index]!, isActive: false };

    const error = await expectRejection(() => service.login(adminLogin, CLIENT));

    expect(codeOf(error)).toBe(ERROR_CODES.accountDisabled);
    expect(repository.sessions).toHaveLength(0);
  });

  it('challenges a bound administrator and opens nothing while it waits', async () => {
    await bindDevice('u-admin');

    const outcome = await service.login(adminLogin, CLIENT);

    expect(outcome.kind).toBe('mfa');
    expect(repository.sessions).toHaveLength(0);
    expect(repository.loginTimes['u-admin']).toBeUndefined();
  });
});

describe('the challenge ticket', () => {
  it('says how long it is good for, in the time the screen prints', async () => {
    await bindDevice('u-admin');

    const outcome = await service.login(adminLogin, CLIENT);

    expect(outcome.kind === 'mfa' && outcome.expiresInSeconds).toBe(mfaChallengeTtlSeconds);
  });

  it('is not a bearer token, and a bearer token does not open the second step', async () => {
    const opened = await service.login(adminLogin, CLIENT);
    if (opened.kind !== 'session') throw new Error('Expected a session.');

    await bindDevice('u-admin');
    const challenged = await service.login(adminLogin, CLIENT);
    if (challenged.kind !== 'mfa') throw new Error('Expected a challenge.');

    // Both are signed by the same key, carry the same subject and are equally well-formed. Only the
    // audience separates them - which is worth naming outright, because a bearer verifier that also
    // demands the claims a session carries (`email`, `name`) would refuse a challenge for a reason that
    // has nothing to do with what it is, and that accident is not the property.
    expect(decodeJwt(challenged.challenge).aud).not.toBe(decodeJwt(opened.session.accessToken).aud);
    await expect(verifyAccessToken(challenged.challenge)).rejects.toBeInstanceOf(Error);

    const error = await expectRejection(() =>
      service.completeMfaLogin({ challenge: opened.session.accessToken, code: '000000' }, CLIENT),
    );
    expect(codeOf(error)).toBe(ERROR_CODES.mfaChallengeExpired);
  });

  it('calls a ticket it did not sign invalid, and never expired', async () => {
    await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    // Only the signature is replaced, so `exp` is untouched and the claim checks are never reached: this is
    // a ticket that was never real. Answering "expired" here is what turns a re-keyed signing secret into an
    // office that re-types a correct code for an hour, because the two refusals want different fixes.
    const [header, payload, signature] = outcome.challenge.split('.');
    const tampered = [header, payload, 'A'.repeat(signature?.length ?? 0)].join('.');

    const error = await expectRejection(() => verifyMfaChallenge(tampered));

    expect(error).toBeInstanceOf(MfaChallengeError);
    expect((error as MfaChallengeError).reason).toBe('invalid');
  });

  it('calls a ticket whose minute ran out expired', async () => {
    await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + (mfaChallengeTtlSeconds + 1) * 1000);

    const error = await expectRejection(() => verifyMfaChallenge(outcome.challenge));

    expect(error).toBeInstanceOf(MfaChallengeError);
    expect((error as MfaChallengeError).reason).toBe('expired');
  });

  it('carries the administrator past the verifier, and refuses a ticket that names anybody else', async () => {
    const secret = await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    await expect(verifyMfaChallenge(outcome.challenge)).resolves.toEqual({
      subject: 'u-admin',
      role: 'admin',
    });

    // Minted with the same key by a caller that is not the login path, and answered with the code the
    // bound device is really showing, so the role inside the ticket is the only thing standing between it
    // and a session: the row behind the subject is an administrator with a key. The refusal is the one for
    // a ticket that cannot spend, because the decision is taken on the claims inside the string the caller
    // sent and never reaches the row, so it names no account fact a stranger does not already have.
    const forged = await signMfaChallenge({ subject: 'u-admin', role: 'student' });
    const error = await expectRejection(() =>
      service.completeMfaLogin({ challenge: forged, code: totpCodeAt(secret)! }, CLIENT),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.mfaChallengeExpired);
    // Not a sentence about the digits: whatever else is wrong, the code this office typed was the right one,
    // and telling them otherwise is what makes a sign-in loop for an hour.
    expect(messageOf(error)).toContain('password');
    expect(repository.liveSessionCount()).toBe(0);
  });

  it('goes stale on the clock rather than staying open for somebody who waits', async () => {
    const secret = await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    vi.useFakeTimers();
    const later = Date.now() + (mfaChallengeTtlSeconds + 1) * 1000;
    vi.setSystemTime(later);

    // The code is right for the instant it is typed at, so the refusal can only come from the ticket - and
    // this is the sentence that has to say so, since retyping a correct code is what an office does when it
    // is told the code was the problem.
    const code = totpCodeAt(secret, later);
    const error = await expectRejection(() =>
      service.completeMfaLogin({ challenge: outcome.challenge, code: code ?? '' }, CLIENT),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.mfaChallengeExpired);
    expect(messageOf(error)).toContain('password');
    expect(repository.liveSessionCount()).toBe(0);
  });
});

describe('the second step', () => {
  it('opens the session, and only then, on a code the device is showing', async () => {
    const secret = await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    const opened = await service.completeMfaLogin(
      { challenge: outcome.challenge, code: codeInNextStep(secret) },
      CLIENT,
    );

    expect(opened.session.user.role).toBe('admin');
    expect(opened.session.user.totpEnabled).toBe(true);
    expect(repository.liveSessionCount('u-admin')).toBe(1);
    expect(repository.loginTimes['u-admin']).toBeInstanceOf(Date);
  });

  it('refuses a wrong code and leaves nothing standing', async () => {
    const secret = await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    const wrong = totpCodeAt(secret, Date.now() - 90_000) ?? '000000';
    const error = await expectRejection(() =>
      service.completeMfaLogin(
        { challenge: outcome.challenge, code: wrong === '000000' ? '111111' : wrong },
        CLIENT,
      ),
    );

    expect(statusOf(error)).toBe(401);
    expect(codeOf(error)).toBe(ERROR_CODES.invalidTotpCode);
    expect(repository.sessions).toHaveLength(0);
  });

  it('refuses a code that is not six digits before it compares anything', async () => {
    await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    for (const shape of ['12345', '1234567', 'abcdef', '00 00 00']) {
      const error = await expectRejection(() =>
        service.completeMfaLogin({ challenge: outcome.challenge, code: shape }, CLIENT),
      );
      expect(codeOf(error), shape).toBe(ERROR_CODES.invalidTotpCode);
    }
    expect(repository.liveSessionCount()).toBe(0);
  });

  it('spends a code once, so one look at a screen is one sign-in and not two', async () => {
    const secret = await bindDevice('u-admin');
    const first = await service.login(adminLogin, CLIENT);
    if (first.kind !== 'mfa') throw new Error('Expected a challenge.');
    const code = codeInNextStep(secret);

    await service.completeMfaLogin({ challenge: first.challenge, code }, CLIENT);

    const second = await service.login(adminLogin, CLIENT);
    if (second.kind !== 'mfa') throw new Error('Expected a challenge.');
    const error = await expectRejection(() =>
      service.completeMfaLogin({ challenge: second.challenge, code }, CLIENT),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.invalidTotpCode);
    expect(repository.liveSessionCount('u-admin')).toBe(1);
  });

  it('refuses the ticket a minute later once the device is gone from the account', async () => {
    await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    await service.disableTotp('u-admin', {
      code: totpCodeAt(repository.totpSecrets.get('u-admin')!)!,
    });

    const error = await expectRejection(() =>
      service.completeMfaLogin({ challenge: outcome.challenge, code: '000000' }, CLIENT),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.invalidTotpCode);
    expect(repository.liveSessionCount('u-admin')).toBe(0);
  });

  it('refuses an account that stopped being an administrator behind the ticket', async () => {
    const secret = await bindDevice('u-admin');
    const outcome = await service.login(adminLogin, CLIENT);
    if (outcome.kind !== 'mfa') throw new Error('Expected a challenge.');

    const index = repository.users.findIndex((user) => user.id === 'u-admin');
    repository.users[index] = { ...repository.users[index]!, role: 'student' };

    const error = await expectRejection(() =>
      service.completeMfaLogin({ challenge: outcome.challenge, code: totpCodeAt(secret)! }, CLIENT),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.invalidTotpCode);
    expect(repository.liveSessionCount()).toBe(0);
  });
});

describe('enrollment', () => {
  it('issues a canonical key and the URI an app scans, and stores neither', async () => {
    const opened = await service.login(adminLogin, CLIENT);
    if (opened.kind !== 'session') throw new Error('Expected a session.');

    const setup = await service.beginTotpSetup('u-admin');

    expect(isCanonicalTotpSecret(setup.secret)).toBe(true);
    expect(setup.uri).toContain('otpauth://totp/');
    expect(setup.uri).toContain(`secret=${setup.secret}`);
    expect(setup.issuer).toBe('RH-STI');
    expect(setup.accountName).toBe(ADMIN_EMAIL);
    expect(setup.digits).toBe(6);
    expect(setup.periodSeconds).toBe(30);

    expect(repository.totpSecrets.size).toBe(0);
    expect(repository.users.find((user) => user.id === 'u-admin')?.totpEnabled).toBe(false);
    // An enrollment opened and abandoned costs the office nothing but a QR code. The revocation belongs to
    // the write, so nobody's browser is signed out by a panel that was closed, and the deployment rule that
    // reads "a device is bound" keeps answering false for this key until a code proves it.
    expect(repository.liveSessionCount('u-admin')).toBe(1);
  });

  it('refuses to bind a key that has not produced a matching code', async () => {
    await service.login(adminLogin, CLIENT);
    const setup = await service.beginTotpSetup('u-admin');

    const error = await expectRejection(async () =>
      service.confirmTotpSetup('u-admin', {
        secret: setup.secret,
        code: codeOutsideWindow(setup.secret),
      }),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.invalidTotpCode);
    expect(repository.totpSecrets.size).toBe(0);
    expect(repository.users.find((user) => user.id === 'u-admin')?.totpEnabled).toBe(false);
    // The digits are checked before the repository is reached, so a mistyped code is a refusal and not a
    // sign-out: the office retries the box, it does not lose its session and have to start again.
    expect(repository.liveSessionCount('u-admin')).toBe(1);
  });

  it('binds the key the moment a code matches and closes the logins opened without it', async () => {
    const opened = await service.login(adminLogin, CLIENT);
    if (opened.kind !== 'session') throw new Error('Expected a session.');

    const setup = await service.beginTotpSetup('u-admin');
    const enrollment = await service.confirmTotpSetup('u-admin', {
      secret: setup.secret,
      code: totpCodeAt(setup.secret)!,
    });

    expect(repository.totpSecrets.get('u-admin')).toBe(setup.secret);
    expect(enrollment).toEqual({ totpEnabled: true, revokedSessions: 1 });
    expect(repository.liveSessionCount('u-admin')).toBe(0);

    // The cookie that browser still holds is refused, so the sign-in cannot be silently renewed on the old
    // rule. This is the half that `revokedSessions` reports; the other half is the bearer token, and
    // `admin-totp-enforcement-http.test.ts` is where that survives.
    const error = await expectRejection(() => service.refresh(opened.refreshToken.token, CLIENT));
    expect(codeOf(error)).toBe(ERROR_CODES.unauthorized);
  });

  it("closes the administrator logins and nobody else's", async () => {
    const student = await service.login(studentLogin, CLIENT);
    await service.login(adminLogin, CLIENT);
    if (student.kind !== 'session') throw new Error('Expected a session.');

    await bindDevice('u-admin');

    expect(repository.liveSessionCount('u-admin')).toBe(0);
    expect(repository.liveSessionCount('u-student')).toBe(1);

    // Not a count that happens to agree: the student spends their own token afterwards, which is the only
    // way to tell a revocation scoped to a user id from one that cleared the table.
    const rotated = await service.refresh(student.refreshToken.token, CLIENT);
    expect(rotated.session.user.id).toBe('u-student');
    expect(repository.liveSessionCount('u-student')).toBe(1);
  });

  it('leaves the account able to sign in again under the rule it just adopted', async () => {
    await service.login(adminLogin, CLIENT);
    const secret = await bindDevice('u-admin');
    expect(repository.liveSessionCount('u-admin')).toBe(0);

    const challenged = await service.login(adminLogin, CLIENT);
    if (challenged.kind !== 'mfa') throw new Error('Expected a challenge.');
    const opened = await service.completeMfaLogin(
      { challenge: challenged.challenge, code: codeInNextStep(secret) },
      CLIENT,
    );

    // The enrollment is not a door the office shuts on itself: the password still buys the challenge and
    // the device the just-scanned key still spends it. Only the sessions that predate the binding are gone.
    expect(opened.session.user.role).toBe('admin');
    expect(opened.session.user.totpEnabled).toBe(true);
    expect(repository.liveSessionCount('u-admin')).toBe(1);
  });

  it('reports the conflict when another binding wins the row, and revokes nothing', async () => {
    await service.login(adminLogin, CLIENT);
    const setup = await service.beginTotpSetup('u-admin');

    repository.simulateConcurrentBinding = true;
    const error = await expectRejection(async () =>
      service.confirmTotpSetup('u-admin', {
        secret: setup.secret,
        code: totpCodeAt(setup.secret)!,
      }),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.totpAlreadyBound);
    // The winner's key is what stands, not the loser's: the guard is the UPDATE's WHERE clause, so a call
    // that arrived second cannot overwrite the device that got there first.
    expect(repository.totpSecrets.get('u-admin')).toBe(RIVAL_TOTP_SECRET);
    // And an answer that bound nothing closes nothing. A refusal that signed the office out would be a
    // denial of service that any second tab could aim at an enrollment in progress.
    expect(repository.liveSessionCount('u-admin')).toBe(1);
  });

  it('refuses an account that stopped being an administrator while the enrollment was in flight', async () => {
    await service.login(adminLogin, CLIENT);
    const setup = await service.beginTotpSetup('u-admin');

    // The role was read, and read as an administrator, before this call: what is checked outside the write
    // is a courtesy, and the guard inside it is the one that has to hold. `users_totp_admin_only` is the
    // same rule, stated by the schema rather than by the service.
    repository.simulateConcurrentDemotion = true;
    const error = await expectRejection(async () =>
      service.confirmTotpSetup('u-admin', {
        secret: setup.secret,
        code: totpCodeAt(setup.secret)!,
      }),
    );

    expect(statusOf(error)).toBe(403);
    expect(repository.totpSecrets.size).toBe(0);
    expect(repository.users.find((user) => user.id === 'u-admin')?.totpEnabled).toBe(false);
    expect(repository.liveSessionCount('u-admin')).toBe(1);
  });

  it('refuses a second device on an account that has one', async () => {
    await bindDevice('u-admin');

    const error = await expectRejection(() => service.beginTotpSetup('u-admin'));

    expect(statusOf(error)).toBe(409);
    expect(codeOf(error)).toBe(ERROR_CODES.totpAlreadyBound);
  });

  it('is not a student endpoint, in either direction', async () => {
    const opened = await service.login(studentLogin, CLIENT);
    if (opened.kind !== 'session') throw new Error('Expected a session.');

    const setup = await expectRejection(() => service.beginTotpSetup('u-student'));
    const confirm = await expectRejection(async () =>
      service.confirmTotpSetup('u-student', {
        secret: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567',
        code: '000000',
      }),
    );

    expect(statusOf(setup)).toBe(403);
    expect(statusOf(confirm)).toBe(403);
    expect(repository.totpSecrets.size).toBe(0);
    // The refusal is not a session-killer either: an administrator's write path may revoke logins, and a
    // student who is told this is not their endpoint must not be signed out for asking.
    expect(repository.liveSessionCount('u-student')).toBe(1);
  });
});

describe('direct authenticator enrollment', () => {
  async function open(userId = 'u-admin'): Promise<{ secret: string; code: string }> {
    const setup = await service.beginTotpSetup(userId);
    const code = totpCodeAt(setup.secret);
    if (code === null) throw new Error('The issued key does not decode.');

    return { secret: setup.secret, code };
  }

  it('binds a verified key without a terminal-issued grant', async () => {
    await service.login(adminLogin, CLIENT);
    const enrollment = await open();

    await expect(service.confirmTotpSetup('u-admin', enrollment)).resolves.toMatchObject({
      totpEnabled: true,
    });
    expect(repository.totpSecrets.get('u-admin')).toBe(enrollment.secret);
  });

  it('does not consume a code that does not match the key', async () => {
    await service.login(adminLogin, CLIENT);
    const enrollment = await open();

    const wrong = await expectRejection(() =>
      service.confirmTotpSetup('u-admin', {
        ...enrollment,
        code: codeOutsideWindow(enrollment.secret),
      }),
    );
    expect(codeOf(wrong)).toBe(ERROR_CODES.invalidTotpCode);

    // A mistyped code does not consume the valid code for this time step.
    await expect(service.confirmTotpSetup('u-admin', enrollment)).resolves.toMatchObject({
      totpEnabled: true,
    });
  });

  it('rejects replay of the enrollment code during sign-in', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await service.login(adminLogin, CLIENT);
    const enrollment = await open();

    await service.confirmTotpSetup('u-admin', enrollment);
    const challenge = await service.login(adminLogin, CLIENT);
    if (challenge.kind !== 'mfa') throw new Error('Expected an MFA challenge.');

    const replay = await expectRejection(() =>
      service.completeMfaLogin({ challenge: challenge.challenge, code: enrollment.code }, CLIENT),
    );

    expect(codeOf(replay)).toBe(ERROR_CODES.invalidTotpCode);
  });

  it('allows only one concurrent enrollment attempt', async () => {
    await service.login(adminLogin, CLIENT);
    const enrollment = await open();

    const settled = await Promise.allSettled([
      service.confirmTotpSetup('u-admin', enrollment),
      service.confirmTotpSetup('u-admin', enrollment),
    ]);

    const answers = settled.map((result) =>
      result.status === 'rejected' ? codeOf(result.reason) : 'bound',
    );

    expect(answers.filter((answer) => answer === 'bound')).toHaveLength(1);
    expect(answers.filter((answer) => answer === ERROR_CODES.invalidTotpCode)).toHaveLength(1);
    expect(repository.totpSecrets).toEqual(new Map([['u-admin', enrollment.secret]]));
  });

  it('refuses a second device after enrollment', async () => {
    await service.login(adminLogin, CLIENT);
    const first = await open();

    await expect(service.confirmTotpSetup('u-admin', first)).resolves.toMatchObject({
      totpEnabled: true,
    });

    const error = await expectRejection(() => service.confirmTotpSetup('u-admin', first));

    expect(codeOf(error)).toBe(ERROR_CODES.totpAlreadyBound);
    expect(repository.totpSecrets.get('u-admin')).toBe(first.secret);
  });

  it('refuses a second binding after a service restart', async () => {
    await service.login(adminLogin, CLIENT);
    const enrollment = await open();
    await expect(service.confirmTotpSetup('u-admin', enrollment)).resolves.toMatchObject({
      totpEnabled: true,
    });

    // The database row, not the process-local replay map, prevents a second binding after restart.
    const rebuilt = createAuthService({ repository });
    const error = await expectRejection(() => rebuilt.confirmTotpSetup('u-admin', enrollment));

    expect(codeOf(error)).toBe(ERROR_CODES.totpAlreadyBound);
    expect(repository.totpSecrets.get('u-admin')).toBe(enrollment.secret);
  });
});

describe('removal', () => {
  it('refuses to unbind an account that has nothing bound', async () => {
    const error = await expectRejection(() => service.disableTotp('u-admin', { code: '000000' }));

    expect(statusOf(error)).toBe(409);
    expect(codeOf(error)).toBe(ERROR_CODES.totpNotBound);
  });

  it('refuses a removal that cannot show the device, and keeps the binding', async () => {
    const secret = await bindDevice('u-admin');

    const error = await expectRejection(() =>
      service.disableTotp('u-admin', { code: totpCodeAt(secret, Date.now() - 120_000)! }),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.invalidTotpCode);
    expect(repository.totpSecrets.get('u-admin')).toBe(secret);
    expect(repository.users.find((user) => user.id === 'u-admin')?.totpEnabled).toBe(true);
  });

  it('clears the key and revokes every session, and reports how many', async () => {
    const secret = await bindDevice('u-admin');
    await service.login(adminLogin, CLIENT);
    const challenged = await service.login(adminLogin, CLIENT);
    if (challenged.kind !== 'mfa') throw new Error('Expected a challenge.');
    await service.completeMfaLogin(
      { challenge: challenged.challenge, code: codeInNextStep(secret) },
      CLIENT,
    );
    expect(repository.liveSessionCount('u-admin')).toBe(1);

    const result = await service.disableTotp('u-admin', { code: totpCodeAt(secret)! });

    expect(result.revokedSessions).toBe(1);
    expect(repository.totpSecrets.size).toBe(0);
    expect(repository.users.find((user) => user.id === 'u-admin')?.totpEnabled).toBe(false);
    expect(repository.liveSessionCount('u-admin')).toBe(0);
  });

  it('lets the account back in on its password afterwards', async () => {
    const secret = await bindDevice('u-admin');
    await service.disableTotp('u-admin', { code: totpCodeAt(secret)! });

    const outcome = await service.login(adminLogin, CLIENT);

    expect(outcome.kind).toBe('session');
  });
});
