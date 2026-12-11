import type { Knex } from 'knex';
import type {
  ApplicationSource,
  ApplicationStatus,
  ApplicationType,
  ReviewItemKey,
  ReviewStatus,
  StudentAccountStatus,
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
 * Every part judged, and passed - the same three columns an approval on the review screen writes.
 *
 * The counter's submission needs them because it also writes `approved`, and a row that is approved
 * with a photograph still marked pending says two things at once, which is the contradiction
 * `verdictsFor` in the review service refuses to create from the queue.
 */
function verdictsApproved(): Record<string, ReviewStatus> {
  return Object.fromEntries(
    Object.values(REVIEW_STATUS_COLUMN).map((column) => [column, 'approved' as ReviewStatus]),
  );
}

/**
 * The statuses one submission of the office's own request passes through on its way past the queue.
 *
 * `submitted` is where a request is when it is sent; `under_review` and `approved` are the two
 * verdicts the review screen would have recorded, written here by the person who would have
 * recorded them. Every edge is one `APPLICATION_STATUS_TRANSITIONS` already allows, so the history
 * this produces reads exactly like the history of a decision made by hand - which is the point: the
 * office filed the form, so the office is the reviewer.
 */
const COUNTER_SUBMISSION_PATH: readonly ApplicationStatus[] = [
  'submitted',
  'under_review',
  'approved',
];

/**
 * Data access for ID applications.
 *
 * The interface exists for the same reason the auth one does: the ownership and
 * readiness rules have to be provable on a machine without PostgreSQL, so the service is
 * written against this shape and the tests hand it an in-memory fake.
 *
 * Two of these methods run inside a transaction, and they run inside it in the order the phase
 * plan fixed: `students` -> `id_applications` -> `student_documents`. {@link
 * ApplicationsRepository.createOrContinueDraft} holds the student's roster row before it asks
 * whether that student already has an editable application, because the answer to that question is
 * the one every other writer of this phase also has to give - Stage A refuses to open a request
 * while one exists, and the draft writer creates one only while none does. A read of a row nobody
 * else can be writing is a photograph; a read taken after `FOR UPDATE` on the student is a
 * guarantee, and the difference is two editable applications for one student.
 *
 * Nothing here takes `FOR UPDATE` *through* the application rows. The student lock already
 * serialises every writer that can put a new editable row into the world, and a status that moves
 * while this transaction runs is caught by the guarded UPDATE that writes it - the same mechanism
 * {@link ApplicationsRepository.markSubmitted} relies on, which is why no statement here locks a
 * range.
 */

export type ApplicationRow = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly studentId: string;
  readonly type: ApplicationType;
  readonly status: ApplicationStatus;
  /**
   * `student` - filed through the portal; `office` - typed in at the counter for a walk-in.
   *
   * Not a label: the two verified-account gates (this module's `markSubmitted`, and issuance) read it
   * and stand down when it says `office`, and `markSubmitted` reads it a second way - a request the
   * office filed is approved by the fact that the office filed it, so it lands past the review queue.
   */
  readonly source: ApplicationSource;
  readonly fullName: string;
  readonly grade: string | null;
  readonly section: string | null;
  readonly track: string | null;
  readonly cluster: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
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

/** Only the snapshot fields a student may still correct. */
export type ApplicationInformationPatch = {
  readonly grade?: string | null;
  readonly section?: string | null;
  readonly track?: string | null;
  readonly cluster?: string | null;
  readonly address?: string | null;
  readonly contactNumber?: string | null;
};

/**
 * The runner a read executes on: the pool, or the transaction whose locks it has to respect.
 *
 * The distinction is the whole point of {@link ApplicationsRepository.findEditableByStudent}
 * taking one. A lookup handed a transaction sees the rows that transaction is holding locks on;
 * the same lookup handed the pool is a read of whatever was committed when it ran, and a caller
 * inside a transaction has no way to tell the two apart from the result.
 */
export type ApplicationsExecutor = Knex | Knex.Transaction;

/** What `POST /applications` asks for: this student's editable application, created if none exists. */
export type DraftWrite = {
  readonly studentId: string;
  /**
   * Who is filing it, stamped onto the row when this call creates one.
   *
   * Only ever read on the create branch. A student who already holds an editable draft continues it
   * whoever is standing at the form now - the one-editable-application invariant does not have a
   * second half keyed on the source - and the service decides what to do with a row it did not stamp.
   */
  readonly source: ApplicationSource;
  /**
   * The values the form sent, or null when it sent nothing to correct. Null is what keeps a reopen
   * a reopen: the student who opens the form again gets their draft read back, not a write that
   * stamps `updated_at` on a row nobody touched.
   */
  readonly patch: ApplicationInformationPatch | null;
};

/** Every way the draft transaction can end, as a fact rather than an exception. */
export type DraftOutcome =
  | { readonly kind: 'created'; readonly application: ApplicationRow }
  | { readonly kind: 'continued'; readonly application: ApplicationRow }
  /**
   * The editable application the locked read found stopped being one before the guarded UPDATE ran
   * - a submission or a decision, which lock the application row and take no student lock. The
   *  caller was looking at a draft, so the answer is the reload hint, not a second application.
   */
  | { readonly kind: 'editable_lost'; readonly applicationId: string }
  /** The roster row the name snapshot comes from, read again under the same lock as everything else. */
  | { readonly kind: 'student_not_found' };

export type ApplicationListFilter = {
  readonly studentId?: string;
  readonly limit: number;
  readonly offset: number;
};

/**
 * One row of Recently Deleted.
 *
 * A narrower shape than `ApplicationView` on purpose. The screen that lists deleted requests answers
 * "what did I put here, and can I take it out of the system?", which is a name, a number, the stage it
 * stopped at and the three facts that tell the office how wide the purge reaches - whether a card was
 * cut from it, whether that card was itself superseded, and whether a replacement is still open on
 * either half. Address, contact number and the photographs are what the row still holds, not what the
 * decision needs, so they stay off the wire until a restore puts them back where they belong.
 */
export type DeletedRequestRow = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  readonly studentId: string;
  readonly studentNumber: string;
  readonly fullName: string;
  readonly status: ApplicationStatus;
  readonly submittedAt: Date | null;
  readonly deletedAt: Date;
  /** Null once the administrator who deleted it has themselves been deleted. */
  readonly deletedByFullName: string | null;
  /**
   * Whether a card was ever issued from this request, which is what the purge below takes with it.
   * Read beside the row so the folder can say so beforehand rather than after the button.
   */
  readonly hasCard: boolean;
  /**
   * Whether that card was itself replaced, which is one of the two things the purge refuses. The
   * successor is another request's plastic, and erasing this row would un-make where it came from.
   */
  readonly hasSuccessor: boolean;
  /**
   * Whether a replacement filing is still open on either half of this request - filed for its card, or
   * running through it as the application that filing created. Erasing one half would leave the other
   * describing a replacement that exists nowhere.
   */
  readonly hasOpenReplacement: boolean;
};

