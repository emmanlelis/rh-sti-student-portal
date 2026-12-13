import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppError, ERROR_CODES } from '../src/http/errors.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { verifyAccessToken } from '../src/modules/auth/access-token.js';
import {
  INVALID_CREDENTIALS_MESSAGE,
  createAuthService,
  type AuthService,
  type LoginOutcome,
} from '../src/modules/auth/service.js';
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

const STUDENT_EMAIL = 'juan@rh-sti.edu.ph';
/** The number on the roster row that the fixture links to Juan's account. */
const STUDENT_NUMBER = '2026-00001';

const loginForm = { credential: STUDENT_EMAIL, password: PASSWORD };
/** The same account, reached through the student-number door instead of the email door. */
const loginFormByNumber = { credential: STUDENT_NUMBER, password: PASSWORD };
const wrongPasswordForm = { credential: STUDENT_EMAIL, password: 'wrong-password-here' };
const unknownEmailForm = {
  credential: 'nobody@rh-sti.edu.ph',
  password: wrongPasswordForm.password,
};
const unknownNumberForm = {
  credential: '2026-99999',
  password: wrongPasswordForm.password,
};

const registrationForm = {
  studentNumber: '2026-00042',
  firstName: 'Maria',
  middleName: null,
  lastName: 'Santos',
  dateOfBirth: '2006-03-14',
  address: 'Purok 4, Brgy. San Roque, Bacolod City',
  contactNumber: '+63 917 555 0142',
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
  repository.addUser(userRow({ id: 'u-student', email: STUDENT_EMAIL, passwordHash: storedHash }));
  repository.addUser(
    userRow({
      id: 'u-disabled',
      email: 'off@rh-sti.edu.ph',
      passwordHash: storedHash,
      role: 'admin',
      isActive: false,
    }),
  );
  // Juan already has a student row, so /me has something to report and the login form has
  // two doors onto the same account.
  const student = studentRow({
    id: 's-1',
    studentNumber: STUDENT_NUMBER,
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

/**
 * Unwraps a sign-in that this file's fixtures are entitled to expect.
 *
 * Every account here is a student, and a student is never asked for a code, so the second branch of
 * `LoginOutcome` is not a possibility these tests can reach - it is the shape an accidental change to the
 * gate would show up as. The administrator cases build their own outcome assertions instead of using this.
 */
function sessionOf(outcome: LoginOutcome) {
  if (outcome.kind !== 'session') {
    throw new Error('Expected a session, got a second-factor challenge.');
  }
  return outcome;
}

describe('sign-in', () => {
  it('issues a bearer token that carries the role and nothing secret', async () => {
    const { session } = sessionOf(await service.login(loginForm, CLIENT));

    expect(session.tokenType).toBe('Bearer');
    expect(session.user).not.toHaveProperty('passwordHash');
    expect(Object.keys(session.user).sort()).toEqual([
      'email',
      'fullName',
      'id',
      'isActive',
      'isMasterAdmin',
      'lastLoginAt',
      'role',
      'totpEnabled',
    ]);
    expect(session.user.isMasterAdmin).toBe(false);

    expect(await verifyAccessToken(session.accessToken)).toEqual({
      subject: 'u-student',
      role: 'student',
      email: STUDENT_EMAIL,
      fullName: 'Test Student',
    });
  });

  it('publishes the persisted Master flag without changing the operational role', async () => {
    repository.addUser(
      userRow({
        id: 'u-master',
        email: 'master@rh-sti.edu.ph',
        passwordHash: storedHash,
        role: 'admin',
        isMasterAdmin: true,
      }),
    );

    const outcome = sessionOf(
      await service.login({ credential: 'master@rh-sti.edu.ph', password: PASSWORD }, CLIENT),
    );

    expect(outcome.session.user).toMatchObject({
      role: 'admin',
      isMasterAdmin: true,
    });
  });

  it.each([
    ['an unknown email', unknownEmailForm],
    ['an unknown student number', unknownNumberForm],
    ['a wrong password', wrongPasswordForm],
  ])('answers identically for %s', async (_label, form) => {
    const error = await expectRejection(() => service.login(form, CLIENT));

    expect(statusOf(error)).toBe(401);
    expect(codeOf(error)).toBe(ERROR_CODES.invalidCredentials);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toBe(INVALID_CREDENTIALS_MESSAGE);
  });

  it('opens the same account through the student-number door as through the email door', async () => {
    const byEmail = sessionOf(await service.login(loginForm, CLIENT));
    const byNumber = sessionOf(await service.login(loginFormByNumber, CLIENT));

    expect(byNumber.session.user).toEqual(byEmail.session.user);
    expect(await verifyAccessToken(byNumber.session.accessToken)).toEqual(
      await verifyAccessToken(byEmail.session.accessToken),
    );
    // Two sign-ins, so two independent rotation families - the number door is not a
    // way to inherit or overwrite the session the address opened.
    expect(repository.liveSessionCount()).toBe(2);
  });

  it('refuses a roster number that has no login behind it', async () => {
    // The state registration leaves in its wake when an administrator has put a student on
    // the roster but nobody has claimed the account: a students row with no student_accounts link.
    repository.students.push(
      studentRow({
        id: 's-unlinked',
        studentNumber: '2026-00007',
        firstName: 'Aling',
        lastName: 'Naku',
      }),
    );

    const error = await expectRejection(() =>
      service.login({ credential: '2026-00007', password: PASSWORD }, CLIENT),
    );

    expect(statusOf(error)).toBe(401);
    expect(codeOf(error)).toBe(ERROR_CODES.invalidCredentials);
    expect((error as AppError).message).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(repository.sessions).toHaveLength(0);
  });

  it('applies the account policy to the number door, not only to the email door', async () => {
    // The disabled admin has no student row at all; give it a linked number so the only
    // thing left that can stop it is `users.is_active`, which is the existing policy.
    const disabled = repository.users.find((user) => user.id === 'u-disabled');
    if (!disabled) throw new Error('The fixture lost the disabled account.');
    const student = studentRow({
      id: 's-disabled',
      studentNumber: '2026-00008',
      firstName: 'Offline',
      lastName: 'Admin',
    });
    repository.students.push(student);
    repository.linkAccount('u-disabled', student);

    const error = await expectRejection(() =>
      service.login({ credential: '2026-00008', password: PASSWORD }, CLIENT),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.accountDisabled);
    expect(repository.sessions).toHaveLength(0);
  });

  it('does not open a session for a disabled account, even with the right password', async () => {
    const error = await expectRejection(() =>
      service.login({ credential: 'off@rh-sti.edu.ph', password: PASSWORD }, CLIENT),
    );

    expect(codeOf(error)).toBe(ERROR_CODES.accountDisabled);
    expect(repository.sessions).toHaveLength(0);
  });
});

describe('refresh rotation', () => {
  it('spends the presented token and hands back exactly one live successor', async () => {
    const first = sessionOf(await service.login(loginForm, CLIENT));

    const second = await service.refresh(first.refreshToken.token, CLIENT);

    expect(second.refreshToken.token).not.toBe(first.refreshToken.token);
    expect(second.refreshToken.familyId).toBe(first.refreshToken.familyId);
    expect(repository.liveSessionCount()).toBe(1);

    const spent = repository.sessions.find((row) => row.tokenHash === first.refreshToken.tokenHash);
    expect(spent?.revokedAt).toBeInstanceOf(Date);
    expect(spent?.replacedById).not.toBeNull();
  });

  it('revokes the entire family when a spent token is presented again', async () => {
    const first = sessionOf(await service.login(loginForm, CLIENT));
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
    const issued = sessionOf(await service.login(loginForm, CLIENT));
    const row = repository.sessions.find((s) => s.tokenHash === issued.refreshToken.tokenHash);
    if (!row) throw new Error('The fake did not record the session.');
    row.expiresAt = new Date(Date.now() - 1000);

    const error = await expectRejection(() => service.refresh(issued.refreshToken.token, CLIENT));

    expect(codeOf(error)).toBe(ERROR_CODES.tokenExpired);
    expect(row.revokedAt).toBeInstanceOf(Date);
  });

  it('loses a rotation race instead of issuing two successors', async () => {
    const issued = sessionOf(await service.login(loginForm, CLIENT));
    repository.simulateConcurrentRotation = true;

    const error = await expectRejection(() => service.refresh(issued.refreshToken.token, CLIENT));

    expect(statusOf(error)).toBe(401);
    expect(repository.liveSessionCount()).toBe(1);
  });

  it('drops a session whose account was disabled in the meantime', async () => {
    const issued = sessionOf(await service.login(loginForm, CLIENT));
    const index = repository.users.findIndex((user) => user.id === 'u-student');
    repository.users[index] = { ...repository.users[index]!, isActive: false };

    const error = await expectRejection(() => service.refresh(issued.refreshToken.token, CLIENT));

    expect(codeOf(error)).toBe(ERROR_CODES.accountDisabled);
    expect(repository.liveSessionCount()).toBe(0);
  });
});

describe('sign-out and password change', () => {
  it('logout ends the lineage it belongs to, not every device the user owns', async () => {
    const laptop = sessionOf(await service.login(loginForm, CLIENT));
    const rotated = await service.refresh(laptop.refreshToken.token, CLIENT);

    const phone = sessionOf(await service.login(loginForm, CLIENT));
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

  it('carries the profile answers onto the roster row it creates', async () => {
    await service.registerStudent(registrationForm, CLIENT);

    const student = repository.students.at(-1);
    expect(student).toMatchObject({
      studentNumber: '2026-00042',
      firstName: 'Maria',
      lastName: 'Santos',
      dateOfBirth: '2006-03-14',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
      contactNumber: '+63 917 555 0142',
      // Whom to call is not one of the answers this form gives, so the row is created with nobody
      // on file. The application writes it, and `PATCH /students/:id/emergency-contact` corrects it.
      emergencyContact: null,
    });
    // Course and year level are not asked at sign-up any more, so a registration leaves them as
    // empty as an import would - the application the student fills in next is what carries them.
    expect(student?.course ?? null).toBeNull();
    expect(student?.yearLevel ?? null).toBeNull();
    // An omitted middle name is absent, not the empty string: the column is nullable and a
    // blank in it would read as though the office had recorded one.
    expect(student?.middleName).toBeNull();
  });

  it('takes the names a student signs up with, and keeps the answers the form does not ask', async () => {
    // The state an import leaves behind - the number, the names as the registrar typed them, a
    // middle name, a course, nothing else. No route produces it, because registration writes the
    // student and the account in one transaction.
    repository.students.push(
      studentRow({
        id: 's-roster',
        studentNumber: '2026-00042',
        firstName: 'Nena',
        middleName: 'Villanueva',
        lastName: 'Bactol',
        course: 'BS Hospitality Management',
      }),
    );

    await service.registerStudent(registrationForm, CLIENT);

    const rows = repository.students.filter((row) => row.studentNumber === '2026-00042');
    // One row, not a second one for the same number, and the account is attached to it.
    expect(rows).toHaveLength(1);
    expect(repository.accountStatusFor('s-roster')).toBe('pending');

    // The names the student typed are the names the profile page has to show, so they overwrite
    // whatever the office keyed in; every column the form leaves blank keeps the recorded answer -
    // the middle name it never offered, and the course the registrar is the authority on. Year
    // level and the emergency contact are the other exceptions: sign-up stopped asking about both,
    // so those blanks are left for the application to fill.
    expect(rows[0]).toMatchObject({
      id: 's-roster',
      firstName: 'Maria',
      lastName: 'Santos',
      middleName: 'Villanueva',
      course: 'BS Hospitality Management',
      dateOfBirth: '2006-03-14',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
      contactNumber: '+63 917 555 0142',
      emergencyContact: null,
    });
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
