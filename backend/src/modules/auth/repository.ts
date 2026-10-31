import type { Knex } from 'knex';
import type { UserRole } from '@rh-sti/shared';

import {
  createStudentsRepository,
  type NewStudentInput,
  type StudentAccountRow,
  type StudentRow,
} from '../students/repository.js';
import { createUsersRepository, isUniqueViolation, type UserRow } from '../users/repository.js';

/**
 * The single place that knows how an account, a login and a student row are written
 * together.
 *
 * Registering is a three-table write with two ways to collide, so it runs in one
 * transaction and translates PostgreSQL's terse 23505 into the codes the client
 * switches on. Nothing above this layer is allowed to see a raw database error.
 */

export type RegisterStudentInput = {
  readonly email: string;
  readonly passwordHash: string;
  readonly fullName: string;
  readonly student: NewStudentInput;
};

export type RegisterStudentResult = {
  readonly user: UserRow;
  readonly student: StudentRow;
  readonly account: StudentAccountRow;
};

export type RefreshTokenRow = {
  readonly id: string;
  readonly userId: string;
  readonly familyId: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
};

export type NewSessionInput = {
  readonly userId: string;
  readonly tokenHash: string;
  readonly familyId: string;
  readonly expiresAt: Date;
  readonly userAgent: string | null;
  readonly ipAddress: string | null;
};

export interface AuthRepository {
  findUserByEmail(email: string): Promise<UserRow | null>;
  findUserById(userId: string): Promise<UserRow | null>;
  findStudentByUserId(userId: string): Promise<StudentRow | null>;
  findAccountByUserId(userId: string): Promise<StudentAccountRow | null>;
  registerStudent(input: RegisterStudentInput): Promise<RegisterStudentResult>;
  setPasswordHash(userId: string, passwordHash: string): Promise<void>;
  recordSuccessfulLogin(userId: string): Promise<void>;
  insertSession(input: NewSessionInput): Promise<void>;
  rotateSession(previousSessionId: string, input: NewSessionInput): Promise<void>;
  findSessionByTokenHash(tokenHash: string): Promise<RefreshTokenRow | null>;
  revokeSession(sessionId: string): Promise<void>;
  revokeSessionFamily(familyId: string): Promise<number>;
  revokeAllSessions(userId: string): Promise<number>;
}

type SessionDbRow = {
  id: string;
  user_id: string;
  family_id: string;
  expires_at: Date;
  revoked_at: Date | null;
};