export type DeletedListResult = {
  readonly items: readonly DeletedRequestRow[];
  readonly total: number;
};

/** How the delete and the restore ended, told apart because the client's sentence differs. */
export type DeletionOutcome =
  'deleted' | 'already_deleted' | 'restored' | 'not_deleted' | 'missing';

/**
 * How the purge ended.
 *
 * `purged` carries the storage keys whose rows are gone, so the caller can remove the bytes after the
 * commit rather than before it: a purge that deleted files and then rolled back would have destroyed
 * photographs that the database still describes, and a purge that committed and failed on the disk
 * leaves recoverable orphans for the sweep to collect.
 */
export type PurgeOutcome =
  | {
      readonly kind: 'purged';
      readonly applicationNumber: string;
      readonly storageKeys: readonly string[];
      /**
       * Whether an issued card went with the request. The office's sentence differs: the paperwork
       * alone vanishing is a different act from a card being unmade.
       */
      readonly cardErased: boolean;
    }
  | { readonly kind: 'missing' }
  /** Not in Recently Deleted, so the purge was aimed at a request nobody deleted. */
  | { readonly kind: 'not_deleted' }
  /**
   * The card cut from this request is the predecessor of a card that still lives. Erasing it would
   * eat the row another request's card was made from.
   */
  | { readonly kind: 'has_successor' }
  /**
   * A replacement filed on one half of this request has not been resolved yet. The cascade erases the
   * ledger row, and an open row is the office's in-flight work: either the request that asked for a
   * new card, or the request created to answer it. Whichever half survives would describe a
   * replacement nothing records, so resolve the filing - reject or withdraw it - and purge again.
   */
  | { readonly kind: 'has_open_replacement' };

