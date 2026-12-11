import type { Knex } from 'knex';
import {
  APPLICATION_EDITABLE_STATUSES,
  canTransition,
  type ActorRole,
  type ApplicationStatus,
  type DocumentType,
  type IdRecordIssueType,
  type IdRecordStatus,
  type ReplacementReason,
  type StudentAccountStatus,
  type UserRole,
} from '@rh-sti/shared';

import { appendStatusHistory } from '../review/history.js';

/**
 * Data access for the replacement ledger.
 *
 * Phase 5A built `id_records` and `replacement_requests` as schema only, so this file is the
 * first writer either table has had. Two things about it are not negotiable, and both are
 * database rules rather than preferences:
 *
 * - the ledger's `resulting_application_id` is NOT NULL with a non-deferred UNIQUE (D-12), so
 *   `A_new` is inserted before the ledger row and its id is supplied in that same insert. A
 *   writer that created the request first would fail here, immediately, with 23502 - which is
 *   the point of the column being NOT NULL instead of a convention.
 * - the status CHECKs and the partial unique indexes are what make the state safe to read
 *   back, so nothing here pre-validates a value the table already refuses. What this file does
 *   is decide *which* refusal to report, by taking the locks in the agreed order and looking at
 *   the rows once it holds them.
 *
 * Lock order, tier by tier: `id_records` -> `students` -> `id_applications` -> `student_accounts` ->
 * `replacement_requests` -> `student_documents`. The `students` lock is not decoration. The
 * ledger's RESTRICT foreign key takes `FOR KEY SHARE` on that row, and so does every
 * `id_applications` insert for the same student, so holding `FOR UPDATE` there is what makes
 * the editable-slot guard re-evaluate a fact that cannot change underneath it - and it is what
 * keeps this writer from deadlocking against a student who is drafting an application at the
 * same moment.
 *
 * `student_accounts` sits behind `id_applications` for the same reason it does in a first issue
 * (`id-records/repository.ts`), and that position is not a style choice: the submit write locks the
 * application and then reads the account, so a writer that took the account first would run one
 * transaction forwards and the other backwards on the same pair of rows.
 *
 * Each of the three writers this file owns starts at the first tier it touches, which is the rule
 * that keeps the order acyclic rather than merely familiar:
 *
 * - {@link ReplacementsRepository.openStageA} writes a card's successor's ledger, so it starts at
 *   tier 1 on the card itself, then the student, then the suspended application.
 * - {@link ReplacementsRepository.decideReplacement} never writes `id_records` - it reads the card
 *   without a lock to find `A_old` and leaves it alone - so it starts at tier 2, the student, and
 *   an unlocked read adds no edge to the order.
 * - {@link ReplacementsRepository.issueReplacement} does write the card, so it starts at tier 1
 *   like Stage A and then follows the same tiers down to the ledger. That is what makes an
 *   issuance and a concurrent request for the same card queue instead of cycling.
 */

export type ReplacementRequestRow = {
  readonly id: string;
  readonly studentId: string;
  readonly idRecordId: string;
  readonly resultingApplicationId: string;
  readonly requestedBy: string | null;
  readonly requestedByRole: UserRole;
  readonly reasonType: ReplacementReason;
  readonly reasonDetail: string | null;
  readonly status: string;
  readonly previousApplicationStatus: ApplicationStatus;
  /** NULL until the ledger is resolved; `reviewedBy` stays NULL for a machine, which has no user row. */
  readonly reviewedBy: string | null;
  readonly reviewedByRole: ActorRole | null;
  readonly reviewedAt: Date | null;
  readonly reviewNotes: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** What Stage A is able to see about a card before it takes any lock. */
export type StageACandidate = {
  readonly idRecordId: string;
  /** `id_records.student_id`, the denormalized copy. No foreign key backs it, by decision. */
  readonly cardStudentId: string;
  readonly cardStatus: IdRecordStatus;
  readonly applicationId: string;
  /** The ownership answer that has a foreign key behind it. */
  readonly applicationStudentId: string;
  readonly applicationStatus: ApplicationStatus;
  /**
   * The student's own half of eligibility, read through the application's owner - the same row the
   * transaction will lock, once ownership has agreed with this. `students` is behind a plain inner
   * join because the foreign key says it is there; the account is a left join because a roster entry
   * that has never registered is a state the refusal has to be able to name.
   */
  readonly studentDeletedAt: Date | null;
  readonly accountStatus: StudentAccountStatus | null;
};

/** One current document worth copying to the replacement application. */
export type CopyableDocument = {
  readonly documentType: DocumentType;
  readonly storageKey: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly widthPx: number;
  readonly heightPx: number;
};

/** A copied file, already written to its new key, waiting for the row that describes it. */
export type NewDocumentCopy = {
  readonly documentId: string;
  readonly storageKey: string;
  readonly documentType: DocumentType;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly widthPx: number;
  readonly heightPx: number;
};

export type StageAWrite = {
  readonly actorUserId: string;
  readonly actorRole: UserRole;
  readonly studentId: string;
  readonly idRecordId: string;
  readonly reasonType: ReplacementReason;
  readonly reasonDetail: string | null;
  readonly documents: readonly NewDocumentCopy[];
};

/**
 * Every way Stage A can end without creating anything, as a fact rather than an exception.
 *
 * The repository reports what it found; the service decides which HTTP status each finding
 * deserves. That split is what lets a test prove the guard ordering - a fake returns the
 * outcome, and the assertion is about the code the API answers with, not about SQL.
 */
export type StageAOutcome =
  | { readonly kind: 'created'; readonly request: ReplacementRequestRow }
  | {
      readonly kind: 'already_open';
      readonly request: ReplacementRequestRow;
      /** The card the open request belongs to, which may not be the one just asked for. */
      readonly idRecordId: string;
    }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'application_not_found' }
  | { readonly kind: 'card_status'; readonly cardStatus: IdRecordStatus }
  | { readonly kind: 'application_status'; readonly applicationStatus: ApplicationStatus }
  | { readonly kind: 'not_owner' }
  | {
      readonly kind: 'pairing_broken';
      readonly cardStudentId: string;
      readonly applicationStudentId: string;
    }
  /**
   * The student's own half of eligibility, reported the same way a first issue reports it - see
   * `id-records/repository.ts`. A withdrawn roster row and an unverified account send the office to
   * the student record rather than to the card, which is why they share one code there and here.
   */
  | { readonly kind: 'student_deleted'; readonly studentId: string }
  | {
      readonly kind: 'student_not_verified';
      readonly studentId: string;
      readonly accountStatus: StudentAccountStatus | null;
    }
  | { readonly kind: 'editable_slot_taken'; readonly applicationId: string };

