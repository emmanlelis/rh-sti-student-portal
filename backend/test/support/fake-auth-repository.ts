import { randomUUID } from 'node:crypto';
import type { StudentAccountStatus } from '@rh-sti/shared';

import {
  AuthConflictError,
  SessionAlreadySpentError,
  type AuthRepository,
  type NewSessionInput,
  type RefreshTokenRow,
  type RegisterStudentInput,
  type RegisterStudentResult,
} from '../../src/modules/auth/repository.js';
import type {
  StudentAccountRow,
  StudentRow,
  StudentsRepository,
} from '../../src/modules/students/repository.js';
import type { UserRow } from '../../src/modules/users/repository.js';

/**
 * In-memory stand-in for the identity tables.
 *
 * The rotation rules are the reason this exists. Reuse detection, "one live token per
 * family position" and "revoking a family kills that lineage" are behaviours of the
 * service, not of SQL, and they cannot be proven against a database that most
 * development machines here do not have. The fake enforces the same uniqueness the
 * migration declares, so a service that passes here has a real chance of passing there.
 */

/** Mutable on purpose: tests rewind expiry and inspect revocation in place. */
export type FakeSession = {
  id: string;
  userId: string;
  familyId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  replacedById: string | null;
};

function toRow(session: FakeSession): RefreshTokenRow {
  return {
    id: session.id,
    userId: session.userId,
    familyId: session.familyId,
    expiresAt: session.expiresAt,
    revokedAt: session.revokedAt,
  };
}

function newAccount(
  userId: string,
  student: StudentRow,
  status: StudentAccountStatus = 'pending',
): StudentAccountRow {
  return {
    id: randomUUID(),
    userId,
    studentId: student.id,
    status,
    verifiedBy: null,
    verifiedAt: null,
  };
}

export class FakeAuthRepository implements AuthRepository {
  readonly users: UserRow[] = [];
  readonly students: StudentRow[] = [];
  readonly accounts: StudentAccountRow[] = [];
  readonly sessions: FakeSession[] = [];

  /** Recorded so a test can assert the service asked for the write, not only its effect. */
  readonly passwordUpdates: { userId: string; passwordHash: string }[] = [];
  readonly loginTimes: Record<string, Date> = {};

  /** Test hook: make the next rotation lose the race against a concurrent request. */
  simulateConcurrentRotation = false;

  addUser(user: UserRow): UserRow {
    this.users.push(user);
    return user;
  }

  /** Attaches an existing student row to an existing login, as registration would. */
  linkAccount(
    userId: string,
    student: StudentRow,
    status: StudentAccountRow['status'] = 'pending',
  ): StudentAccountRow {
    const account = newAccount(userId, student, status);
    this.accounts.push(account);
    return account;
  }

  liveSessionCount(userId = ''): number {
    return this.sessions.filter(
      (session) => !session.revokedAt && (userId === '' || session.userId === userId),
    ).length;
  }

  /**
   * The same arrays seen through the students repository, so one fixture can stand up
   * an entire app. Writes are not transactional here; no test in this file depends on
   * a rollback, and the fake says so rather than pretending to be PostgreSQL.
   */
  asStudentsRepository(): StudentsRepository {
    // Both views read and write these exact arrays, so a row created through one is
    // visible through the other.
    const { students, accounts } = this;

    return {
      async findById(studentId) {
        return students.find((student) => student.id === studentId) ?? null;
      },
      async findByNumber(studentNumber) {
        return students.find((student) => student.studentNumber === studentNumber) ?? null;
      },
      async create(input) {
        const student = studentRow({
          id: randomUUID(),
          studentNumber: input.studentNumber,
          firstName: input.firstName,
          lastName: input.lastName,
          middleName: input.middleName ?? null,
        });
        students.push(student);
        return student;
      },
      async list({ search, limit, offset }) {
        const all = [...students].sort((a, b) => a.studentNumber.localeCompare(b.studentNumber));
        const filtered = search
          ? all.filter(
              (student) =>
                student.studentNumber.includes(search) ||
                `${student.firstName} ${student.lastName}`.includes(search),
            )
          : all;

        return {
          items: filtered.slice(offset, offset + limit),
          total: filtered.length,
        };
      },
      async accountByUserId(userId) {
        return accounts.find((account) => account.userId === userId) ?? null;
      },
      async accountByStudentId(studentId) {
        return accounts.find((account) => account.studentId === studentId) ?? null;
      },
      async createAccount(userId, studentId) {
        const student = students.find((row) => row.id === studentId);
        if (!student) throw new Error('The fake has no such student row.');

        const account = newAccount(userId, student);
        accounts.push(account);
        return account;
      },
      async setAccountStatus(accountId, status, verifiedBy) {
        const index = accounts.findIndex((row) => row.id === accountId);
        if (index === -1) return null;

        // Same coherence rule the migration's CHECK enforces: only a verification
        // carries a who-and-when, everything else erases them.
        const updated: StudentAccountRow = {
          ...accounts[index]!,
          status,
          verifiedBy: status === 'verified' ? verifiedBy : null,
          verifiedAt: status === 'verified' ? new Date() : null,
        };
        accounts[index] = updated;
        return updated;
      },
    };
  }

