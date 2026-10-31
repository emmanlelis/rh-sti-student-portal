import type { Knex } from 'knex';
import type { SexValue, StudentAccountStatus } from '@rh-sti/shared';

/**
 * Data access for student records and their linked logins.
 *
 * The interface exists so the auth and authorization layers can be unit tested with
 * an in-memory fake; PostgreSQL is not available on every machine that runs the test
 * suite, and an ownership check that can only be proven against a live database is
 * not proven at all.
 */

export type StudentRow = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly gradeLevel: string | null;
  readonly yearLevel: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
  readonly schoolEmail: string | null;
  readonly dateOfBirth: string | null;
  readonly sex: SexValue | null;
  readonly createdAt: Date;
};

export type StudentAccountRow = {
  readonly id: string;
  readonly userId: string;
  readonly studentId: string;
  readonly status: StudentAccountStatus;
  readonly verifiedBy: string | null;
  readonly verifiedAt: Date | null;
};

export type NewStudentInput = {
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName?: string | null;
  readonly lastName: string;
  readonly course?: string | null;
  readonly gradeLevel?: string | null;
  readonly yearLevel?: string | null;
  readonly address?: string | null;
  readonly contactNumber?: string | null;
  readonly schoolEmail?: string | null;
  readonly dateOfBirth?: string | null;
  readonly sex?: SexValue | null;
};

export type StudentListFilter = {
  readonly search?: string;
  readonly limit: number;
  readonly offset: number;
};

export type StudentListResult = {
  readonly items: readonly StudentRow[];
  readonly total: number;
};

export interface StudentsRepository {
  findById(studentId: string): Promise<StudentRow | null>;
  findByNumber(studentNumber: string): Promise<StudentRow | null>;
  create(input: NewStudentInput): Promise<StudentRow>;
  list(filter: StudentListFilter): Promise<StudentListResult>;
  accountByUserId(userId: string): Promise<StudentAccountRow | null>;
  accountByStudentId(studentId: string): Promise<StudentAccountRow | null>;
  createAccount(userId: string, studentId: string): Promise<StudentAccountRow>;
  setAccountStatus(
    accountId: string,
    status: StudentAccountStatus,
    verifiedBy: string | null,
  ): Promise<StudentAccountRow | null>;
}

type StudentDbRow = {
  id: string;
  student_number: string;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  course: string | null;
  grade_level: string | null;
  year_level: string | null;
  address: string | null;
  contact_number: string | null;
  school_email: string | null;
  date_of_birth: string | Date | null;
  sex: string | null;
  created_at: Date;
};

type AccountDbRow = {
  id: string;
  user_id: string;
  student_id: string;
  status: string;
  verified_by: string | null;
  verified_at: Date | null;
};

function toStudent(row: StudentDbRow): StudentRow {
  return {
    id: row.id,
    studentNumber: row.student_number,
    firstName: row.first_name,
    middleName: row.middle_name,
    lastName: row.last_name,
    course: row.course,
    gradeLevel: row.grade_level,
    yearLevel: row.year_level,
    address: row.address,
    contactNumber: row.contact_number,
    schoolEmail: row.school_email,
    dateOfBirth:
      row.date_of_birth === null
        ? null
        : row.date_of_birth instanceof Date
          ? row.date_of_birth.toISOString().slice(0, 10)
          : String(row.date_of_birth),
    sex: (row.sex as SexValue | null) ?? null,
    createdAt: row.created_at,
  };
}

function toAccount(row: AccountDbRow): StudentAccountRow {
  return {
    id: row.id,
    userId: row.user_id,
    studentId: row.student_id,
    status: row.status as StudentAccountStatus,
    verifiedBy: row.verified_by,
    verifiedAt: row.verified_at,
  };
}

export function createStudentsRepository(db: Knex): StudentsRepository {
  const students = () => db('students').whereNull('deleted_at');

  return {
    async findById(studentId) {
      const row = await students().where({ id: studentId }).first<StudentDbRow>();
      return row ? toStudent(row) : null;
    },

    async findByNumber(studentNumber) {
      const row = await students().where({ student_number: studentNumber }).first<StudentDbRow>();
      return row ? toStudent(row) : null;
    },

    async create(input) {
      const row = await db('students')
        .insert({
          student_number: input.studentNumber,
          first_name: input.firstName,
          middle_name: input.middleName ?? null,
          last_name: input.lastName,
          course: input.course ?? null,
          grade_level: input.gradeLevel ?? null,
          year_level: input.yearLevel ?? null,
          address: input.address ?? null,
          contact_number: input.contactNumber ?? null,
          school_email: input.schoolEmail ?? null,
          date_of_birth: input.dateOfBirth ?? null,
          sex: input.sex ?? null,
        })
        .returning('*')
        .then((result) => (Array.isArray(result) ? result[0] : result) as StudentDbRow);

      return toStudent(row);
    },

    async list({ search, limit, offset }) {
      const query = students();

      if (search) {
        // ILIKE with escaped wildcards: a search box is not a way to probe for
        // rows containing a literal percent sign.
        const pattern = `%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
        void query.where(function buildSearch(this: Knex.QueryBuilder) {
          void this.where('student_number', 'ILIKE', pattern)
            .orWhereRaw("btrim(first_name || ' ' || last_name) ILIKE ?", [pattern])
            .orWhere('school_email', 'ILIKE', pattern);
        });
      }

      const [rows, countResult] = await Promise.all([
        query.clone().orderBy('student_number').limit(limit).offset(offset) as Promise<
          StudentDbRow[]
        >,
        students().count('id as count').first<{ count: string | number }>(),
      ]);

      return {
        items: rows.map(toStudent),
        total: Number(countResult?.count ?? 0),
      };
    },

    async accountByUserId(userId) {
      const row = await db('student_accounts').where({ user_id: userId }).first<AccountDbRow>();
      return row ? toAccount(row) : null;
    },

    async accountByStudentId(studentId) {
      const row = await db('student_accounts')
        .where({ student_id: studentId })
        .first<AccountDbRow>();
      return row ? toAccount(row) : null;
    },

    async createAccount(userId, studentId) {
      const row = await db('student_accounts')
        .insert({ user_id: userId, student_id: studentId, status: 'pending' })
        .returning('*')
        .then((result) => (Array.isArray(result) ? result[0] : result) as AccountDbRow);

      return toAccount(row);
    },

    async setAccountStatus(accountId, status, verifiedBy) {
      const row = await db('student_accounts')
        .update({
          status,
          verified_by: status === 'verified' ? verifiedBy : null,
          verified_at: status === 'verified' ? db.fn.now() : null,
        })
        .where({ id: accountId })
        .returning('*')
        .then((result) => (Array.isArray(result) ? result[0] : result) as AccountDbRow | undefined);

      return row ? toAccount(row) : null;
    },
  };
}