/**
 * The two ways an open request ends without a card being issued.
 *
 * `rejected` is the administrator's refusal, `withdrawn` the student's own ending. Both resolve the
 * ledger, both restore `A_old`, and the difference between them is *who answered* - which is why
 * the ledger records the actor and the role rather than a single "closed" flag.
 */
export type ReplacementDecision = 'rejected' | 'withdrawn';

/** The status the resolved application ends in, per decision. */
export const DECISION_APPLICATION_STATUSES: Readonly<
  Record<ReplacementDecision, ApplicationStatus>
> = {
  rejected: 'rejected',
  withdrawn: 'cancelled',
};

/**
 * What the ledger and the two applications look like before any lock is taken.
 *
 * This read exists to answer one question - *which rows must this transaction lock, and in what
 * order* - and nothing else. Every value in it is re-read from the locked row inside
 * {@link ReplacementsRepository.decideReplacement}, because a read outside a transaction is a
 * photograph, not a guarantee.
 */
export type DecisionTarget = {
  readonly requestId: string;
  readonly studentId: string;
  readonly idRecordId: string;
  readonly newApplicationId: string;
  /** `id_records.application_id`: the suspended application, found through the card. */
  readonly oldApplicationId: string;
  readonly ledgerStatus: string;
  readonly previousApplicationStatus: ApplicationStatus;
};

export type DecisionWrite = {
  readonly requestId: string;
  /** Whose rows these are, as the unlocked read reported them. The locked row has the last word. */
  readonly studentId: string;
  /** The acting student, or null for an administrator, who owns none of these rows. */
  readonly actorStudentId: string | null;
  readonly idRecordId: string;
  readonly oldApplicationId: string;
  readonly newApplicationId: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
  readonly decision: ReplacementDecision;
  readonly reason: string | null;
};

/** Every way a resolution can end, again as a fact rather than an exception. */
export type DecisionOutcome =
  | { readonly kind: 'resolved'; readonly request: ReplacementRequestRow }
  | { readonly kind: 'request_not_found' }
  | { readonly kind: 'not_owner' }
  /** The ledger row is already closed; `request.status` says how, and the service decides whether that is the same answer this caller wanted. */
  | { readonly kind: 'already_resolved'; readonly request: ReplacementRequestRow }
  | {
      readonly kind: 'new_application_not_decidable';
      readonly applicationId: string;
      readonly applicationStatus: ApplicationStatus;
      readonly decision: ReplacementDecision;
    }
  | {
      readonly kind: 'ledger_disagreed';
      readonly field: LedgerField;
    }
  | { readonly kind: 'application_missing'; readonly applicationId: string }
  | {
      readonly kind: 'old_application_not_suspended';
      readonly applicationStatus: ApplicationStatus;
    }
  | { readonly kind: 'restore_unreachable'; readonly previousApplicationStatus: ApplicationStatus };

/**
 * Which of the ledger's own links turned out not to describe the rows around it.
 *
 * Every one of these is a row the schema says cannot disagree with the ledger - the links are
 * foreign keys, and `id_records.student_id` is the one denormalized copy - so the service answers
 * 500 for all of them. Naming the field is what makes the log line usable.
 */
export type LedgerField =
  | 'student_id'
  | 'application_student_id'
  | 'card_student_id'
  | 'resulting_application_id'
  | 'id_record_id'
  | 'application_id';

/**
 * Stage C: an administrator issuing the card a request asked for.
 *
 * The rows are the same four a resolution touches, which is why {@link IssuanceWrite} carries the
 * same ids and the service reuses the same pre-read. What differs is the tier the transaction
 * starts at: issuing writes `id_records`, so it takes the card first, exactly as Stage A does.
 */
export type IssuanceWrite = {
  readonly requestId: string;
  /** Whose rows these are, as the unlocked pre-read reported them. The locked row has the last word. */
  readonly studentId: string;
  readonly idRecordId: string;
  readonly oldApplicationId: string;
  readonly newApplicationId: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
};

