import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppError, ERROR_CODES } from '../src/http/errors.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { verifyAccessToken } from '../src/modules/auth/access-token.js';
import { createAuthService, type AuthService } from '../src/modules/auth/service.js';
import { FakeAuthRepository, studentRow, userRow } from './support/fake-auth-repository.js';

/**
 * Phase 1's two acceptance rules, tested without a database:
 *
 *   1. a failed sign-in is indistinguishable, so the login form is not an oracle
 *   2. a refresh token is single-use, and replaying one kills the whole family
 *
 * argon2 runs at its real cost here on purpose: a mocked hasher would not prove that
 * the timing-equaliser path actually costs what a real verification costs.
 */

const PASSWORD = 'correct horse battery staple';
const CLIENT = { userAgent: 'vitest', ipAddress: '127.0.0.1' };

const loginForm = { email: 'juan@rh-sti.edu.ph', password: PASSWORD };
const wrongPasswordForm = { email: 'juan@rh-sti.edu.ph', password: 'wrong-password-here' };
const unknownEmailForm = { email: 'nobody@rh-sti.edu.ph', password: wrongPasswordForm.password };

const registrationForm = {
  studentNumber: '2026-00042',
  firstName: 'Maria',
  middleName: null,
  lastName: 'Santos',
  email: 'maria@rh-sti.edu.ph',
  password: 'a-sufficiently-long-secret',
  confirmPassword: 'a-sufficiently-long-secret',
};

let repository: FakeAuthRepository;
let service: AuthService;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(PASSWORD);
}, 60_000);