function toSession(row: SessionDbRow): RefreshTokenRow {
  return {
    id: row.id,
    userId: row.user_id,
    familyId: row.family_id,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

/**
 * `refresh_tokens.ip_address` is a real `inet` column, so an Express proxy header that
 * did not survive parsing would abort the insert. Dropping an unparseable value is
 * correct: the column is forensic context, never an authorization input.
 */
function toInetColumn(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) return trimmed;
  if (/^[0-9A-Fa-f:]+$/.test(trimmed) && trimmed.includes(':')) return trimmed;
  return null;
}

function sessionValues(input: NewSessionInput) {
  return {
    user_id: input.userId,
    token_hash: input.tokenHash,
    family_id: input.familyId,
    expires_at: input.expiresAt,
    user_agent: input.userAgent ? input.userAgent.slice(0, 512) : null,
    ip_address: toInetColumn(input.ipAddress),
  };
}

export function createAuthRepository(db: Knex): AuthRepository {
  const users = createUsersRepository(db);
  const students = createStudentsRepository(db);

  return {
    findUserByEmail: (email) => users.findByEmail(email),
    findUserById: (userId) => users.findById(userId),

    async findStudentByUserId(userId) {
      const account = await students.accountByUserId(userId);
      if (!account) return null;
      return students.findById(account.studentId);
    },

    findAccountByUserId(userId) {
      return students.accountByUserId(userId);
    },

    async registerStudent(input) {
      return db.transaction(async (trx) => {
        const trxStudents = createStudentsRepository(trx);
        const trxUsers = createUsersRepository(trx);

        // Reuse the academic record an admin already registered; otherwise create it.
        let student = await trxStudents.findByNumber(input.student.studentNumber);
        if (!student) {
          student = await trxStudents.create(input.student);
        }

        let user: UserRow;
        try {
          user = await trxUsers.insert({
            email: input.email,
            passwordHash: input.passwordHash,
            role: 'student' satisfies UserRole,
            fullName: input.fullName,
          });
        } catch (error) {
          if (isUniqueViolation(error, 'users_email_unique')) {
            throw new AuthConflictError('email');
          }
          if (isUniqueViolation(error, 'students_number_unique')) {
            throw new AuthConflictError('studentNumber');
          }
          throw error;
        }

        try {
          const account = await trxStudents.createAccount(user.id, student.id);
          return { user, student, account };
        } catch (error) {
          if (error instanceof AuthConflictError) throw error;
          if (
            isUniqueViolation(error, 'student_accounts_student_unique') ||
            isUniqueViolation(error, 'student_accounts_user_unique')
          ) {
            throw new AuthConflictError('studentNumber');
          }
          throw error;
        }
      });
    },

    setPasswordHash: (userId, passwordHash) => users.setPasswordHash(userId, passwordHash),
    recordSuccessfulLogin: (userId) => users.recordSuccessfulLogin(userId),

    async insertSession(input) {
      await db('refresh_tokens').insert(sessionValues(input));
    },

    async rotateSession(previousSessionId, input) {
      await db.transaction(async (trx) => {
        const inserted = await trx('refresh_tokens')
          .insert(sessionValues(input))
          .returning('id')
          .then(
            (result) => (Array.isArray(result) ? result[0] : result) as { id: string } | string,
          );

        // PostgreSQL returns a bare column list, so normalise before reading `id`.
        const nextSessionId = typeof inserted === 'string' ? inserted : inserted.id;

        const replaced = await trx('refresh_tokens')
          .update({ revoked_at: trx.fn.now(), replaced_by_id: nextSessionId })
          .where({ id: previousSessionId })
          .whereNull('revoked_at');

        if (replaced !== 1) {
          // Somebody spent this token between the lookup and here. Rolling back keeps
          // the new row unissued, which is the only safe answer to a concurrent replay.
          throw new SessionAlreadySpentError();
        }
      });
    },

    async findSessionByTokenHash(tokenHash) {
      const row = await db('refresh_tokens').where({ token_hash: tokenHash }).first<SessionDbRow>();
      return row ? toSession(row) : null;
    },

    async revokeSession(sessionId) {
      await db('refresh_tokens')
        .update({ revoked_at: db.fn.now() })
        .where({ id: sessionId })
        .whereNull('revoked_at');
    },

    async revokeSessionFamily(familyId) {
      return db('refresh_tokens')
        .where({ family_id: familyId })
        .whereNull('revoked_at')
        .update({ revoked_at: db.fn.now() });
    },

    async revokeAllSessions(userId) {
      return db('refresh_tokens')
        .where({ user_id: userId })
        .whereNull('revoked_at')
        .update({ revoked_at: db.fn.now() });
    },
  };
}

/**
 * A registration collided with something that already exists. `field` is what the
 * route maps to a code, and is deliberately the only thing revealed — a taken student
 * number is a fact about the roster, so the message wording is chosen at the edge
 * that knows whether the caller is an administrator.
 */
export class AuthConflictError extends Error {
  readonly field: 'email' | 'studentNumber';

  constructor(field: 'email' | 'studentNumber') {
    super(`Registration conflicts on ${field}.`);
    this.name = 'AuthConflictError';
    this.field = field;
  }
}

/**
 * The refresh token being rotated was already spent by a concurrent request. The
 * rotation transaction rolls back, so no second successor is issued and the caller is
 * sent to the reuse path.
 */
export class SessionAlreadySpentError extends Error {
  constructor() {
    super('Refresh token was already rotated by a concurrent request.');
    this.name = 'SessionAlreadySpentError';
  }
}