/** The card row itself, as issuance creates it and as the idempotent answer re-reads it. */
export type ReplacementCardRow = {
  readonly id: string;
  /** The number printed on the card, carried over from the card it supersedes. */
  readonly idNumber: string;
  readonly studentId: string;
  readonly applicationId: string;
  readonly issueType: IdRecordIssueType;
  readonly replacedFromRecordId: string | null;
  readonly status: IdRecordStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** Every way an issuance can end, again as a fact rather than an exception. */
export type IssuanceOutcome =
  | {
      readonly kind: 'issued';
      readonly request: ReplacementRequestRow;
      readonly record: ReplacementCardRow;
    }
  /** The ledger is closed; `request.status` says how, and the service decides whether it was this issuance. */
  | { readonly kind: 'already_resolved'; readonly request: ReplacementRequestRow }
  | { readonly kind: 'request_not_found' }
  | { readonly kind: 'card_not_found' }
  /** The student's own half of eligibility, asked before the card's, and worded as in Stage A. */
  | { readonly kind: 'student_deleted'; readonly studentId: string }
  | {
      readonly kind: 'student_not_verified';
      readonly studentId: string;
      readonly accountStatus: StudentAccountStatus | null;
    }
  | { readonly kind: 'card_status'; readonly cardStatus: IdRecordStatus }
  | {
      readonly kind: 'new_application_not_approvable';
      readonly applicationId: string;
      readonly applicationStatus: ApplicationStatus;
    }
  | {
      readonly kind: 'new_application_not_replacement';
      readonly applicationId: string;
      readonly applicationType: string;
    }
  | { readonly kind: 'application_missing'; readonly applicationId: string }
  | {
      readonly kind: 'ledger_disagreed';
      readonly field: LedgerField;
    }
  | {
      readonly kind: 'old_application_not_suspended';
      readonly applicationStatus: ApplicationStatus;
    }
  | { readonly kind: 'issue_unreachable' };

export interface ReplacementsRepository {
  /** The card and the application behind it, without locking. Stage A reads this first. */
  findStageACandidate(idRecordId: string): Promise<StageACandidate | null>;
  /** The student's open request, if they have one - the idempotent fast path. */
  findOpenByStudent(studentId: string): Promise<ReplacementRequestRow | null>;
  /** Any application of this student's that is still editable, including a previous replacement. */
  findEditableApplicationId(studentId: string): Promise<string | null>;
  /** The current photo and signature of an application, in the order they should be copied. */
  copyableDocuments(applicationId: string): Promise<readonly CopyableDocument[]>;
  openStageA(write: StageAWrite): Promise<StageAOutcome>;
  /** Which rows a resolution must lock. Unlocked, and used for no decision at all. */
  findDecisionTarget(requestId: string): Promise<DecisionTarget | null>;
  /** The ledger row itself, unlocked, for the response of an already-resolved request. */
  findRequestById(requestId: string): Promise<ReplacementRequestRow | null>;
  decideReplacement(write: DecisionWrite): Promise<DecisionOutcome>;
  /** The card an application produced, unlocked. One application, one card, by `id_records_application_unique`. */
  findRecordByApplicationId(applicationId: string): Promise<ReplacementCardRow | null>;
  /** Stage C: close the superseded card, print the replacement's row, end the original application, resolve the ledger. */
  issueReplacement(write: IssuanceWrite): Promise<IssuanceOutcome>;
}

type IdRecordDbRow = {
  id: string;
  student_id: string;
  application_id: string;
  status: string;
};

/** A whole `id_records` row: the tier 1 lock read and the issued insert both return it. */
type CardRowDbRow = IdRecordDbRow & {
  id_number: string;
  issue_type: string;
  replaced_from_record_id: string | null;
  created_at: Date;
  updated_at: Date;
};

type ApplicationDbRow = {
  id: string;
  student_id: string;
  status: string;
  type: string;
  full_name: string;
  grade: string | null;
  section: string | null;
  track: string | null;
  cluster: string | null;
  address: string | null;
  contact_number: string | null;
  school_email: string | null;
};

type RequestDbRow = {
  id: string;
  student_id: string;
  id_record_id: string;
  resulting_application_id: string;
  requested_by: string | null;
  requested_by_role: string;
  reason_type: string;
  reason_detail: string | null;
  status: string;
  previous_application_status: string;
  reviewed_by: string | null;
  reviewed_by_role: string | null;
  reviewed_at: Date | null;
  review_notes: string | null;
  created_at: Date;
  updated_at: Date;
};

/** The ledger joined to the card it names, which is how the suspended application is found. */
type DecisionTargetDbRow = {
  id: string;
  student_id: string;
  id_record_id: string;
  resulting_application_id: string;
  ledger_status: string;
  previous_application_status: string;
  old_application_id: string;
};

type DocumentDbRow = {
  document_type: string;
  storage_key: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  width_px: number;
  height_px: number;
};

/** The one column of `students` the eligibility gate reads, taken with its lock. */
type StudentDeletedAtDbRow = { deleted_at: Date | null };

/** The one column of `student_accounts` the eligibility gate reads, taken with its lock. */
type AccountStatusDbRow = { status: string };

function toRequest(row: RequestDbRow): ReplacementRequestRow {
  return {
    id: row.id,
    studentId: row.student_id,
    idRecordId: row.id_record_id,
    resultingApplicationId: row.resulting_application_id,
    requestedBy: row.requested_by,
    requestedByRole: row.requested_by_role as UserRole,
    reasonType: row.reason_type as ReplacementReason,
    reasonDetail: row.reason_detail,
    status: row.status,
    previousApplicationStatus: row.previous_application_status as ApplicationStatus,
    reviewedBy: row.reviewed_by,
    reviewedByRole: (row.reviewed_by_role as ActorRole | null) ?? null,
    reviewedAt: row.reviewed_at,
    reviewNotes: row.review_notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A card row as the API describes it, for the issuance answer and its idempotent repeat. */
function toCard(row: CardRowDbRow): ReplacementCardRow {
  return {
    id: row.id,
    idNumber: row.id_number,
    studentId: row.student_id,
    applicationId: row.application_id,
    issueType: row.issue_type as IdRecordIssueType,
    replacedFromRecordId: row.replaced_from_record_id,
    status: row.status as IdRecordStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Returned rather than thrown, so the service chooses the status code. */
function firstOf<T>(result: T | T[] | undefined): T | undefined {
  return Array.isArray(result) ? result[0] : result;
}

/** The order a card's two files are copied in, fixed so a test can assert against it. */
const COPYABLE_DOCUMENT_TYPES = ['photo', 'signature'] as const;

/**
 * Which cards may be replaced: an approved decision, and the only place it is written.
 *
 * A card that has been printed but not released, or one that is still queued for printing, is
 * not in a student's hands, so there is nothing to replace. `deactivated` stays out even though
 * such a card plainly existed once: 5A deliberately gave `id_records` no `released_at`, no
 * `printed_at` and no card-status history, so nothing in the schema can show that a deactivated
 * card was ever released. Inventing that evidence is a later group's schema question, not a
 * rule this file can stretch to fit.
 */
export const REPLACEMENT_ELIGIBLE_CARD_STATUSES: readonly IdRecordStatus[] = ['released'];

export function createReplacementsRepository(db: Knex): ReplacementsRepository {
  return {
    async findStageACandidate(idRecordId) {
      const row = await db('id_records as r')
        .join('id_applications as a', 'a.id', 'r.application_id')
        // The two joins that carry the student's half of eligibility. `students` is the row the
        // transaction will lock behind the application's owner, so reading through `a.student_id`
        // rather than the card's copy keeps the pre-read and the locked read answering for the same
        // person. `student_accounts` is left-joined for the reason `findIssueCandidate` gives: a
        // roster entry that has never registered is an answer the refusal has to be able to give.
        .join('students as s', 's.id', 'a.student_id')
        .leftJoin('student_accounts as sa', 'sa.student_id', 's.id')
        .where('r.id', idRecordId)
        .select<
          (IdRecordDbRow & {
            application_student_id: string;
            application_status: string;
            student_deleted_at: Date | null;
            account_status: string | null;
          })[]
        >([
          'r.id',
          'r.student_id',
          'r.application_id',
          'r.status',
          'a.student_id as application_student_id',
          'a.status as application_status',
          's.deleted_at as student_deleted_at',
          'sa.status as account_status',
        ])
        .first();

      if (!row) return null;

      return {
        idRecordId: row.id,
        cardStudentId: row.student_id,
        cardStatus: row.status as IdRecordStatus,
        applicationId: row.application_id,
        applicationStudentId: row.application_student_id,
        applicationStatus: row.application_status as ApplicationStatus,
        studentDeletedAt: row.student_deleted_at,
        accountStatus: (row.account_status as StudentAccountStatus | null) ?? null,
      };
    },

    async findOpenByStudent(studentId) {
      const row = await db('replacement_requests')
        .where({ student_id: studentId, status: 'open' })
        .first<RequestDbRow>();
      return row ? toRequest(row) : null;
    },

    async findRequestById(requestId) {
      const row = await db('replacement_requests').where({ id: requestId }).first<RequestDbRow>();
      return row ? toRequest(row) : null;
    },

    async findEditableApplicationId(studentId) {
      const row = await db('id_applications')
        .where({ student_id: studentId })
        // The same predicate as `findEditable` in the applications module, including its filter: both
        // answer "does this student have a request they are still working on", and if one of them
        // counted a request in Recently Deleted the student would be told their slot was taken by a
        // form the office has already put away.
        .whereNull('deleted_at')
        .whereIn('status', [...APPLICATION_EDITABLE_STATUSES])
        .orderBy('created_at', 'desc')
        .select('id')
        .first<{ id: string }>();
      return row?.id ?? null;
    },

    async copyableDocuments(applicationId) {
      const rows = await db('student_documents')
        .where({ application_id: applicationId, is_current: true })
        .select<DocumentDbRow[]>(
          'document_type',
          'storage_key',
          'mime_type',
          'size_bytes',
          'sha256',
          'width_px',
          'height_px',
        );

      return (rows as DocumentDbRow[])
        .filter((row) => (COPYABLE_DOCUMENT_TYPES as readonly string[]).includes(row.document_type))
        .map((row) => ({
          documentType: row.document_type as DocumentType,
          storageKey: row.storage_key,
          mimeType: row.mime_type,
          sizeBytes: Number(row.size_bytes),
          sha256: row.sha256,
          widthPx: row.width_px,
          heightPx: row.height_px,
        }));
    },

    async openStageA(write) {
      return db.transaction(async (trx) => {
        // Tier 1: the card. Nothing else in this transaction is decided before it is held,
        // because every later answer - which application, which student, which status - is read
        // through it.
        const card = await trx('id_records')
          .where({ id: write.idRecordId })
          .forUpdate()
          .first<IdRecordDbRow>();
        if (!card) return { kind: 'card_not_found' } satisfies StageAOutcome;

        // Tier 2: the student whose rows this request would write - `A_new` and the ledger row
        // both carry `write.studentId`, and both take `FOR KEY SHARE` on it, so this is the lock
        // that makes the guards below re-evaluate something that cannot change underneath them.
        // Not the card's copy: on a corrupt row that names somebody else, locking it would
        // serialise against the wrong student and still refuse.
        //
        // `deleted_at` comes back with the lock because the roster's own verdict is one of the two
        // questions this write has to answer; `students` has no status column, so it is the whole
        // of what the registry knows about a withdrawn student.
        const student = await trx('students')
          .where({ id: write.studentId })
          .forUpdate()
          .first<StudentDeletedAtDbRow>('deleted_at');

        // Tier 3: the application the card came from.
        const application = await trx('id_applications')
          .where({ id: card.application_id })
          .forUpdate()
          .first<ApplicationDbRow>();
        if (!application) return { kind: 'application_not_found' } satisfies StageAOutcome;

        // The account, taken between the application tier and the ledger tier for the reason the
        // header gives - the submit write locks `id_applications` and then reads the account, so
        // this order is what keeps the two from running in opposite directions on the same pair of
        // rows. The verification route writes this row, so taking the lock is what makes the answer
        // below survive to the commit: a verdict that lands while this transaction runs queues here
        // instead of slipping past.
        const account = await trx('student_accounts')
          .where({ student_id: write.studentId })
          .forUpdate()
          .first<AccountStatusDbRow>('status');

        // Ownership is decided by the half that has a foreign key behind it. `id_records.student_id`
        // is a denormalized copy with no FK by decision, so it can claim a student the application
        // does not belong to; believing the copy first would hand whoever it names a way in. The
        // answer to "not yours" is 403 whatever the card claims.
        if (application.student_id !== write.studentId) {
          return { kind: 'not_owner' } satisfies StageAOutcome;
        }

        // The pairing check follows ownership rather than preceding it, so the integrity alarm
        // only ever reaches the student who really owns the application. `id_records.student_id`
        // has no foreign key, so nothing in PostgreSQL stops the two from disagreeing, and the
        // ledger would record whichever half a writer believed - leaving a restoration to
        // suspend somebody else's application. Neither half is the client's to fix.
        if (card.student_id !== application.student_id) {
          return {
            kind: 'pairing_broken',
            cardStudentId: card.student_id,
            applicationStudentId: application.student_id,
          } satisfies StageAOutcome;
        }

        // Idempotent, and re-read under the lock: a student who posts twice because the page
        // felt slow gets the request that already exists, and two tabs that race get one
        // request between them rather than a 23505 in one of the two responses.
        const open = await trx('replacement_requests')
          .where({ student_id: write.studentId, status: 'open' })
          .first<RequestDbRow>();
        if (open) {
          return {
            kind: 'already_open',
            request: toRequest(open),
            idRecordId: open.id_record_id,
          } satisfies StageAOutcome;
        }

        // The guard is evaluated again now that the locks are held. Everything the service saw
        // before this transaction was a read somebody else could have changed.
        //
        // The student's own half comes first, because the two questions send the office to different
        // desks: a card that is no longer released is the card pipeline's, and a student the registry
        // has not vouched for is the student record's - and the second has to be answered before the
        // first is worth asking. A roster row that is not there at all cannot have an account either
        // (`student_accounts.student_id` is a foreign key onto it), so it arrives at the second
        // branch below, which says plainly that nothing has been verified.
        if (student && student.deleted_at !== null) {
          return { kind: 'student_deleted', studentId: write.studentId } satisfies StageAOutcome;
        }

        if (!account || account.status !== 'verified') {
          return {
            kind: 'student_not_verified',
            studentId: write.studentId,
            accountStatus: (account?.status as StudentAccountStatus | undefined) ?? null,
          } satisfies StageAOutcome;
        }

        if (!REPLACEMENT_ELIGIBLE_CARD_STATUSES.includes(card.status as IdRecordStatus)) {
          return {
            kind: 'card_status',
            cardStatus: card.status as IdRecordStatus,
          } satisfies StageAOutcome;
        }

        // The five statuses the ledger's own CHECK allows are exactly the ones the shared state
        // machine can reach `replacement_requested` from, so the graph is asked rather than a
        // copy of the list. A status outside it means an application that was never approved -
        // a card that exists for it is a fact this workflow does not have a place for, and
        // asking the state machine is what keeps that answer in one file.
        const previousStatus = application.status as ApplicationStatus;
        if (!canTransition(previousStatus, 'replacement_requested')) {
          return {
            kind: 'application_status',
            applicationStatus: previousStatus,
          } satisfies StageAOutcome;
        }

        const editable = await trx('id_applications')
          .where({ student_id: write.studentId })
          .whereNull('deleted_at')
          .whereIn('status', [...APPLICATION_EDITABLE_STATUSES])
          .orderBy('created_at', 'desc')
          .select('id')
          .first<{ id: string }>();
        if (editable) {
          return {
            kind: 'editable_slot_taken',
            applicationId: editable.id,
          } satisfies StageAOutcome;
        }

        // Suspension first: `A_old` leaves the pipeline before anything exists to replace it, so
        // a failure after this point rolls the two back together and there is never a moment
        // where a card is mid-replacement while its application still reads `approved`.
        await trx('id_applications')
          .update({ status: 'replacement_requested' })
          .where({ id: application.id });

        await appendStatusHistory(trx, [
          {
            applicationId: application.id,
            fromStatus: previousStatus,
            toStatus: 'replacement_requested',
            changedBy: write.actorUserId,
            changedByRole: write.actorRole,
            reason: null,
          },
        ]);

        // `A_new`: the same student, the same snapshot, a draft, and `type = 'replacement'`.
        // Draft rather than submitted because a replacement is often requested precisely to fix
        // what is printed on the card, and the student must be able to correct the information
        // before an administrator judges it. The status and timestamp defaults are left alone:
        // the sequence-generated number, `draft`, and a NULL `submitted_at` are what make the
        // row an ordinary application, which is what the rest of the pipeline expects to read.
        const created = await trx('id_applications')
          .insert({
            student_id: write.studentId,
            type: 'replacement',
            full_name: application.full_name,
            grade: application.grade,
            section: application.section,
            track: application.track,
            cluster: application.cluster,
            address: application.address,
            contact_number: application.contact_number,
            school_email: application.school_email,
          })
          .returning('*')
          .then((result) => firstOf(result as ApplicationDbRow[]));
        if (!created) throw new Error('Replacement application insert returned no row.');

        // Tier 4: the ledger, carrying the new application's id in the same statement that
        // creates the row. There is no UPDATE after this and no NULL before it.
        const request = await trx('replacement_requests')
          .insert({
            student_id: write.studentId,
            id_record_id: card.id,
            requested_by: write.actorUserId,
            requested_by_role: write.actorRole,
            reason_type: write.reasonType,
            reason_detail: write.reasonDetail,
            previous_application_status: previousStatus,
            resulting_application_id: created.id,
          })
          .returning('*')
          .then((result) => firstOf(result as RequestDbRow[]));
        if (!request) throw new Error('Replacement request insert returned no row.');

        // Tier 5: the copied files. Version 1 and `pending`, because the replacement is a new
        // lineage of documents that no administrator has judged yet - the original keeps its own
        // history and its own verdicts.
        for (const document of write.documents) {
          await trx('student_documents')
            .insert({
              id: document.documentId,
              student_id: write.studentId,
              application_id: created.id,
              document_type: document.documentType,
              storage_key: document.storageKey,
              mime_type: document.mimeType,
              size_bytes: document.sizeBytes,
              sha256: document.sha256,
              width_px: document.widthPx,
              height_px: document.heightPx,
              review_status: 'pending',
              version: 1,
              is_current: true,
              created_by: write.actorUserId,
            })
            .returning('id');
        }

        return { kind: 'created', request: toRequest(request) } satisfies StageAOutcome;
      });
    },

    async findDecisionTarget(requestId) {
      // One join, no locks. Its only job is to name the two application rows the transaction has
      // to lock, and to name them before it can ask the ledger - which it may not read before the
      // applications are held, because the ledger is tier 3.
      const row = await db('replacement_requests as q')
        .join('id_records as r', 'r.id', 'q.id_record_id')
        .where('q.id', requestId)
        .first<DecisionTargetDbRow>(
          'q.id',
          'q.student_id',
          'q.id_record_id',
          'q.resulting_application_id',
          'q.status as ledger_status',
          'q.previous_application_status',
          'r.application_id as old_application_id',
        );

      if (!row) return null;

      return {
        requestId: row.id,
        studentId: row.student_id,
        idRecordId: row.id_record_id,
        newApplicationId: row.resulting_application_id,
        oldApplicationId: row.old_application_id,
        ledgerStatus: row.ledger_status,
        previousApplicationStatus: row.previous_application_status as ApplicationStatus,
      };
    },

    async decideReplacement(write) {
      return db.transaction(async (trx) => {
        // Tier 1: the student. This is the mutex every writer of this ledger takes first, so the
        // guards below are re-evaluated against rows nobody else can be changing, and so a
        // resolution cannot deadlock against a student who is drafting at the same moment.
        // `id_records` is not locked at all by this path, which is why starting here breaks no
        // tier rule: the order constrains acquisitions, not reads.
        await trx('students').where({ id: write.studentId }).forUpdate().select('id').first();

        // Tier 2: both applications, one statement per id, ascending. `whereIn(...).forUpdate()`
        // would take them in whatever order the plan chose, which is the one way to build a cycle
        // between two transactions that otherwise agree on everything.
        const applicationIds = [write.oldApplicationId, write.newApplicationId].sort();
        const locked = new Map<string, ApplicationDbRow>();
        for (const applicationId of applicationIds) {
          const row = await trx('id_applications')
            .where({ id: applicationId })
            .forUpdate()
            .first<ApplicationDbRow>();
          if (row) locked.set(applicationId, row);
        }

        // Tier 3: the ledger, and everything the writes depend on is read from this row rather
        // than from the unlocked pre-read that named it.
        const ledger = await trx('replacement_requests')
          .where({ id: write.requestId })
          .forUpdate()
          .first<RequestDbRow>();
        if (!ledger) return { kind: 'request_not_found' } satisfies DecisionOutcome;

        if (ledger.status !== 'open') {
          return { kind: 'already_resolved', request: toRequest(ledger) } satisfies DecisionOutcome;
        }

        if (ledger.student_id !== write.studentId) {
          return { kind: 'ledger_disagreed', field: 'student_id' } satisfies DecisionOutcome;
        }

        // Ownership, answered by the locked row. The pre-read may have named the wrong student, and
        // a student who is not the one the request belongs to gets 403 whatever it said.
        if (write.actorStudentId !== null && write.actorStudentId !== ledger.student_id) {
          return { kind: 'not_owner' } satisfies DecisionOutcome;
        }

        if (ledger.resulting_application_id !== write.newApplicationId) {
          return {
            kind: 'ledger_disagreed',
            field: 'resulting_application_id',
          } satisfies DecisionOutcome;
        }

        if (ledger.id_record_id !== write.idRecordId) {
          return { kind: 'ledger_disagreed', field: 'id_record_id' } satisfies DecisionOutcome;
        }

        // The suspended application is found through the card, and the card is read again here
        // without a lock - a plain read asks for nothing, so it cannot add an edge to the order.
        const card = await trx('id_records')
          .where({ id: ledger.id_record_id })
          .select('application_id')
          .first<{ application_id: string }>();
        if (!card || card.application_id !== write.oldApplicationId) {
          return { kind: 'ledger_disagreed', field: 'application_id' } satisfies DecisionOutcome;
        }

        const oldApplication = locked.get(write.oldApplicationId);
        const newApplication = locked.get(write.newApplicationId);
        if (!oldApplication) {
          return {
            kind: 'application_missing',
            applicationId: write.oldApplicationId,
          } satisfies DecisionOutcome;
        }
        if (!newApplication) {
          return {
            kind: 'application_missing',
            applicationId: write.newApplicationId,
          } satisfies DecisionOutcome;
        }

        if (newApplication.student_id !== ledger.student_id) {
          return {
            kind: 'ledger_disagreed',
            field: 'application_student_id',
          } satisfies DecisionOutcome;
        }

        // A refusal and a withdrawal both end the replacement application, and the shared machine
        // says where it may still go. A replacement the office has already put under review is not
        // the student's to withdraw - `cancelled` is reachable only from statuses nobody has
        // judged - and the same rule refuses an application that has already been decided.
        const landing = DECISION_APPLICATION_STATUSES[write.decision];
        const previousStatus = oldApplication.status as ApplicationStatus;
        const replacementStatus = newApplication.status as ApplicationStatus;
        if (!canTransition(replacementStatus, landing)) {
          return {
            kind: 'new_application_not_decidable',
            applicationId: newApplication.id,
            applicationStatus: replacementStatus,
            decision: write.decision,
          } satisfies DecisionOutcome;
        }

        // `A_old` must still be exactly where Stage A left it, or there is nothing to restore and
        // the history row would claim a transition that did not happen.
        if (previousStatus !== 'replacement_requested') {
          return {
            kind: 'old_application_not_suspended',
            applicationStatus: previousStatus,
          } satisfies DecisionOutcome;
        }

        // The restoration target comes from the locked ledger row and nowhere else, and it is
        // checked against the graph before it is written rather than trusted.
        const restoreTo = ledger.previous_application_status as ApplicationStatus;
        if (!canTransition('replacement_requested', restoreTo)) {
          return {
            kind: 'restore_unreachable',
            previousApplicationStatus: restoreTo,
          } satisfies DecisionOutcome;
        }

        // Writes, in the order the plan fixed: the replacement, the restoration, the ledger, then
        // the history of both. Nothing here pre-checks a column the table already refuses; what it
        // does is refuse to write anything until every fact above has been re-read under a lock.
        const decided = await trx('id_applications')
          .update({
            status: landing,
            // An administrator's refusal is a judgement on the application too, so the row carries
            // who judged it and why, the way a Phase 3 decision does. A student's withdrawal is not
            // a judgement by anybody, so neither column is touched.
            ...(write.decision === 'rejected'
              ? { reviewed_by: write.actorUserId, decision_reason: write.reason }
              : {}),
          })
          .where({ id: newApplication.id })
          .returning('*')
          .then((result) => firstOf(result as ApplicationDbRow[]));
        if (!decided) throw new Error('Replacement application decision updated no row.');

        await trx('id_applications').update({ status: restoreTo }).where({ id: oldApplication.id });

        const request = await trx('replacement_requests')
          .update({
            status: write.decision,
            reviewed_by: write.actorUserId,
            reviewed_by_role: write.actorRole,
            reviewed_at: trx.raw('now()'),
            review_notes: write.reason,
          })
          .where({ id: ledger.id })
          .returning('*')
          .then((result) => firstOf(result as RequestDbRow[]));
        if (!request) throw new Error('Replacement request resolution updated no row.');

        // Two rows, in the order the writes happened: what became of the replacement, then what
        // the original came back to. `appendStatusHistory` spaces them by a millisecond so
        // `ORDER BY occurred_at` renders them in this order, and only the step that lands on a
        // refusal carries the explanation the history table demands.
        await appendStatusHistory(trx, [
          {
            applicationId: newApplication.id,
            fromStatus: replacementStatus,
            toStatus: landing,
            changedBy: write.actorUserId,
            changedByRole: write.actorRole,
            reason: write.decision === 'rejected' ? write.reason : null,
          },
          {
            applicationId: oldApplication.id,
            fromStatus: 'replacement_requested',
            toStatus: restoreTo,
            changedBy: write.actorUserId,
            changedByRole: write.actorRole,
            reason: null,
          },
        ]);

        return { kind: 'resolved', request: toRequest(request) } satisfies DecisionOutcome;
      });
    },

    async findRecordByApplicationId(applicationId) {
      const row = await db('id_records')
        .where({ application_id: applicationId })
        .first<CardRowDbRow>();
      return row ? toCard(row) : null;
    },

    async issueReplacement(write) {
      return db.transaction(async (trx) => {
        // Tier 1: the card being superseded. Issuance writes `id_records`, so - unlike a
        // resolution, which only reads through it - it starts here, in the same place Stage A
        // starts. `id_number` comes along because the new card carries the same printed number;
        // the schema says numbers repeat across a student's history, and this is the writer that
        // produces the repetition.
        const card = await trx('id_records')
          .where({ id: write.idRecordId })
          .forUpdate()
          .first<CardRowDbRow>();
        if (!card) return { kind: 'card_not_found' } satisfies IssuanceOutcome;

        // Tier 2: the student. The same mutex Stage A and a resolution take, which is what makes
        // an issuance against a concurrent withdrawal queue instead of cycle. `deleted_at` comes
        // back with it, because the registry's verdict is one of the two questions this write asks.
        const student = await trx('students')
          .where({ id: write.studentId })
          .forUpdate()
          .first<StudentDeletedAtDbRow>('deleted_at');

        // Tier 3: both applications, one statement per id, ascending - the rule
        // `decideReplacement` states at length. The new card's foreign key will take
        // `FOR KEY SHARE` on `A_new` further down, which this `FOR UPDATE` already covers.
        const applicationIds = [write.oldApplicationId, write.newApplicationId].sort();
        const locked = new Map<string, ApplicationDbRow>();
        for (const applicationId of applicationIds) {
          const row = await trx('id_applications')
            .where({ id: applicationId })
            .forUpdate()
            .first<ApplicationDbRow>();
          if (row) locked.set(applicationId, row);
        }

        // The account, behind the applications and in front of the ledger, which is where the header
        // puts it for every writer in this file. Taking it under `FOR UPDATE` is what makes the
        // answer below the authoritative one: a verification or a revocation that lands while this
        // transaction runs queues on this row and is settled in one direction or the other, so the
        // pre-read is never the thing a card was cut on.
        const account = await trx('student_accounts')
          .where({ student_id: write.studentId })
          .forUpdate()
          .first<AccountStatusDbRow>('status');

        // Tier 4: the ledger, and every fact the writes depend on is read from this row rather
        // than from the unlocked pre-read that named it.
        const ledger = await trx('replacement_requests')
          .where({ id: write.requestId })
          .forUpdate()
          .first<RequestDbRow>();
        if (!ledger) return { kind: 'request_not_found' } satisfies IssuanceOutcome;

        if (ledger.status !== 'open') {
          return { kind: 'already_resolved', request: toRequest(ledger) } satisfies IssuanceOutcome;
        }

        // Integrity first, then eligibility: the same ordering a resolution uses, so a row that
        // cannot exist is reported as the 500 it is before a caller is told to go away and come
        // back later.
        if (ledger.student_id !== write.studentId) {
          return { kind: 'ledger_disagreed', field: 'student_id' } satisfies IssuanceOutcome;
        }

        if (ledger.resulting_application_id !== write.newApplicationId) {
          return {
            kind: 'ledger_disagreed',
            field: 'resulting_application_id',
          } satisfies IssuanceOutcome;
        }

        if (ledger.id_record_id !== write.idRecordId) {
          return { kind: 'ledger_disagreed', field: 'id_record_id' } satisfies IssuanceOutcome;
        }

        if (card.application_id !== write.oldApplicationId) {
          return { kind: 'ledger_disagreed', field: 'application_id' } satisfies IssuanceOutcome;
        }

        // The denormalized copy, checked against the half that has a foreign key behind it. A card
        // naming a different student than the request would put the new card in that student's
        // name, which is the one outcome this transaction must never produce.
        if (card.student_id !== ledger.student_id) {
          return { kind: 'ledger_disagreed', field: 'card_student_id' } satisfies IssuanceOutcome;
        }

        const oldApplication = locked.get(write.oldApplicationId);
        const newApplication = locked.get(write.newApplicationId);
        if (!oldApplication) {
          return {
            kind: 'application_missing',
            applicationId: write.oldApplicationId,
          } satisfies IssuanceOutcome;
        }
        if (!newApplication) {
          return {
            kind: 'application_missing',
            applicationId: write.newApplicationId,
          } satisfies IssuanceOutcome;
        }

        // The student's own half of eligibility, after the integrity alarms above and before the
        // card's question below - the same order Stage A answers, and for the same reason: a row that
        // cannot exist is the office's bug to be told about, and a student the registry has not
        // vouched for is a different desk's work than a card that has moved.
        //
        // Below the ledger's `already_resolved` branch on purpose. An issuance that repeats a call
        // that already produced a card restates that card, and a restatement is not a fresh act of
        // issuing somebody is eligible or ineligible for; an already-issued record is never rewritten
        // because the account moved afterwards.
        if (student && student.deleted_at !== null) {
          return { kind: 'student_deleted', studentId: write.studentId } satisfies IssuanceOutcome;
        }

        if (!account || account.status !== 'verified') {
          return {
            kind: 'student_not_verified',
            studentId: write.studentId,
            accountStatus: (account?.status as StudentAccountStatus | undefined) ?? null,
          } satisfies IssuanceOutcome;
        }

        // Eligibility, read from the locked card and nowhere else. Stage A insisted on the same
        // list when it opened the request and nothing has written this row since - issuance is
        // the first writer `id_records` has had - so a card that is no longer `released` says the
        // world changed underneath the request rather than that the request was wrongly filed.
        if (!REPLACEMENT_ELIGIBLE_CARD_STATUSES.includes(card.status as IdRecordStatus)) {
          return {
            kind: 'card_status',
            cardStatus: card.status as IdRecordStatus,
          } satisfies IssuanceOutcome;
        }

        if (newApplication.student_id !== ledger.student_id) {
          return {
            kind: 'ledger_disagreed',
            field: 'application_student_id',
          } satisfies IssuanceOutcome;
        }

        if (newApplication.type !== 'replacement') {
          // `id_records.application_id` has no rule about the application's own type, so a ledger
          // pointing at a first-issue application would print a second card for it here.
          return {
            kind: 'new_application_not_replacement',
            applicationId: newApplication.id,
            applicationType: newApplication.type,
          } satisfies IssuanceOutcome;
        }

        // The card is issued against an application somebody has judged usable. `approved` is the
        // status the brief names, and it is the status this transaction moves it ON from: the new
        // card is `pending_print` and the application follows it to `for_printing`, because a card
        // that exists is work the printing desk has, whatever kind of card it turned out to be.
        const replacementStatus = newApplication.status as ApplicationStatus;
        if (replacementStatus !== 'approved') {
          return {
            kind: 'new_application_not_approvable',
            applicationId: newApplication.id,
            applicationStatus: replacementStatus,
          } satisfies IssuanceOutcome;
        }

        // `A_old` must still be exactly where Stage A left it, or there is nothing to close.
        if (oldApplication.status !== 'replacement_requested') {
          return {
            kind: 'old_application_not_suspended',
            applicationStatus: oldApplication.status as ApplicationStatus,
          } satisfies IssuanceOutcome;
        }

        // Asked of the shared machine rather than assumed, so a graph that stops allowing this
        // edge refuses here instead of writing a status history row the CHECK would not mind but
        // the workflow would.
        if (!canTransition('replacement_requested', 'replaced')) {
          return { kind: 'issue_unreachable' } satisfies IssuanceOutcome;
        }

        // Writes, in the order the constraints require. Nothing here pre-checks a column the
        // table already refuses; what it does is refuse to write anything until every fact above
        // has been re-read under a lock.
        //
        // Closing the old card comes first because `id_records_one_live_per_student` still counts
        // a `released` row: insert the replacement before this statement and the transaction
        // collides with the very card it is replacing.
        const superseded = await trx('id_records')
          .update({ status: 'replaced' })
          .where({ id: card.id });
        if (superseded !== 1) throw new Error('Replacement card closure updated no row.');

        // The replacement card. `student_id` comes from the ledger, whose column has a foreign key
        // behind it, not from the card's denormalized copy; the guard above says the two agree, so
        // this is about which half the transaction trusts. `id_number` is carried over, which is
        // what the schema documents a reissue to do - there is no card-number generator in this
        // project, and inventing one is not this group's call.
        const record = await trx('id_records')
          .insert({
            id_number: card.id_number,
            student_id: ledger.student_id,
            application_id: newApplication.id,
            issue_type: 'replacement',
            replaced_from_record_id: card.id,
            status: 'pending_print',
          })
          .returning('*')
          .then((result) => firstOf(result as CardRowDbRow[]));
        if (!record) throw new Error('Replacement card insert returned no row.');

        // The original application's own record ends here, and this is the only status write it
        // takes: no `reviewed_by`, no `decision_reason`. Issuing a card is not a judgement about
        // an application, and the verdict it carries is the one the review service already wrote.
        await trx('id_applications')
          .update({ status: 'replaced' })
          .where({ id: oldApplication.id });

        // The new application moves with the card cut from it, on the same guarded predicate the
        // eligibility check above read from its locked row. Zero rows is an exception rather than an
        // outcome - the row is `FOR UPDATE` in this transaction and cannot have moved - and rolling
        // the card back is the point: a replacement card whose application still reads `approved`
        // leaves the printing desk with a card and no work list, and this transaction would have
        // suspended the original against a replacement nobody can print.
        const advanced = await trx('id_applications')
          .update({ status: 'for_printing' })
          .where({ id: newApplication.id, status: replacementStatus });
        if (advanced !== 1) throw new Error('Replacement application sync updated no row.');

        const request = await trx('replacement_requests')
          .update({
            status: 'issued',
            reviewed_by: write.actorUserId,
            reviewed_by_role: write.actorRole,
            reviewed_at: trx.raw('now()'),
            // An issuance explains nothing beyond the card it produced, and `withdraw` sets the
            // precedent that this column stays NULL when the actor has nothing to add.
            review_notes: null,
          })
          .where({ id: ledger.id })
          .returning('*')
          .then((result) => firstOf(result as RequestDbRow[]));
        if (!request) throw new Error('Replacement request issuance updated no row.');

        await appendStatusHistory(trx, [
          {
            applicationId: oldApplication.id,
            fromStatus: 'replacement_requested',
            toStatus: 'replaced',
            changedBy: write.actorUserId,
            changedByRole: write.actorRole,
            // `application_status_history_reason_when_negative` asks for an explanation of a
            // refusal or a correction. A card being reissued is neither.
            reason: null,
          },
          // Second because the update that moved it is the second of the two, the same rule
          // `decideReplacement`'s pair follows: the rows are written in the order the status
          // changes happened, so a timeline of the whole replacement reads in sequence.
          {
            applicationId: newApplication.id,
            fromStatus: replacementStatus,
            toStatus: 'for_printing',
            changedBy: write.actorUserId,
            changedByRole: write.actorRole,
            reason: null,
          },
        ]);

        return {
          kind: 'issued',
          request: toRequest(request),
          record: toCard(record),
        } satisfies IssuanceOutcome;
      });
    },
  };
}
