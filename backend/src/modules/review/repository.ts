import type { Knex } from 'knex';
import type {
  ApplicationStatus,
  ApplicationType,
  ReviewStatus,
  StudentAccountStatus,
} from '@rh-sti/shared';

/**
 * Data access for the review queue.
 *
 * Only reads live here. Writing a decision means moving `id_applications` and appending to
 * `application_status_history` in one transaction, and the row being moved belongs to the
 * applications module - so that write is `ApplicationsRepository.recordDecision`, and this
 * module does not repeat a column mapper for a table it does not own.
 *
 * The queue query does live here, because it is the one place that has to join three tables
 * at once: an administrator triaging photographs needs to see, without opening each
 * application first, whose it is and whether that student's account has been confirmed.
 * Drafts are absent by construction - a draft is a student still typing, not work.
 */

/** The statuses a decision may be made from. Mirrors the queue's whole purpose. */
const DECISION_SOURCE_STATUSES = ['submitted', 'under_review'] as const;

/** One row of the queue: enough to triage without opening the application. */
export type QueueItem = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  readonly studentId: string;
  readonly studentNumber: string;
  /** Null for a roster record that has never signed in, because there is no account. */
  readonly accountStatus: StudentAccountStatus | null;
  readonly fullName: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly type: ApplicationType;
  readonly status: ApplicationStatus;
  readonly submittedAt: Date | null;
  readonly updatedAt: Date;
  readonly photoReviewStatus: ReviewStatus;
  readonly signatureReviewStatus: ReviewStatus;
  readonly infoReviewStatus: ReviewStatus;
  readonly decisionReason: string | null;
};

export type QueueFilter = {
  /** Narrow to one status, or to one student. Omitted means "everything still undecided". */
  readonly status?: ApplicationStatus;
  readonly studentId?: string;
  readonly limit: number;
  readonly offset: number;
};

export type QueueResult = {
  readonly items: readonly QueueItem[];
  readonly total: number;
};

export type ReviewRepository = {
  queue(filter: QueueFilter): Promise<QueueResult>;
};

type QueueDbRow = {
  id: string;
  application_number: string;
  student_id: string;
  type: string;
  status: string;
  full_name: string;
  course: string | null;
  year_level: string | null;
  submitted_at: Date | null;
  updated_at: Date;
  photo_review_status: string;
  signature_review_status: string;
  info_review_status: string;
  decision_reason: string | null;
  student_number: string;
  account_status: string | null;
};

function toQueueItem(row: QueueDbRow): QueueItem {
  return {
    applicationId: row.id,
    applicationNumber: row.application_number,
    studentId: row.student_id,
    studentNumber: row.student_number,
    accountStatus: (row.account_status as StudentAccountStatus | null) ?? null,
    fullName: row.full_name,
    course: row.course,
    yearLevel: row.year_level,
    type: row.type as ApplicationType,
    status: row.status as ApplicationStatus,
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at,
    photoReviewStatus: row.photo_review_status as ReviewStatus,
    signatureReviewStatus: row.signature_review_status as ReviewStatus,
    infoReviewStatus: row.info_review_status as ReviewStatus,
    decisionReason: row.decision_reason,
  };
}

const APPLICATION_COLUMNS = [
  'id',
  'application_number',
  'student_id',
  'type',
  'status',
  'full_name',
  'course',
  'year_level',
  'submitted_at',
  'updated_at',
  'photo_review_status',
  'signature_review_status',
  'info_review_status',
  'decision_reason',
].map((column) => `id_applications.${column}`);
export function createReviewRepository(db: Knex): ReviewRepository {
  /**
   * The queue, filtered and paginated. `status`, when given, is already known to be one of
   * the two statuses the queue holds - the service answers anything else before it gets here.
   */
  function scoped(filter: QueueFilter) {
    const wantedStatuses = filter.status ? [filter.status] : [...DECISION_SOURCE_STATUSES];

    const query = db('id_applications')
      // An application always has a student row (the FK is NOT NULL), so this is a join,
      // not a left join: the queue cannot contain an application nobody owns.
      .join('students', 'students.id', 'id_applications.student_id')
      // A student can be on the roster without ever having registered, so the account is
      // genuinely optional - and "no account yet" is information the reviewer wants.
      .leftJoin('student_accounts', 'student_accounts.student_id', 'students.id')
      .whereIn('id_applications.status', wantedStatuses);

    if (filter.studentId) void query.where('id_applications.student_id', filter.studentId);
    return query;
  }

  return {
    async queue(filter) {
      const base = scoped(filter);

      const [rows, countRow] = await Promise.all([
        base
          .clone()
          // Spread, not passed as one array: `select(array, 'x', 'y as z')` silently keeps
          // only the array, and the queue would answer with a null student number and no
          // account status while still returning 200.
          .select(
            ...APPLICATION_COLUMNS,
            'students.student_number',
            'student_accounts.status as account_status',
          )
          // Oldest submission first, so nobody is overtaken by a later queue arrival;
          // `updated_at` breaks a tie between two applications submitted in the same second.
          .orderBy('id_applications.submitted_at', 'asc')
          .orderBy('id_applications.updated_at', 'asc')
          .limit(filter.limit)
          .offset(filter.offset) as unknown as Promise<QueueDbRow[]>,
        base.clone().count('id_applications.id as count').first<{ count: string | number }>(),
      ]);

      return { items: rows.map(toQueueItem), total: Number(countRow?.count ?? 0) };
    },
  };
}
