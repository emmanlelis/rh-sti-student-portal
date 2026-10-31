import type { StudentAccountStatus, UserRole } from '@rh-sti/shared';

import { accessTokenTtlSeconds } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { ERROR_CODES, conflict, unauthorized } from '../../http/errors.js';
import { signAccessToken, type Principal } from './access-token.js';
import { burnPasswordVerificationTime, hashPassword, verifyPassword } from './password.js';
import {
  hashRefreshToken,
  issueRefreshToken,
  issueRefreshTokenInFamily,
  type IssuedRefreshToken,
} from './refresh-token.js';
import { AuthConflictError, SessionAlreadySpentError, type AuthRepository } from './repository.js';
import type { ChangePasswordForm, LoginForm, RegisterStudentForm } from './schemas.js';
import type { StudentRow } from '../students/repository.js';
import type { UserRow } from '../users/repository.js';

/**
 * Authentication use cases: register, log in, rotate, log out, who-am-I, change password.
 *
 * Two rules shape everything below.
 *
 * 1. A failed login is always the same answer. Missing account, wrong password and
 *    disabled account all return INVALID_CREDENTIALS, and the missing-account path
 *    spends a real argon2 verification so the response time does not whisper which
 *    one it was (requirement 17: never expose authentication information).
 * 2. A refresh token is single-use. Presenting one that was already spent is treated
 *    as theft, not as a bug: the whole rotation family is revoked and the client is
 *    forced back to a password.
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

export type AuthService = {
  registerStudent(form: RegisterStudentForm, client: SessionClient): Promise<NewSession>;
  login(form: LoginForm, client: SessionClient): Promise<NewSession>;
  refresh(rawToken: string | null, client: SessionClient): Promise<NewSession>;
  logout(rawToken: string | null): Promise<void>;
  currentUser(userId: string): Promise<CurrentUser>;
  changePassword(userId: string, form: ChangePasswordForm): Promise<{ revokedSessions: number }>;
};

function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    isActive: user.isActive,
    lastLoginAt: user.lastLoginAt,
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

export const INVALID_CREDENTIALS_MESSAGE = 'Email or password is incorrect.';

const REUSED_TOKEN_MESSAGE = 'This session is no longer valid. Sign in again.';

export function createAuthService(deps: { repository: AuthRepository }): AuthService {
  const { repository } = deps;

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

      // The account starts pending, so registration returns a working session: the
      // student can see their status and an administrator can verify them, but no
      // application can be submitted until Phase 3 checks this status.
      logger.info(
        { userId: result.user.id, accountId: result.account.id, status: result.account.status },
        'Student account registered.',
      );

      return startSession(result.user, issueRefreshToken(), client);
    },

    async login(form, client) {
      const user = await repository.findUserByEmail(form.email);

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

      await repository.recordSuccessfulLogin(user.id);
      return startSession(user, issueRefreshToken(), client);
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
  };
}