export type ApplicationListResult = {
  readonly items: readonly ApplicationRow[];
  readonly total: number;
};

/**
 * What one submit attempt produced, told apart at the row level rather than by a null.
 *
 * `not_editable` and `account_not_verified` both mean nothing was written, and the client has to be
 * told two different things: one is "this application already left your hands", the other is "you
 * were never allowed to send it". Collapsing them into a null is what made the second rule
 * impossible to state.
 */
export type SubmitOutcome =
  | { readonly kind: 'submitted'; readonly application: ApplicationRow }
  | { readonly kind: 'not_editable' }
  | {
      readonly kind: 'account_not_verified';
      /** Null when the roster row has no account at all - a record nobody can sign in as. */
      readonly accountStatus: StudentAccountStatus | null;
    };

export interface ApplicationsRepository {
  findById(applicationId: string): Promise<ApplicationRow | null>;
  /**
   * A draft the student can still work on: `draft` now, `needs_correction` after a send-back.
   *
   * The executor is required rather than optional because the only interesting question about this
   * row is whether it was settled when it was read. Called with a transaction, the answer is the
   * one that transaction's own locks produced; called with the pool, it is a fast path that has to
   * be re-read before anything is decided on it.
   */
  findEditableByStudent(
    executor: ApplicationsExecutor,
    studentId: string,
  ): Promise<ApplicationRow | null>;
  /**
   * Continue the student's editable application or create it, in one transaction that holds the
   * student's roster row while it decides.
   *
   * Splitting this across a read and a write is what produced two drafts for one student: nothing
   * in the schema makes `one editable application per student` true - there is no unique index on
   * that pair - so the only thing that can enforce it is a lock every creator takes.
   */
  createOrContinueDraft(write: DraftWrite): Promise<DraftOutcome>;
  list(filter: ApplicationListFilter): Promise<ApplicationListResult>;
  updateInformation(
    applicationId: string,
    patch: ApplicationInformationPatch,
  ): Promise<ApplicationRow | null>;
  /**
   * Draft or needs_correction -> submitted, in one transaction that also records the
   * transition. The status predicate is what makes a double-click on "Submit" harmless:
   * the second request updates zero rows instead of stamping a second submission time,
   * and the history row is written only when the update actually happened.
   *
   * The same transaction reads the student's account verdict, because the rule it enforces - an
   * unverified student has no submissions to make - is worth nothing if it is decided from a read
   * that a verification can overtake between the check and the write. The application row is already
   * locked here, so the account is read behind that lock and nothing is written unless the verdict
   * says the student may submit.
   *
   * A request the office stamped, submitted by an administrator, is the exception to both halves of
   * that paragraph, and it lands further along: no account verdict is asked for and the status is
   * `approved`, because the school ruled on 2026-11-26 that the desk which typed the form has already
   * verified what it says. The steps the request passed through are still recorded one history row at
   * a time, so the timeline of a counter request is indistinguishable from one a reviewer decided.
   */
  markSubmitted(applicationId: string, actor: TransitionActor): Promise<SubmitOutcome>;

  /**
   * The student's own account verdict, read without a lock.
   *
   * Only the ordering of the messages needs this: a student who is both unverified and incomplete
   * has to be told the first, because the second is work they cannot finish yet. The decision itself
   * is {@link ApplicationsRepository.markSubmitted}'s.
   */
  accountStatusOf(studentId: string): Promise<StudentAccountStatus | null>;

  /**
   * Records an administrator's decision: the status path it walks, the per-item verdicts,
   * who decided and what they said - in one transaction, so a decision is never half-stored.
   *
   * Returns null when the application is no longer in the status the decision was made from,
   * which is a second administrator answering the same queue item first.
   */
  recordDecision(decision: RecordedDecision): Promise<ApplicationRow | null>;