beforeEach(() => {
  repository = new FakeAuthRepository();
  repository.addUser(
    userRow({ id: 'u-student', email: loginForm.email, passwordHash: storedHash }),
  );
  repository.addUser(
    userRow({
      id: 'u-disabled',
      email: 'off@rh-sti.edu.ph',
      passwordHash: storedHash,
      role: 'admin',
      isActive: false,
    }),
  );
  // Juan already has a student row, so /me has something to report.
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

function codeOf(error: unknown): string | undefined {
  return error instanceof AppError ? error.code : undefined;
}

function statusOf(error: unknown): number | undefined {
  return error instanceof AppError ? error.status : undefined;
}

async function expectRejection(callback: () => Promise<unknown>): Promise<unknown> {
  try {
    await callback();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the call to reject, but it resolved.');
}

describe('sign-in', () => {
  it('issues a bearer token that carries the role and nothing secret', async () => {
    const { session } = await service.login(loginForm, CLIENT);

    expect(session.tokenType).toBe('Bearer');
    expect(session.user).not.toHaveProperty('passwordHash');
    expect(Object.keys(session.user).sort()).toEqual([
      'email',
      'fullName',
      'id',
      'isActive',
      'lastLoginAt',
      'role',
    ]);

    expect(await verifyAccessToken(session.accessToken)).toEqual({
      subject: 'u-student',
      role: 'student',
      email: loginForm.email,
      fullName: 'Test Student',
    });
  });

  it.each([
    ['an unknown email', unknownEmailForm],
    ['a wrong password', wrongPasswordForm],
  ])('answers identically for %s', async (_label, form) => {
    const error = await expectRejection(() => service.login(form, CLIENT));

    expect(statusOf(error)).toBe(401);
    expect(codeOf(error)).toBe(ERROR_CODES.invalidCredentials);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toBe('Email or password is incorrect.');
  });

  it('does not open a session for a disabled account, even with the right password', async () => {
    const error = await expectRejection(() =>
      service.login({ email: 'off@rh-sti.edu.ph', password: PASSWORD }, CLIENT),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.accountDisabled);
    expect(repository.sessions).toHaveLength(0);
  });
});

describe('refresh rotation', () => {
  it('spends the presented token and hands back exactly one live successor', async () => {
    const first = await service.login(loginForm, CLIENT);

    const second = await service.refresh(first.refreshToken.token, CLIENT);

    expect(second.refreshToken.token).not.toBe(first.refreshToken.token);
    expect(second.refreshToken.familyId).toBe(first.refreshToken.familyId);
    expect(repository.liveSessionCount()).toBe(1);

    const spent = repository.sessions.find((row) => row.tokenHash === first.refreshToken.tokenHash);
    expect(spent?.revokedAt).toBeInstanceOf(Date);
    expect(spent?.replacedById).not.toBeNull();
  });

  it('revokes the entire family when a spent token is presented again', async () => {
    const first = await service.login(loginForm, CLIENT);
    const second = await service.refresh(first.refreshToken.token, CLIENT);
    await service.refresh(second.refreshToken.token, CLIENT);
    expect(repository.liveSessionCount()).toBe(1);

    // Replaying the very first token is treated as theft, not as a stale client.
    const error = await expectRejection(() => service.refresh(first.refreshToken.token, CLIENT));

    expect(statusOf(error)).toBe(401);
    expect(repository.liveSessionCount()).toBe(0);
  });

  it.each([
    ['no cookie at all', null],
    ['a token nobody issued', 'not-a-real-session-value'],
  ])('rejects %s without touching any family', async (_label, rawToken) => {
    await service.login(loginForm, CLIENT);

    const error = await expectRejection(() => service.refresh(rawToken, CLIENT));

    expect(statusOf(error)).toBe(401);
    expect(repository.liveSessionCount()).toBe(1);
  });

  it('rejects an expired session and marks that row revoked', async () => {
    const issued = await service.login(loginForm, CLIENT);
    const row = repository.sessions.find((s) => s.tokenHash === issued.refreshToken.tokenHash);
    if (!row) throw new Error('The fake did not record the session.');
    row.expiresAt = new Date(Date.now() - 1000);

    const error = await expectRejection(() => service.refresh(issued.refreshToken.token, CLIENT));

    expect(codeOf(error)).toBe(ERROR_CODES.tokenExpired);
    expect(row.revokedAt).toBeInstanceOf(Date);
  });

  it('loses a rotation race instead of issuing two successors', async () => {
    const issued = await service.login(loginForm, CLIENT);
    repository.simulateConcurrentRotation = true;

    const error = await expectRejection(() => service.refresh(issued.refreshToken.token, CLIENT));

    expect(statusOf(error)).toBe(401);
    expect(repository.liveSessionCount()).toBe(1);
  });

  it('drops a session whose account was disabled in the meantime', async () => {
    const issued = await service.login(loginForm, CLIENT);
    const index = repository.users.findIndex((user) => user.id === 'u-student');
    repository.users[index] = { ...repository.users[index]!, isActive: false };

    const error = await expectRejection(() => service.refresh(issued.refreshToken.token, CLIENT));

    expect(codeOf(error)).toBe(ERROR_CODES.accountDisabled);
    expect(repository.liveSessionCount()).toBe(0);
  });
});

describe('sign-out and password change', () => {
  it('logout ends the lineage it belongs to, not every device the user owns', async () => {
    const laptop = await service.login(loginForm, CLIENT);
    const rotated = await service.refresh(laptop.refreshToken.token, CLIENT);

    const phone = await service.login(loginForm, CLIENT);
    expect(repository.liveSessionCount()).toBe(2);

    await service.logout(phone.refreshToken.token);

    expect(repository.liveSessionCount()).toBe(1);
    expect(
      repository.sessions.find((row) => row.tokenHash === rotated.refreshToken.tokenHash)
        ?.revokedAt,
    ).toBeNull();
  });

  it('logout without a cookie is a no-op rather than an error', async () => {
    await expect(service.logout(null)).resolves.toBeUndefined();
  });

  it('changing the password requires the old one and revokes every session', async () => {
    await service.login(loginForm, CLIENT);
    await service.login(loginForm, CLIENT);
    expect(repository.liveSessionCount()).toBe(2);

    const wrong = await expectRejection(() =>
      service.changePassword('u-student', {
        currentPassword: 'not-the-password',
        newPassword: 'another-long-passphrase',
        confirmPassword: 'another-long-passphrase',
      }),
    );
    expect(codeOf(wrong)).toBe(ERROR_CODES.invalidCredentials);
    expect(repository.passwordUpdates).toHaveLength(0);

    const result = await service.changePassword('u-student', {
      currentPassword: PASSWORD,
      newPassword: 'another-long-passphrase',
      confirmPassword: 'another-long-passphrase',
    });

    expect(result.revokedSessions).toBe(2);
    expect(repository.liveSessionCount()).toBe(0);
    expect(repository.passwordUpdates[0]?.userId).toBe('u-student');
    // The stored digest really changed, so the old password is dead.
    expect(repository.passwordUpdates[0]?.passwordHash).not.toBe(storedHash);
  });
});

describe('registration', () => {
  it('creates the login, the student row and a pending account, then signs them in', async () => {
    const studentsBefore = repository.students.length;
    const accountsBefore = repository.accounts.length;

    const { session } = await service.registerStudent(registrationForm, CLIENT);

    expect(session.user.role).toBe('student');
    expect(repository.students).toHaveLength(studentsBefore + 1);
    expect(repository.accounts).toHaveLength(accountsBefore + 1);
    expect(repository.accounts.at(-1)?.status).toBe('pending');
    expect(repository.users).toHaveLength(3);
    expect(repository.liveSessionCount()).toBe(1);
  });

  it('maps a duplicate email and a claimed student number to distinct codes', async () => {
    await service.registerStudent(registrationForm, CLIENT);

    const emailClash = await expectRejection(() =>
      service.registerStudent(registrationForm, CLIENT),
    );
    expect(statusOf(emailClash)).toBe(409);
    expect(codeOf(emailClash)).toBe(ERROR_CODES.emailInUse);

    const numberClash = await expectRejection(() =>
      service.registerStudent({ ...registrationForm, email: 'someone.else@rh-sti.edu.ph' }, CLIENT),
    );
    expect(codeOf(numberClash)).toBe(ERROR_CODES.studentNumberInUse);
  });
});

describe('who am i', () => {
  it('returns the linked student with its account status and no secrets', async () => {
    const me = await service.currentUser('u-student');

    expect(me.user.id).toBe('u-student');
    expect(me.student).toMatchObject({
      id: 's-1',
      studentNumber: '2026-00001',
      accountStatus: 'pending',
    });
    expect(JSON.stringify(me)).not.toContain('passwordHash');
  });

  it('reports no student for a login that is not linked to a record', async () => {
    const me = await service.currentUser('u-disabled');

    expect(me.user.role).toBe('admin');
    expect(me.student).toBeNull();
  });

  it('rejects a token whose subject no longer exists', async () => {
    const error = await expectRejection(() => service.currentUser('u-deleted'));
    expect(statusOf(error)).toBe(401);
  });
});
