import type { Knex } from 'knex';
import type {
  ApplicationSource,
  ApplicationStatus,
  ApplicationType,
  ReviewStatus,
  StudentAccountStatus,
} from '@rh-sti/shared';

import { toProfilePhoto, type ProfilePhotoRef } from '../students/repository.js';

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
 * application first, whose it is, whether that student's account has been confirmed, and what the
 * student looks like. Drafts are absent by construction - a draft is a student still typing, not work.
 *
 * The one column pair read from another module's table goes through that module's own mapper
 * (`toProfilePhoto`), for the reason the file header of the students module gives: the queue does not
 * own `students` and must not decide on its own when a row counts as having a picture.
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
  /**
   * Who filed the request: the student's own form or the counter. The reviewer reads it as a tag;
   * the two verified-account gates read it as a fact, so it reaches this row from the same column
   * they branch on rather than from a second source the screen could disagree with.
   */
  readonly source: ApplicationSource;
  readonly fullName: string;
  readonly grade: string | null;
  readonly track: string | null;
  /**
   * The picture the student chose for their own account, or null - not the photograph the card is
   * printed from, which is an `id_documents` row and a different question.
   *
   * The queue joins `students` for the student number anyway, so this costs no table: it is the reason
   * a reviewer can put a face to a name while triaging, and why a row can carry a null for a walk-in
   * typed in at the counter who has never signed in, let alone chosen a picture.
   */
  readonly profilePhoto: ProfilePhotoRef | null;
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
  /** Omitted means both doors. `office` is the counter's half of the queue. */
  readonly source?: ApplicationSource;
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
  grade: string | null;
  track: string | null;
  submitted_at: Date | null;
  updated_at: Date;
  photo_review_status: string;
  signature_review_status: string;
  info_review_status: string;
  decision_reason: string | null;
  student_number: string;
  account_status: string | null;
  source: string;
  profile_photo_key: string | null;
  profile_photo_mime: string | null;
  profile_photo_updated_at: Date | null;
};

function toQueueItem(row: QueueDbRow): QueueItem {
  return {
    applicationId: row.id,
    applicationNumber: row.application_number,
    studentId: row.student_id,
    studentNumber: row.student_number,
    accountStatus: (row.account_status as StudentAccountStatus | null) ?? null,
    source: row.source as ApplicationSource,
    fullName: row.full_name,
    grade: row.grade,
    track: row.track,
    profilePhoto: toProfilePhoto(row),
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
  'grade',
  'track',
  'submitted_at',
  'updated_at',
  'photo_review_status',
  'signature_review_status',
  'info_review_status',
  'decision_reason',
  'source',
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
      // A request an operator put in Recently Deleted is not work waiting to be done. The filter is
      // here rather than only in the applications module's reads because the queue is the screen the
      // Delete button sits on: a row that vanished from it while the tab stayed open is the one an
      // administrator would then decide on, and `recordDecision` refuses that write.
      .whereNull('id_applications.deleted_at')
      .whereIn('id_applications.status', wantedStatuses);

    if (filter.studentId) void query.where('id_applications.student_id', filter.studentId);
    // The column is `NOT NULL`, so the filter is a plain equality and never has to answer for a row
    // filed before the question existed - the migration gave every one of them `student`.
    if (filter.source) void query.where('id_applications.source', filter.source);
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
            'students.profile_photo_key',
            'students.profile_photo_mime',
            'students.profile_photo_updated_at',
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