  /**
   * Take a request out of every workflow list, or put it back.
   *
   * Both are one column on one row, guarded by the row's own current mark, so a second delete is
   * answered `already_deleted` rather than stamping a fresh time on a request that was already put
   * away. Nothing here looks at `status`: a deletion is not a stage of the workflow, and a request
   * deleted at `submitted` comes back at `submitted` - the queue order it lost is the one it keeps.
   */
  markDeletion(applicationId: string, actorUserId: string): Promise<DeletionOutcome>;
  markRestoration(applicationId: string): Promise<DeletionOutcome>;
  listDeleted(filter: { limit: number; offset: number }): Promise<DeletedListResult>;
  /**
   * Remove the request and what was filed under it, in the state Recently Deleted holds it.
   *
   * One transaction, in the order the guards force: the tickets are set, then everything that names the
   * request or its card - the print log and the closed filings, then the card, then the filings created
   * through it, then the decisions - then the row, whose own deletion cascades the document rows it
   * owns. Every one of those links is `ON DELETE RESTRICT`, so the order is not tidiness; it is the only
   * order that commits.
   *
   * An issued card goes with the request. Two things do not: a card that was itself replaced, because
   * the successor would lose where it came from, and a filing that is still open, because resolving it
   * is the act that frees the other half.
   */
  purge(applicationId: string): Promise<PurgeOutcome>;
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
  grade: string | null;
  section: string | null;
  track: string | null;
  cluster: string | null;
  address: string | null;
  contact_number: string | null;
  submitted_at: Date | null;
  source: string;
  created_at: Date;
  updated_at: Date;
  photo_review_status: string;
  signature_review_status: string;
  info_review_status: string;
  reviewed_by: string | null;
  decision_reason: string | null;
  /** Read by the purge path, which is the only statement that wants a deleted row at all. */
  deleted_at: Date | null;
  deleted_by: string | null;
};

