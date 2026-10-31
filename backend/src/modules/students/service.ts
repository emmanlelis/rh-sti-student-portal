import type { SexValue, StudentAccountStatus } from '@rh-sti/shared';

import { NotFoundError } from '../../http/errors.js';
import { logger } from '../../config/logger.js';
import type { StudentAccountRow, StudentRow, StudentsRepository } from './repository.js';
import type { StudentListQuery } from './schemas.js';

/**
 * Reading the roster and confirming that a self-registered account really belongs to
 * the student number it claims.
 *
 * Nobody creates student records here. Manual registration and editing arrive with
 * Phase 2's record-management screens; this surface exists so an administrator can
 * find a pending account and verify it, which is the gate every later phase depends on.
 */

export type StudentSummary = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly gradeLevel: string | null;
  readonly yearLevel: string | null;
};

/** The full record: only ever returned to its own student or to an administrator. */
export type StudentRecord = StudentSummary & {
  readonly address: string | null;
  readonly contactNumber: string | null;
  readonly schoolEmail: string | null;
  readonly dateOfBirth: string | null;
  readonly sex: SexValue | null;
  readonly createdAt: Date;
  readonly account: StudentAccountView | null;
};

export type StudentAccountView = {
  readonly id: string;
  readonly status: StudentAccountStatus;
  readonly verifiedAt: Date | null;
};

export type StudentListResult = {
  readonly items: readonly StudentSummary[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

export type StudentsService = {
  list(query: StudentListQuery): Promise<StudentListResult>;
  record(studentId: string): Promise<StudentRecord>;
  studentIdOfUser(userId: string): Promise<string | null>;
  setAccountStatus(
    studentId: string,
    status: StudentAccountStatus,
    administratorId: string,
  ): Promise<StudentRecord>;
};

function toSummary(row: StudentRow): StudentSummary {
  return {
    id: row.id,
    studentNumber: row.studentNumber,
    firstName: row.firstName,
    middleName: row.middleName,
    lastName: row.lastName,
    course: row.course,
    gradeLevel: row.gradeLevel,
    yearLevel: row.yearLevel,
  };
}

function toAccountView(account: StudentAccountRow | null): StudentAccountView | null {
  if (!account) return null;
  return { id: account.id, status: account.status, verifiedAt: account.verifiedAt };
}

export function createStudentsService(repository: StudentsRepository): StudentsService {
  async function recordOrThrow(studentId: string): Promise<StudentRecord> {
    const row = await repository.findById(studentId);
    if (!row) throw new NotFoundError('Student');

    const account = await repository.accountByStudentId(studentId);

    return {
      ...toSummary(row),
      address: row.address,
      contactNumber: row.contactNumber,
      schoolEmail: row.schoolEmail,
      dateOfBirth: row.dateOfBirth,
      sex: row.sex,
      createdAt: row.createdAt,
      account: toAccountView(account),
    };
  }

  return {
    async list(query) {
      const offset = (query.page - 1) * query.perPage;
      const { items, total } = await repository.list({
        search: query.search,
        limit: query.perPage,
        offset,
      });

      return {
        items: items.map(toSummary),
        page: query.page,
        perPage: query.perPage,
        total,
        totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
      };
    },

    record: recordOrThrow,

    async studentIdOfUser(userId) {
      const account = await repository.accountByUserId(userId);
      return account?.studentId ?? null;
    },

    async setAccountStatus(studentId, status, administratorId) {
      const account = await repository.accountByStudentId(studentId);
      if (!account) throw new NotFoundError('Student account');

      // The Phase 6 audit table becomes the system of record for this; the log line is
      // what makes the action traceable until then.
      logger.info(
        {
          action: 'student_account.status',
          studentId,
          accountId: account.id,
          from: account.status,
          to: status,
          administratorId,
        },
        'Student account status changed.',
      );

      await repository.setAccountStatus(account.id, status, administratorId);
      return recordOrThrow(studentId);
    },
  };
}
