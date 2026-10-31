import type { Knex } from 'knex';
import type { ApplicationStatus, ApplicationType } from '@rh-sti/shared';

/**
 * Data access for ID applications.
 *
 * The interface exists for the same reason the auth one does: the ownership and
 * readiness rules have to be provable on a machine without PostgreSQL, so the service is
 * written against this shape and the tests hand it an in-memory fake.
 */

export type ApplicationRow = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly studentId: string;
  readonly type: ApplicationType;
  readonly status: ApplicationStatus;
  readonly fullName: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
  readonly schoolEmail: string | null;
  readonly submittedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

export type NewApplicationInput = {
  readonly studentId: string;
  readonly fullName: string;
  readonly course?: string | null;
  readonly yearLevel?: string | null;
  readonly address?: string | null;
  readonly contactNumber?: string | null;
  readonly schoolEmail?: string | null;
};

/** Only the snapshot fields a student may still correct. */
export type ApplicationInformationPatch = {
  readonly course?: string | null;
  readonly yearLevel?: string | null;
  readonly address?: string | null;
  readonly contactNumber?: string | null;
  readonly schoolEmail?: string | null;
};

export type ApplicationListFilter = {
  readonly studentId?: string;
  readonly limit: number;
  readonly offset: number;
};

export type ApplicationListResult = {
  readonly items: readonly ApplicationRow[];
  readonly total: number;
};

export interface ApplicationsRepository {
  findById(applicationId: string): Promise<ApplicationRow | null>;
  /** A draft the student can still work on: `draft` now, `needs_correction` after a send-back. */
  findEditableByStudent(studentId: string): Promise<ApplicationRow | null>;
  list(filter: ApplicationListFilter): Promise<ApplicationListResult>;
  create(input: NewApplicationInput): Promise<ApplicationRow>;
  updateInformation(
    applicationId: string,
    patch: ApplicationInformationPatch,
  ): Promise<ApplicationRow | null>;
  /**
   * Draft or needs_correction -> submitted, in one guarded statement. The status
   * predicate is what makes a double-click on "Submit" harmless: the second request
   * updates zero rows instead of stamping a second submission time.
   */
  markSubmitted(applicationId: string): Promise<ApplicationRow | null>;
}

type ApplicationDbRow = {
  id: string;
  application_number: string;
  student_id: string;
  type: string;
  status: string;
  full_name: string;
  course: string | null;
  year_level: string | null;
  address: string | null;
  contact_number: string | null;
  school_email: string | null;
  submitted_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

function toApplication(row: ApplicationDbRow): ApplicationRow {
  return {
    id: row.id,
    applicationNumber: row.application_number,
    studentId: row.student_id,
    type: row.type as ApplicationType,
    status: row.status as ApplicationStatus,
    fullName: row.full_name,
    course: row.course,
    yearLevel: row.year_level,
    address: row.address,
    contactNumber: row.contact_number,
    schoolEmail: row.school_email,
    submittedAt: row.submitted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The statuses a student may still change themselves (requirements section 3). */
const EDITABLE_STATUSES = ['draft', 'needs_correction'] as const;

export function createApplicationsRepository(db: Knex): ApplicationsRepository {
  const applications = () => db('id_applications');

  return {
    async findById(applicationId) {
      const row = await applications().where({ id: applicationId }).first<ApplicationDbRow>();
      return row ? toApplication(row) : null;
    },

    async findEditableByStudent(studentId) {
      const row = await applications()
        .where({ student_id: studentId })
        .whereIn('status', [...EDITABLE_STATUSES])
        .orderBy('created_at', 'desc')
        .first<ApplicationDbRow>();
      return row ? toApplication(row) : null;
    },

    async list({ studentId, limit, offset }) {
      const query = applications();
      if (studentId) void query.where({ student_id: studentId });

      const [rows, countResult] = await Promise.all([
        query.clone().orderBy('created_at', 'desc').limit(limit).offset(offset) as Promise<
          ApplicationDbRow[]
        >,
        (studentId ? applications().where({ student_id: studentId }) : applications())
          .count('id as count')
          .first<{ count: string | number }>(),
      ]);

      return { items: rows.map(toApplication), total: Number(countResult?.count ?? 0) };
    },

    async create(input) {
      // Only the columns the caller controls. `application_number`, `status` and the
      // timestamps are left to their defaults so the sequence and the state machine
      // cannot be steered from a request body.
      const row = await applications()
        .insert({
          student_id: input.studentId,
          full_name: input.fullName,
          course: input.course ?? null,
          year_level: input.yearLevel ?? null,
          address: input.address ?? null,
          contact_number: input.contactNumber ?? null,
          school_email: input.schoolEmail ?? null,
        })
        .returning('*')
        .then(
          (result) => (Array.isArray(result) ? result[0] : result) as ApplicationDbRow | undefined,
        );

      if (!row) throw new Error('Application insert returned no row.');
      return toApplication(row);
    },

    async updateInformation(applicationId, patch) {
      const row = await applications()
        .update({
          ...(patch.course === undefined ? {} : { course: patch.course }),
          ...(patch.yearLevel === undefined ? {} : { year_level: patch.yearLevel }),
          ...(patch.address === undefined ? {} : { address: patch.address }),
          ...(patch.contactNumber === undefined ? {} : { contact_number: patch.contactNumber }),
          ...(patch.schoolEmail === undefined ? {} : { school_email: patch.schoolEmail }),
        })
        .where({ id: applicationId })
        .whereIn('status', [...EDITABLE_STATUSES])
        .returning('*')
        .then(
          (result) => (Array.isArray(result) ? result[0] : result) as ApplicationDbRow | undefined,
        );

      return row ? toApplication(row) : null;
    },

    async markSubmitted(applicationId) {
      const row = await applications()
        .update({ status: 'submitted', submitted_at: db.fn.now() })
        .where({ id: applicationId })
        .whereIn('status', [...EDITABLE_STATUSES])
        .returning('*')
        .then(
          (result) => (Array.isArray(result) ? result[0] : result) as ApplicationDbRow | undefined,
        );

      return row ? toApplication(row) : null;
    },
  };
}