function toApplication(row: ApplicationDbRow): ApplicationRow {
  return {
    id: row.id,
    applicationNumber: row.application_number,
    studentId: row.student_id,
    type: row.type as ApplicationType,
    status: row.status as ApplicationStatus,
    source: row.source as ApplicationSource,
    fullName: row.full_name,
    grade: row.grade,
    section: row.section,
    track: row.track,
    cluster: row.cluster,
    address: row.address,
    contactNumber: row.contact_number,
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

/** The roster columns a draft creation reads, and the only reason it locks `students`. */
type StudentLockRow = {
  first_name: string;
  middle_name: string | null;
  last_name: string | null;
  deleted_at: Date | null;
};

/**
 * The name the application snapshots. The roster holds three columns and the card prints one line,
 * so a middle name that is blank - not merely absent - drops out rather than printing as a gap.
 */
function fullNameOf(student: StudentLockRow): string {
  return [student.first_name, student.middle_name, student.last_name]
    .filter((part) => part !== null && part.trim().length > 0)
    .join(' ');
}

/**
 * The student's editable application, read on the caller's runner.
 *
 * `ORDER BY created_at DESC` picks the newest, which is a tie-prone rule rather than a safe one:
 * `created_at` defaults to `now()`, the transaction start, so two drafts created by overlapping
 * transactions can carry the same timestamp and neither order is the intended one. Nothing here
 * resolves that tie by adding a second sort key, because the fix is to stop the second row from
 * existing - which is what the student lock in {@link createOrContinueDraft} is for. Once only one
 * editable row per student can be committed, the ordering stops mattering.
 */
async function findEditable(
  executor: ApplicationsExecutor,
  studentId: string,
): Promise<ApplicationRow | null> {
  const row = await executor('id_applications')
    .where({ student_id: studentId })
    // A deleted request is not the one the student is working on, and it is not the reason they
    // cannot start again: the office put this request away, so the student's next form is a new one.
    .whereNull('deleted_at')
    .whereIn('status', [...EDITABLE_STATUSES])
    .orderBy('created_at', 'desc')
    .first<ApplicationDbRow>();
  return row ? toApplication(row) : null;
}

/**
 * The programme the student states belongs to the application, and nowhere else.
 *
 * An earlier version of this file copied the answer onto the roster row as well, under the registrar's
 * names, so that a student who signed up without a course would still appear in the office's grouping
 * by course. The school has ruled against that: `students.course` is the course the registry imported,
 * and `"TechPro Track"` is not a course. The application is read directly wherever the programme is
 * needed - the card, the review queue, the student's own page - so the copy was never the only way to
 * see the answer, only a second place for it to be wrong.
 *
 * The roster's `course`, `year_level` and `grade_level` are written by the registrar's import and by
 * the student's own profile edit, and an application now changes none of them.
 */

/** The correctable columns, written only while the row is still in a status that allows it. */
async function applyInformationPatch(
  executor: ApplicationsExecutor,
  applicationId: string,
  patch: ApplicationInformationPatch,
): Promise<ApplicationRow | null> {
  const row = await executor('id_applications')
    .update({
      ...(patch.grade === undefined ? {} : { grade: patch.grade }),
      ...(patch.section === undefined ? {} : { section: patch.section }),
      ...(patch.track === undefined ? {} : { track: patch.track }),
      ...(patch.cluster === undefined ? {} : { cluster: patch.cluster }),
      ...(patch.address === undefined ? {} : { address: patch.address }),
      ...(patch.contactNumber === undefined ? {} : { contact_number: patch.contactNumber }),
    })
    .where({ id: applicationId })
    .whereIn('status', [...EDITABLE_STATUSES])
    .returning('*')
    .then((result) => (Array.isArray(result) ? result[0] : result) as ApplicationDbRow | undefined);

  if (!row) return null;

  return toApplication(row);
}

export function createApplicationsRepository(db: Knex): ApplicationsRepository {
  const applications = () => db('id_applications').whereNull('deleted_at');

  return {
    async findById(applicationId) {
      const row = await applications().where({ id: applicationId }).first<ApplicationDbRow>();
      return row ? toApplication(row) : null;
    },

    // One implementation behind both names: the guard the draft transaction reads through is the
    // same statement the interface exposes, so a caller that hands it its transaction cannot get a
    // different rule from a caller that hands it the pool.
    findEditableByStudent: findEditable,

    async createOrContinueDraft(write) {
      return db.transaction(async (trx) => {
        // Tier 1: the student's roster row. This lock is taken for what it prevents rather than for
        // the row it returns. `students` is the mutex every writer that can put an editable
        // application into the world acquires first - this one, and Stage A's `openStageA`, which
        // says so in its own header - so once it is held, the answer to the question below cannot
        // change underneath the write that acts on it. There is no unique index on
        // (student, editable) that could have said the same thing: `id_applications` has no
        // student-keyed unique constraint at all, and the partial index over `status <> 'draft'` is
        // non-unique, which is why a double create used to produce two drafts instead of an error.
        //
        // Deliberately unfiltered by `deleted_at`: a soft-deleted roster row is still that row, and
        // the lock is about the row. Whether the student exists is answered where it decides
        // something - the branch that has to write a name into a new application.
        const student = await trx('students')
          .where({ id: write.studentId })
          .forUpdate()
          .first<StudentLockRow>('first_name', 'middle_name', 'last_name', 'deleted_at');

        // The guard, re-read under that lock. This re-read is the half the defect was missing.
        const editable = await findEditable(trx, write.studentId);

        if (editable) {
          // Either this is the draft the form was already showing, or it is one that appeared while
          // this request waited for the lock - a second tab, or a Stage A that got in first. Both
          // mean the same thing to the student: continue the application they have, because they are
          // only allowed one.
          if (!write.patch) {
            return { kind: 'continued', application: editable } satisfies DraftOutcome;
          }

          const patched = await applyInformationPatch(trx, editable.id, write.patch);
          if (!patched) {
            // The row left the editable set between the two statements, which only a writer that
            // takes no student lock can do: submit and the review decision both move a status from
            // the application row alone. The student was looking at a draft, so the honest answer is
            // the reload hint rather than a fresh application whose photo they would have to retake.
            return { kind: 'editable_lost', applicationId: editable.id } satisfies DraftOutcome;
          }

          return { kind: 'continued', application: patched } satisfies DraftOutcome;
        }

        // Nothing editable, so this is a creation - and a creation snapshots a name it did not get
        // from the form.
        if (!student || student.deleted_at !== null) {
          return { kind: 'student_not_found' } satisfies DraftOutcome;
        }

        const created = await trx('id_applications')
          .insert({
            student_id: write.studentId,
            full_name: fullNameOf(student),
            // Whose request this is. The column has a SQL default too, and this says it anyway: a
            // row the office filed must not depend on which of the two statements forgot to name it.
            source: write.source,
            // As before, only the columns the caller controls. `application_number`, `status` and
            // the timestamps stay with their defaults, so neither the sequence nor the state machine
            // is steered from a request body.
            grade: write.patch?.grade ?? null,
            section: write.patch?.section ?? null,
            track: write.patch?.track ?? null,
            cluster: write.patch?.cluster ?? null,
            address: write.patch?.address ?? null,
            contact_number: write.patch?.contactNumber ?? null,
          })
          .returning('*')
          .then(
            (result) =>
              (Array.isArray(result) ? result[0] : result) as ApplicationDbRow | undefined,
          );

        if (!created) throw new Error('Application insert returned no row.');

        return { kind: 'created', application: toApplication(created) } satisfies DraftOutcome;
      });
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

    async updateInformation(applicationId, patch) {
      return applyInformationPatch(db, applicationId, patch);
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

        if (!current || !editableStatus(current.status)) return { kind: 'not_editable' };

        // The office's own request is the one application this gate has nothing to say about. A
        // walk-in at the counter has no login, and the school ruled that the desk files for them
        // anyway, so the stamp stands in for the verdict - but only in the hand that put it there:
        // a student who later registers and claims this row is back under the rule above, because
        // `accountStatus` is exactly the fact their own submission was always going to be judged on.
        //
        // Read behind the lock taken above, so a verification that lands while this transaction is
        // open is settled in one direction or the other rather than judged from a stale verdict.
        const filedAtCounter = current.source === 'office' && actor.role === 'admin';

        if (!filedAtCounter) {
          const account = await trx('student_accounts')
            .where({ student_id: current.student_id })
            .first<{ status: StudentAccountStatus }>();

          if (!account || account.status !== 'verified') {
            return { kind: 'account_not_verified', accountStatus: account?.status ?? null };
          }
        }

        // The same lock, and the same single UPDATE, answer the second question the advisor's ruling
        // of 2026-11-26 raised: what status does a request the office typed for itself land in? A
        // student's request stops at `submitted` because somebody has still to read it. Nobody has to
        // read the counter's - the administrator who sent it is the one who would have approved it -
        // so this writes the verdict as well as the submission, and the request goes to the print desk
        // instead of to the queue. The path is recorded step by step below, because that is what a
        // verdict looks like in `application_status_history`, and one UPDATE of the status column is
        // how the review screen writes a two-step path too.
        const path = filedAtCounter ? COUNTER_SUBMISSION_PATH : (['submitted'] as const);
        const landed = path[path.length - 1];
        if (!landed) throw new Error('A submission must name at least one status to move to.');

        const updated = await trx('id_applications')
          .update({
            status: landed,
            submitted_at: trx.fn.now(),
            // A submission is the start of a round, not the continuation of one. The verdicts
            // and the remark on this row describe what the administrator saw last time, and
            // after a send-back the student has replaced the photograph or corrected the
            // information they were refused - so leaving `photo_review_status: rejected`
            // standing would show a brand-new file as already judged, on the student's page and
            // on the queue both. Nothing is lost: the decision it came from stays in
            // `application_status_history`, which is where a decision is recorded for good.
            //
            // The counter's request is the submission that opens no round to be judged, so its
            // verdicts go the other way from pending: all three say approved, the way an approval
            // pressed on the review screen writes them.
            ...(filedAtCounter ? verdictsApproved() : verdictsToPending()),
            decision_reason: null,
            // Who is answerable for the verdict, which on this path is whoever stood at the desk.
            reviewed_by: filedAtCounter ? actor.userId : null,
          })
          .where({ id: applicationId })
          .returning('*')
          .then(
            (result) =>
              (Array.isArray(result) ? result[0] : result) as ApplicationDbRow | undefined,
          );

        if (!updated) return { kind: 'not_editable' };

        const entries: StatusHistoryWrite[] = [];
        let from = current.status;
        for (const to of path) {
          entries.push({
            applicationId,
            fromStatus: from,
            toStatus: to,
            changedBy: actor.userId,
            changedByRole: actor.role,
            reason: null,
          });
          from = to;
        }
        await appendStatusHistory(trx, entries);

        return { kind: 'submitted', application: toApplication(updated) };
      });
    },

    async accountStatusOf(studentId) {
      const account = await db('student_accounts')
        .where({ student_id: studentId })
        .first<{ status: StudentAccountStatus }>();

      return account?.status ?? null;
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

        // A request somebody put in Recently Deleted is not in the queue, so a decision arriving for
        // it came from a tab that has not re-read the list. Refused the same way a stale `fromStatus`
        // is: the caller's answer is "this was just taken away", not a verdict nobody can see.
        if (!current || current.deleted_at !== null || current.status !== decision.fromStatus) {
          return null;
        }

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

    async markDeletion(applicationId, actorUserId) {
      return deletionTransaction(db, applicationId, actorUserId, true);
    },

    async markRestoration(applicationId) {
      return deletionTransaction(db, applicationId, null, false);
    },

    async listDeleted({ limit, offset }) {
      // The join to `students` is a join because every application has a roster row behind it and a
      // list that could not name the student is not one an office can act on. `users` is left-joined:
      // `deleted_by` goes NULL when that administrator is deleted, and the request stays in the folder.
      const base = () =>
        db('id_applications')
          .join('students', 'students.id', 'id_applications.student_id')
          .leftJoin('users', 'users.id', 'id_applications.deleted_by')
          .whereNotNull('id_applications.deleted_at');

      const [rows, countRow] = await Promise.all([
        base()
          .clone()
          .select(
            'id_applications.id as application_id',
            'id_applications.application_number',
            'id_applications.student_id',
            'id_applications.full_name',
            'id_applications.status',
            'id_applications.submitted_at',
            'id_applications.deleted_at',
            'students.student_number',
            'users.full_name as deleted_by_full_name',
            // Read beside the row so the folder can say what the button will take, rather than the
            // operator finding out after clicking. The first is informational - the purge now erases
            // that card too. The other two are the purge's own refusals, looked up early: each is the
            // same RESTRICT the transaction meets, read from the row that would be stranded rather
            // than from this one.
            db.raw(
              'EXISTS (SELECT 1 FROM id_records WHERE id_records.application_id = id_applications.id) as has_card',
            ),
            db.raw(
              `EXISTS (
                 SELECT 1 FROM id_records succ
                  WHERE succ.replaced_from_record_id IN (
                    SELECT c.id FROM id_records c WHERE c.application_id = id_applications.id
                  )
               ) as has_successor`,
            ),
            db.raw(
              `EXISTS (
                 SELECT 1 FROM replacement_requests filing
                  WHERE filing.status = 'open'
                    AND (
                      filing.resulting_application_id = id_applications.id
                      OR filing.id_record_id IN (
                        SELECT c.id FROM id_records c WHERE c.application_id = id_applications.id
                      )
                    )
               ) as has_open_replacement`,
            ),
          )
          // Newest deletion first: the request put away a moment ago is the one the operator is
          // most likely here to take back.
          .orderBy('id_applications.deleted_at', 'desc')
          .limit(limit)
          .offset(offset) as unknown as Promise<DeletedDbRow[]>,
        base().clone().count('id_applications.id as count').first<{ count: string | number }>(),
      ]);

      return { items: rows.map(toDeletedRequest), total: Number(countRow?.count ?? 0) };
    },

    async purge(applicationId) {
      return db.transaction(async (trx) => {
        const current = await trx('id_applications')
          .where({ id: applicationId })
          .forUpdate()
          .first<ApplicationDbRow>();

        if (!current) return { kind: 'missing' } satisfies PurgeOutcome;
        // The folder is the only door to this path. A live request is not "the same thing with less
        // ceremony" - deleting it would skip the one step that made the destruction intentional.
        if (current.deleted_at === null) return { kind: 'not_deleted' } satisfies PurgeOutcome;

        // The card cut from this request, if one ever was. At most one row: `id_records` carries
        // UNIQUE (application_id), so the erase below never has to choose between two.
        const card = await trx('id_records')
          .where({ application_id: applicationId })
          .first<{ id: string }>('id');

        // The one thing an erase still refuses. A successor row is another request's plastic, and the
        // edge from it is the record of where that card came from - un-making this row would silently
        // move that card's history, which is why `replaced_from_record_id` is RESTRICTed.
        if (
          card &&
          (await trx('id_records').where({ replaced_from_record_id: card.id }).first('id'))
        ) {
          return { kind: 'has_successor' } satisfies PurgeOutcome;
        }

        // The second refusal, and the one that is not about plastic. An open filing is work the office
        // has not finished: rejecting or withdrawing it is what returns the other application to the
        // status it held. Erase the ledger row while it is still open and whichever half survives sits
        // at `replacement_requested` with nothing to resolve, or at its own stage with no record of
        // where it came from. Both deletions below name this request, so both are checked here.
        const openFiling = await trx('replacement_requests')
          .where({ status: 'open' })
          .where((query) => {
            query.where({ resulting_application_id: applicationId });
            if (card) query.orWhere({ id_record_id: card.id });
          })
          .first('id');

        if (openFiling) return { kind: 'has_open_replacement' } satisfies PurgeOutcome;

        // Gathered before the rows go, because the cascade is what removes them.
        const files = await trx('student_documents')
          .where({ application_id: applicationId })
          .select<{ storage_key: string }[]>('storage_key');

        // The tickets, held by this transaction and naming these rows alone. `SET LOCAL` is the
        // only form that cannot outlive the purge: `is_local` is true, so the value is gone at commit
        // or rollback, and no session on the pool can be left holding it for the next request.
        await trx.raw("select set_config('app.purge_of', ?, true)", [applicationId]);
        if (card) {
          await trx.raw("select set_config('app.purge_card_of', ?, true)", [card.id]);
        }

        // The card last in and first out: `id_print_events` is append-only and names it, and the
        // replacement ledger is RESTRICTed to it, so both are cleared before the row they point at.
        if (card) {
          await trx('id_print_events').where({ id_record_id: card.id }).del();
          await trx('replacement_requests').where({ id_record_id: card.id }).del();
          await trx('id_records').where({ id: card.id }).del();
        }

        // The other rows that name this request: filings already closed by the office or the student,
        // since the check above refused an open one. They go whether or not a card was ever cut. Each
        // filing's own application survives untouched - the request stands, only the statement that it
        // came from this one is erased.
        await trx('replacement_requests').where({ resulting_application_id: applicationId }).del();

        await trx('application_status_history').where({ application_id: applicationId }).del();

        // The documents go with it (`student_documents.application_id ... ON DELETE CASCADE`), and so
        // does anything a later phase hangs off this request that has not been named here - which is
        // why the byte removal belongs to the caller, after this transaction commits.
        await trx('id_applications').where({ id: applicationId }).del();

        return {
          kind: 'purged',
          applicationNumber: current.application_number,
          storageKeys: files.map((file) => file.storage_key),
          cardErased: card !== undefined,
        } satisfies PurgeOutcome;
      });
    },
  };
}

/** One row of Recently Deleted, as the joined query returns it. */
type DeletedDbRow = {
  application_id: string;
  application_number: string;
  student_id: string;
  student_number: string;
  full_name: string;
  status: string;
  submitted_at: Date | null;
  deleted_at: Date;
  deleted_by_full_name: string | null;
  has_card: boolean | string;
  has_successor: boolean | string;
  has_open_replacement: boolean | string;
};

function toDeletedRequest(row: DeletedDbRow): DeletedRequestRow {
  return {
    applicationId: row.application_id,
    applicationNumber: row.application_number,
    studentId: row.student_id,
    studentNumber: row.student_number,
    fullName: row.full_name,
    status: row.status as ApplicationStatus,
    submittedAt: row.submitted_at,
    deletedAt: row.deleted_at,
    deletedByFullName: row.deleted_by_full_name,
    hasCard: Boolean(row.has_card),
    hasSuccessor: Boolean(row.has_successor),
    hasOpenReplacement: Boolean(row.has_open_replacement),
  };
}

/**
 * Put a request away, or take it back out - the same lock, the same guard, one boolean apart.
 *
 * The mark is read and written under `FOR UPDATE` on the row, so two operators closing the same
 * request at the same moment get one `deleted` and one `already_deleted` rather than two timestamps
 * and no answer to "who moved this first". `deleted_by` travels with the mark because the folder shows
 * it, and the pair is written in one statement so a request is never away with nobody named.
 */
async function deletionTransaction(
  db: Knex,
  applicationId: string,
  actorUserId: string | null,
  away: boolean,
): Promise<DeletionOutcome> {
  return db.transaction(async (trx) => {
    const current = await trx('id_applications')
      .where({ id: applicationId })
      .forUpdate()
      .first<ApplicationDbRow>();

    if (!current) return 'missing';

    if (away) {
      if (current.deleted_at !== null) return 'already_deleted';
      await trx('id_applications')
        .where({ id: applicationId })
        .update({ deleted_at: trx.fn.now(), deleted_by: actorUserId });
      return 'deleted';
    }

    if (current.deleted_at === null) return 'not_deleted';
    // Both columns clear together. A restore that left `deleted_by` standing would show the request
    // in the queue with a deletion attributed to somebody beside it.
    await trx('id_applications')
      .where({ id: applicationId })
      .update({ deleted_at: null, deleted_by: null });
    return 'restored';
  });
}
