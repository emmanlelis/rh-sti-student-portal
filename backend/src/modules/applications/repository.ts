import type { Knex } from 'knex';
import type {
  ApplicationStatus,
  ApplicationType,
  ReviewItemKey,
  ReviewStatus,
  UserRole,
} from '@rh-sti/shared';

import { appendStatusHistory, type StatusHistoryWrite } from '../review/history.js';

/** The application column an administrator's verdict on one item is stored in. */
const REVIEW_STATUS_COLUMN: Record<ReviewItemKey, string> = {
  photo: 'photo_review_status',
  signature: 'signature_review_status',
  info: 'info_review_status',
};

/** Every part back to "not judged yet", as the column names an UPDATE wants. */
function verdictsToPending(): Record<string, ReviewStatus> {
  return Object.fromEntries(
    Object.values(REVIEW_STATUS_COLUMN).map((column) => [column, 'pending' as ReviewStatus]),
  );
}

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

  /** Per-item verdicts (requirements section 5). `pending` until an administrator looks. */
  readonly photoReviewStatus: ReviewStatus;
  readonly signatureReviewStatus: ReviewStatus;
  readonly infoReviewStatus: ReviewStatus;
  /** The administrator who last decided, and the remark they gave. Null until then. */
  readonly reviewedBy: string | null;
  readonly decisionReason: string | null;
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
   * Draft or needs_correction -> submitted, in one transaction that also records the
   * transition. The status predicate is what makes a double-click on "Submit" harmless:
   * the second request updates zero rows instead of stamping a second submission time,
   * and the history row is written only when the update actually happened.
   */
  markSubmitted(applicationId: string, actor: TransitionActor): Promise<ApplicationRow | null>;

  /**
   * Records an administrator's decision: the status path it walks, the per-item verdicts,
   * who decided and what they said - in one transaction, so a decision is never half-stored.
   *
   * Returns null when the application is no longer in the status the decision was made from,
   * which is a second administrator answering the same queue item first.
   */
  recordDecision(decision: RecordedDecision): Promise<ApplicationRow | null>;
}

/**
 * One item on the way to a decision. `path` is the sequence of statuses the application
 * moves through - usually one, sometimes two, because section 3 routes a submitted
 * application through `under_review` before it can be judged.
 */
export type RecordedDecision = {
  readonly applicationId: string;
  readonly fromStatus: ApplicationStatus;
  readonly path: readonly ApplicationStatus[];
  readonly decidedBy: TransitionActor;
  readonly reason: string | null;
  readonly items: Partial<Record<ReviewItemKey, ReviewStatus>>;
};

/**
 * Who a transition is attributed to. Deliberately narrower than the HTTP `Actor`: the data
 * layer records a user id and a role, and has no opinion about which student row they act
 * for.
 */
export type TransitionActor = {
  readonly userId: string;
  readonly role: UserRole;
};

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
  photo_review_status: string;
  signature_review_status: string;
  info_review_status: string;
  reviewed_by: string | null;
  decision_reason: string | null;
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
    photoReviewStatus: row.photo_review_status as ReviewStatus,
    signatureReviewStatus: row.signature_review_status as ReviewStatus,
    infoReviewStatus: row.info_review_status as ReviewStatus,
    reviewedBy: row.reviewed_by,
    decisionReason: row.decision_reason,
  };
}

/** The statuses a student may still change themselves (requirements section 3). */
const EDITABLE_STATUSES = ['draft', 'needs_correction'] as const;

function editableStatus(value: string): value is ApplicationStatus {
  return (EDITABLE_STATUSES as readonly string[]).includes(value);
}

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

    async markSubmitted(applicationId, actor) {
      return db.transaction(async (trx) => {
        // The lock is what makes the "did it move while I was checking?" race answerable:
        // the status is read and rewritten by the same transaction, so the history row can
        // name the status the application actually came from.
        const current = await trx('id_applications')
          .where({ id: applicationId })
          .forUpdate()
          .first<ApplicationDbRow>();

        if (!current || !editableStatus(current.status)) return null;

        const updated = await trx('id_applications')
          .update({
            status: 'submitted',
            submitted_at: trx.fn.now(),
            // A submission is the start of a round, not the continuation of one. The verdicts
            // and the remark on this row describe what the administrator saw last time, and
            // after a send-back the student has replaced the photograph or corrected the
            // information they were refused - so leaving `photo_review_status: rejected`
            // standing would show a brand-new file as already judged, on the student's page and
            // on the queue both. Nothing is lost: the decision it came from stays in
            // `application_status_history`, which is where a decision is recorded for good.
            ...verdictsToPending(),
            decision_reason: null,
            reviewed_by: null,
          })
          .where({ id: applicationId })
          .returning('*')
          .then(
            (result) =>
              (Array.isArray(result) ? result[0] : result) as ApplicationDbRow | undefined,
          );

        if (!updated) return null;

        await appendStatusHistory(trx, [
          {
            applicationId,
            fromStatus: current.status,
            toStatus: 'submitted',
            changedBy: actor.userId,
            changedByRole: actor.role,
            reason: null,
          },
        ]);

        return toApplication(updated);
      });
    },

    async recordDecision(decision) {
      const landed = decision.path[decision.path.length - 1];
      if (!landed) throw new Error('A decision must name at least one status to move to.');

      return db.transaction(async (trx) => {
        // The lock is what makes "two administrators, one queue item" resolve instead of
        // both winning: the second one reads the status the first one left behind, and the
        // caller's `fromStatus` no longer matches, so its decision is refused rather than
        // silently overwriting a recorded verdict.
        const current = await trx('id_applications')
          .where({ id: decision.applicationId })
          .forUpdate()
          .first<ApplicationDbRow>();

        if (!current || current.status !== decision.fromStatus) return null;

        const itemColumns = Object.fromEntries(
          Object.entries(decision.items).map(([item, status]) => [
            REVIEW_STATUS_COLUMN[item as ReviewItemKey],
            status,
          ]),
        );

        const updated = await trx('id_applications')
          .update({
            status: landed,
            reviewed_by: decision.decidedBy.userId,
            decision_reason: decision.reason,
            ...itemColumns,
          })
          .where({ id: decision.applicationId })
          .returning('*')
          .then(
            (result) =>
              (Array.isArray(result) ? result[0] : result) as ApplicationDbRow | undefined,
          );

        if (!updated) return null;

        // One row per step. Only the step that lands on a refusal or a send-back carries
        // the explanation, which is also what the table's own CHECK insists on.
        const entries: StatusHistoryWrite[] = [];
        let from = decision.fromStatus;
        for (const to of decision.path) {
          entries.push({
            applicationId: decision.applicationId,
            fromStatus: from,
            toStatus: to,
            changedBy: decision.decidedBy.userId,
            changedByRole: decision.decidedBy.role,
            reason: to === landed ? decision.reason : null,
          });
          from = to;
        }
        await appendStatusHistory(trx, entries);

        return toApplication(updated);
      });
    },
  };
}