  async findUserByEmail(email: string): Promise<UserRow | null> {
    const needle = email.toLowerCase();
    return this.users.find((user) => user.email === needle) ?? null;
  }

  async findUserById(userId: string): Promise<UserRow | null> {
    return this.users.find((user) => user.id === userId) ?? null;
  }

  async findStudentByUserId(userId: string): Promise<StudentRow | null> {
    const account = await this.findAccountByUserId(userId);
    if (!account) return null;
    return this.students.find((student) => student.id === account.studentId) ?? null;
  }

  async findAccountByUserId(userId: string): Promise<StudentAccountRow | null> {
    return this.accounts.find((account) => account.userId === userId) ?? null;
  }

  async registerStudent(input: RegisterStudentInput): Promise<RegisterStudentResult> {
    const email = input.email.toLowerCase();
    if (this.users.some((user) => user.email === email)) {
      throw new AuthConflictError('email');
    }

    const existing = this.students.find((row) => row.studentNumber === input.student.studentNumber);
    if (existing && this.accounts.some((account) => account.studentId === existing.id)) {
      throw new AuthConflictError('studentNumber');
    }

    let student: StudentRow;
    if (existing) {
      student = existing;
    } else {
      student = studentRow({
        id: randomUUID(),
        studentNumber: input.student.studentNumber,
        firstName: input.student.firstName,
        lastName: input.student.lastName,
        middleName: input.student.middleName,
      });
      this.students.push(student);
    }

    const user = this.addUser({
      id: randomUUID(),
      email,
      passwordHash: input.passwordHash,
      role: 'student',
      fullName: input.fullName,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date(),
    });

    const account = this.linkAccount(user.id, student);
    return { user, student, account };
  }

  async setPasswordHash(userId: string, passwordHash: string): Promise<void> {
    this.passwordUpdates.push({ userId, passwordHash });
    const index = this.users.findIndex((user) => user.id === userId);
    if (index !== -1) this.users[index] = { ...this.users[index]!, passwordHash };
  }

  async recordSuccessfulLogin(userId: string): Promise<void> {
    this.loginTimes[userId] = new Date();
  }

  async insertSession(input: NewSessionInput): Promise<void> {
    this.sessions.push({
      id: randomUUID(),
      userId: input.userId,
      familyId: input.familyId,
      expiresAt: input.expiresAt,
      revokedAt: null,
      tokenHash: input.tokenHash,
      replacedById: null,
    });
  }

  async rotateSession(previousSessionId: string, input: NewSessionInput): Promise<void> {
    const previous = this.sessions.find((session) => session.id === previousSessionId);

    // Mirrors the real transaction: the UPDATE is guarded by `revoked_at IS NULL`, so a
    // token that is already spent - or a caller that lost the race - issues nothing.
    if (!previous || previous.revokedAt || this.simulateConcurrentRotation) {
      throw new SessionAlreadySpentError();
    }

    const next: FakeSession = {
      id: randomUUID(),
      userId: input.userId,
      familyId: input.familyId,
      expiresAt: input.expiresAt,
      revokedAt: null,
      tokenHash: input.tokenHash,
      replacedById: null,
    };

    this.sessions.push(next);
    previous.revokedAt = new Date();
    previous.replacedById = next.id;
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RefreshTokenRow | null> {
    const found = this.sessions.find((session) => session.tokenHash === tokenHash);
    return found ? toRow(found) : null;
  }

  async revokeSession(sessionId: string): Promise<void> {
    const session = this.sessions.find((row) => row.id === sessionId);
    if (session && !session.revokedAt) session.revokedAt = new Date();
  }

  async revokeSessionFamily(familyId: string): Promise<number> {
    return revokeAll(this.sessions.filter((session) => session.familyId === familyId));
  }

  async revokeAllSessions(userId: string): Promise<number> {
    return revokeAll(this.sessions.filter((session) => session.userId === userId));
  }
}

function revokeAll(sessions: readonly FakeSession[]): number {
  let count = 0;
  for (const session of sessions) {
    if (!session.revokedAt) {
      session.revokedAt = new Date();
      count += 1;
    }
  }
  return count;
}

export function userRow(overrides: Partial<UserRow> & { id: string; email: string }): UserRow {
  return {
    // Real argon2 digests are produced by the tests that care about verification; the
    // placeholder only has to be non-blank for the rows nobody logs into.
    passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$placeholder',
    role: 'student',
    fullName: 'Test Student',
    isActive: true,
    lastLoginAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

export function studentRow(
  overrides: Partial<StudentRow> & {
    id: string;
    studentNumber: string;
    firstName: string;
    lastName: string;
  },
): StudentRow {
  return {
    middleName: null,
    course: null,
    gradeLevel: null,
    yearLevel: null,
    address: null,
    contactNumber: null,
    schoolEmail: null,
    dateOfBirth: null,
    sex: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}
