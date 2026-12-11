import type { Knex } from 'knex';
import {
  HANDED_OVER_ID_RECORD_STATUSES,
  ID_RECORD_LIVE_STATUSES,
  isCardStampRows,
  isOicSignatureCells,
  isPrincipalSignature,
  PRINTABLE_ID_RECORD_STATUSES,
  type ApplicationSource,
  type ApplicationStatus,
  type ApplicationType,
  type CardBackDefaults,
  type CardFraming,
  type CardStampRow,
  type IdRecordIssueType,
  type IdRecordStatus,
  type PrincipalSignature,
  type PrintEventResult,
  type StudentAccountStatus,
  type UserRole,
} from '@rh-sti/shared';

import { appendStatusHistory } from '../review/history.js';

/**
 * Data access for the card itself.
 *
 * `id_records` had exactly one writer before this file - Stage C's issuance - and one surface that
 * told anybody about a card at all. Group 4 adds the first-issue writer, the administrator's queue
 * and the student's own `/me`, which is the third place in this codebase that has to answer the
 * same two questions: *whose card is this* and *may this card exist*.
 *
 * Two different keys answer them, and the difference is the substance of this file:
 *
 * - **Ownership is read through the card's application.** `id_records.student_id` has no foreign
 *   key by decision, so it is a copy of a fact; `id_applications.student_id` has one. Every display
 *   read below joins, and every `IdRecordRow.studentId` is the application's student - so a row
 *   whose copy names somebody else can never be shown to that somebody else as their card, and
 *   never be filtered into their queue slice.
 * - **The live-card rule is read from `id_records.student_id`, because that is what the database
 *   enforces.** `id_records_one_live_per_student` is a partial unique index over that column, so a
 *   row whose copy claims a student blocks that student's next card whatever its application says.
 *   A pre-check keyed on the join would predict an insert the index then refuses; this one predicts
 *   what actually happens, and the classification below reports the same column for the owner,
 *   which is why the two keys cannot disagree about a conflict.
 *
 * Lock order is the approved one - `id_records`, then `students`, then `id_applications` - with the
 * tier 1 phase in a single statement and the tier 3 phase as one statement per id in ascending
 * order, exactly as issuance does it. Nothing here locks through a join: a statement that took an
 * application lock before the student lock would invert the order every other writer keeps.
 *
 * A writer starts at the first tier it *writes*, which is why the three methods here do not take the
 * same locks. `createFirstIssue` writes the application as well as the card, so it walks all three
 * tiers. `recordPrint` writes the card and its print log and nothing else, so it takes the card
 * lock alone: no application row, no application history, and no queue behind a review that has
 * nothing to do with the sheet of paper being fed through the machine. `markReadyForRelease` writes
 * the card and one application, so it takes those two locks and no student lock - the tier it skips
 * is the one it leaves alone, which is the same reason printing skips both. `releaseRecord` writes
 * exactly what readiness writes plus the three attribution columns on the card itself, so it takes
 * exactly the locks readiness takes.
 *
 * `deactivateRecord` writes the card alone, and takes two locks. Tier 1 is the object being closed.
 * Tier 3 is not written but is held, because the ownership question the withdrawal is judged on -
 * does this card belong to the student its application says - can only be answered from a locked pair,
 * and an answer that cannot be contradicted before the write is the point of taking it. No method here
 * reaches tier 4: the owner's ruling of 2026-11-24 took the ledger read out of the withdrawal, because
 * a card the student reports lost is lost whatever a request says, and the request that was opened
 * first is the report. Skipping tier 2 has release's reason - nothing writes `students`.
 */

export type IdRecordRow = {
  readonly id: string;
  /** The number printed on the card, copied from the verified roster row. Not unique. */
  readonly idNumber: string;
  /** Whose card this is, read through the application - see the header. */
  readonly studentId: string;
  readonly applicationId: string;
  readonly issueType: IdRecordIssueType;
  readonly replacedFromRecordId: string | null;
  readonly status: IdRecordStatus;
  /**
   * How the desk framed the two pictures printed on this card, or `null` for a picture nobody has
   * framed. Part of the card rather than of the print attempt, because it is a property of the sheet
   * of paper: every reprint of this row prints the same way, and a reprint has no attempt of its own
   * to carry it.
   */
  readonly framing: IdRecordFraming;
  /**
   * What the office wrote on the back of this card: the signatory, their signature, the stamped grid.
   *
   * Beside the framing rather than inside it, because the two are answered by different questions -
   * where the pictures sit, and who signed - and travel on different requests. `null` in any of its
   * three parts means the school's standing answer, which is what every card printed before this
   * column existed still prints.
   */
  readonly cardBack: IdRecordCardBack;
  /**
   * The Learner Reference Number the desk keyed for this card, or `null` for one nobody recorded.
   *
   * Part of the card rather than of the print attempt, like the framing: it is a fact about the sheet
   * of paper the office has in hand, and the student looking at their virtual ID is reading the same
   * number the plastic carries. `null` is not "this student has no LRN" - it means the number went out
   * before anyone wrote it down, which is the state of every card released before the column existed.
   */
  readonly lrn: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/**
 * The two framings a card carries, as one object.
 *
 * `null` is not `{ zoom: 1, offsetX: 0, offsetY: 0 }`. The two print identically, but the first says
 * the student's own crop went straight to the card and the second says an administrator looked at it
 * and left it there - which is the difference between a picture nobody judged and a judgement. The
 * columns are nullable for that reason, and the whole-transform-or-nothing CHECK is what keeps the
 * pair from arriving half-made.
 */
export type IdRecordFraming = {
  readonly photo: CardFraming | null;
  readonly signature: CardFraming | null;
};

/**
 * The three things the office writes on the back, as one object.
 *
 * Each part is `null` on its own terms and the three have nothing to do with each other: a card whose
 * registrar stamped this term's initials keeps the signature it was signed with, and a card renamed to
 * a new Principal keeps whatever grid it had. That is why they are three columns and three `null`s
 * rather than one document with one absence - and why the desk sends all three on every save, so a
 * part it did not show is never the part that gets erased.
 *
 * `principalSignature` is ink rather than a picture of ink: strokes of unit-space points, which the
 * card replays at whatever width the signatory band gives it. See `card-back.ts`.
 */
export type IdRecordCardBack = {
  readonly principalName: string | null;
  readonly principalSignature: PrincipalSignature | null;
  readonly stampRows: readonly CardStampRow[] | null;
};

/** One row of the administrator's queue: the card, and enough of its owner to triage it. */
export type IdRecordQueueRow = IdRecordRow & {
  readonly studentNumber: string;
  readonly fullName: string;
  readonly applicationNumber: string;
  readonly applicationStatus: ApplicationStatus;
  /** `student_accounts.status`, and `null` when the owner never registered an account. */
  readonly accountStatus: StudentAccountStatus | null;
  /**
   * The live RFID credential on the holder, and `null` when they wear none.
   *
   * A fact about the *person*, joined from `rfid_assignments` on the application's student: the two
   * pipelines never write each other's rows, and the owner's ruling of 2026-11-23 is that the card
   * desk and the release shelf both say what the tag says. Which credential it is travels as its id
   * and nothing else - the number, whole or otherwise, stays on the register's own surface.
   */
  readonly rfidAssignmentId: string | null;
};

/** The application a first-issue card would be cut from, with the roster row behind it. */
export type IssueCandidate = {
  readonly applicationId: string;
  readonly studentId: string;
  readonly status: ApplicationStatus;
  readonly type: ApplicationType;
  /** `students.student_number`, which is what `id_number` is written from. */
  readonly studentNumber: string;
  /** `students.deleted_at`, unfiltered: issuance refuses a withdrawn row rather than losing it. */
  readonly deletedAt: Date | null;
  /** `student_accounts.status`, and `null` when the student has never registered an account. */
  readonly accountStatus: StudentAccountStatus | null;
  /**
   * `id_applications.source`. The counter's own request is the one application a card is cut from
   * without an account to verify - the walk-in has no login, and the office that typed the form is
   * the verification. See `createFirstIssue`, which reads the same column under the row lock.
   */
  readonly source: ApplicationSource;
};

/** The student's own applications, as `/me` describes them. */
export type StudentApplicationRow = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly type: ApplicationType;
  readonly status: ApplicationStatus;
  readonly submittedAt: Date | null;
  readonly createdAt: Date;
};

/** The roster summary `/me` returns. Nothing a student has not already seen on their own page. */
export type MeStudentRow = {
  readonly id: string;
  readonly studentNumber: string;
  readonly fullName: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
};

export type IdRecordFilter = {
  /**
   * Any card status at all, including the closed ones: this is the office's inventory, not a work queue.
   *
   * `handed_over` is not a status and never lands on a row. It is the Released IDs register's question
   * - has this card left the counter - which is three statuses wide, because a hand-over survives both
   * ways a card can afterwards stop being current.
   */
  readonly status?: IdRecordStatus | 'handed_over';
  readonly studentId?: string;
  /**
   * Whether the holder wears a live RFID credential, for the surfaces that work one way or the other.
   *
   * Absent means "not asked", which is every desk that does not care: the release shelf wants a printed
   * card whether or not it has been tagged, while the register's tagging list wants only the ones that
   * have not. It is a question about the *person* - the credential is joined on the application's
   * student, not on this card - which is why `tagged` can name a card the office has not handed over.
   */
  readonly rfid?: 'tagged' | 'untagged';
  /** Part of a student number, a name, a card number or a request number. See {@link queue}. */
  readonly search?: string;
  readonly limit: number;
  readonly offset: number;
};

export type IdRecordQueueResult = {
  readonly items: readonly IdRecordQueueRow[];
  readonly total: number;
};

/**
 * The roster row behind a request that is waiting to be cut, in the fields the print desk opens a
 * card with.
 *
 * Not {@link MeStudentRow}: `/me` assembles one name, because a student reading their own record has
 * nothing to correct, while a desk about to cut a card prints the three parts the roster holds and
 * has to be able to see a snapshot that disagrees. `accountStatus` travels because issuance asks for
 * it - an unverified account is a blocker the desk names rather than one it discovers by clicking.
 */
export type WaitingStudentRow = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly accountStatus: StudentAccountStatus | null;
};

/**
 * One approved first-issue request that has produced no card, and the unit of the waiting list.
 *
 * The application is the subject and there is no card row to describe - that is what the row is
 * about. The six predicates that put a request here are stated on `waitingToPrintQuery`, the read
 * below that applies them, and each is one precondition `createFirstIssue` checks under a lock, so a
 * listed request is a request the desk can act on.
 */
export type WaitingToPrintRow = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  /** `id_applications.source`: the counter's own request is the one with no account behind it. */
  readonly source: ApplicationSource;
  /**
   * The submission the approval was judged on, and never absent.
   *
   * `id_applications_submitted_at_check` allows a NULL only for `draft`, `cancelled` and `rejected`,
   * so an approved row has a timestamp by the same rule that puts it in the review queue.
   */
  readonly submittedAt: Date;
  readonly student: WaitingStudentRow;
};

/**
 * The waiting list is a page, and one text search: which requests are waiting is not a caller's
 * choice, but which slice of them the desk is looking at is.
 */
export type WaitingToPrintFilter = {
  readonly limit: number;
  readonly offset: number;
  /** narrows the page; it never widens it - the six waiting predicates hold either way. */
  readonly search?: string;
};

export type WaitingToPrintResult = {
  readonly items: readonly WaitingToPrintRow[];
  readonly total: number;
};

/**
 * The first-issue write. It carries the two ids the pre-read named and the actor's snapshot, and
 * nothing else: the number, the owner and the application's verdict are re-read under the lock, so
 * a stale pre-read can put neither a card in the wrong name nor a card on an application that was
 * never approved. The snapshot travels with it because the application move this write makes is
 * recorded as a transition, and a transition is only attributable if the caller names who made it.
 */
export type FirstIssueWrite = {
  readonly applicationId: string;
  readonly studentId: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
};

export type FirstIssueOutcome =
  | { readonly kind: 'created'; readonly record: IdRecordRow }
  /**
   * The application already has a card. Returned rather than refused, and checked before
   * eligibility, because a re-POST after a success is not a request that became illegal - the
   * application may well have moved on to `for_printing` in the meantime.
   */
  | { readonly kind: 'already_created'; readonly record: IdRecordRow }
  /** The student holds a live card cut from a different application. */
  | { readonly kind: 'student_has_live_card'; readonly record: IdRecordRow }
  | {
      readonly kind: 'ineligible';
      readonly status: ApplicationStatus;
      readonly type: ApplicationType;
    }
  | { readonly kind: 'application_not_found' }
  /** The locked application names a student row that is not there; an FK says it cannot be. */
  | { readonly kind: 'student_not_found'; readonly studentId: string }
  /**
   * The roster row exists and is the application's owner, but the registry has withdrawn it.
   *
   * Not folded into {@link student_not_found}: that one is an alarm about a row the foreign key says
   * cannot be missing, and this is a row that is deliberately kept - `COMMENT ON TABLE students`
   * says ID history must survive its deletion. The office can act on this one, by restoring the
   * student, and cannot act on that one at all.
   */
  | { readonly kind: 'student_deleted'; readonly studentId: string }
  /**
   * The student is on the roster and alive, but is not a verified account holder.
   *
   * `accountStatus` is `null` when no `student_accounts` row exists at all: a roster entry that has
   * never registered is a different thing for the office to fix than a student whose verification is
   * still pending, was refused, or has since been disabled - and the CHECK on that column is what
   * makes those four the whole vocabulary.
   */
  | {
      readonly kind: 'student_not_verified';
      readonly studentId: string;
      readonly accountStatus: StudentAccountStatus | null;
    }
  /** The locked application belongs to a different student than the pre-read said. */
  | { readonly kind: 'application_disagreed'; readonly studentId: string };

/**
 * The print attempt: which card went through the machine, what came out, and who was standing
 * there. Nothing else. The status the attempt is judged against and the number it gets are read
 * from the locked row, so a caller cannot make two attempts claim to be the same pass of the same
 * sheet, and cannot write the card's own status into the request that is supposed to report it.
 */
export type PrintWrite = {
  readonly recordId: string;
  readonly result: PrintEventResult;
  /** Non-blank when `printed_failed`, which the request schema enforces before this write runs. */
  readonly note: string | null;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
};

/** One row of the print log, as the response describes it. */
export type PrintEventRow = {
  readonly id: string;
  readonly idRecordId: string;
  readonly attempt: number;
  readonly result: PrintEventResult;
  readonly note: string | null;
  readonly occurredAt: Date;
};

/**
 * The four answers a print attempt can get. The first three all wrote an event and carry it, plus
 * the card as it now stands; the last two wrote nothing at all.
 *
 * `printed` is the one that also moves the card, and it is the only case where the two are the same
 * statement. `reprint_recorded` and `failure_recorded` leave the card where it was - a reprint is an
 * additional attempt, not a reversal, and a jam is a fact about the machine rather than a new state
 * of the card.
 */
export type PrintOutcome =
  | { readonly kind: 'printed'; readonly record: IdRecordRow; readonly event: PrintEventRow }
  | {
      readonly kind: 'reprint_recorded';
      readonly record: IdRecordRow;
      readonly event: PrintEventRow;
    }
  | {
      readonly kind: 'failure_recorded';
      readonly record: IdRecordRow;
      readonly event: PrintEventRow;
    }
  /** A card in `released`, `replaced` or `deactivated`. Refused before the log, so no row is added. */
  | { readonly kind: 'not_printable'; readonly status: IdRecordStatus }
  | { readonly kind: 'record_not_found' };

/**
 * The readiness request: which card the office says is ready to hand over, and who was standing at
 * the desk when they said it. The two statuses the write moves are read from the locked rows, never
 * from here, so a caller cannot describe a card's state in the request that is supposed to change it.
 */
export type ReadyWrite = {
  readonly recordId: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
};

/**
 * The application half of the readiness answer, and the only three columns of it the office needs:
 * which application moved, the number it is filed under, and where it stands now.
 *
 * Release returns the same three columns from the same locked row: the shape is what a caller of a
 * two-row write can act on, and it is identical for both of them.
 */
export type ReadyApplicationRow = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly status: ApplicationStatus;
};

/**
 * The nine answers a readiness request can get.
 *
 * `ready` wrote three rows - the card, the application, and one transition - and `already_ready`
 * wrote none: the two of them are what makes a double-click a 200 rather than a duplicate of
 * history. The next two are the refusals the office can act on without help: a card that has not
 * been through the printer, a card with nothing but jams on its log, an application whose verdict is
 * not one readiness moves from.
 *
 * The last four are not refusals at all. A card with no application, a card whose owner copy
 * disagrees with its application, and a pair where only one side is ready are states the schema says
 * cannot exist, and a request that reaches one of them has found a bug rather than met a rule.
 */
export type ReadyOutcome =
  | {
      readonly kind: 'ready';
      readonly record: IdRecordRow;
      readonly application: ReadyApplicationRow;
    }
  | {
      readonly kind: 'already_ready';
      readonly record: IdRecordRow;
      readonly application: ReadyApplicationRow;
    }
  | { readonly kind: 'card_not_releasable'; readonly status: IdRecordStatus }
  | { readonly kind: 'no_successful_print'; readonly status: IdRecordStatus }
  | {
      readonly kind: 'application_not_releasable';
      readonly cardStatus: IdRecordStatus;
      readonly applicationStatus: ApplicationStatus;
    }
  | { readonly kind: 'record_not_found' }
  | {
      readonly kind: 'application_not_found';
      readonly applicationId: string;
    }
  | {
      readonly kind: 'student_disagreed';
      readonly cardStudentId: string;
      readonly applicationStudentId: string;
    }
  | {
      readonly kind: 'split_state';
      readonly cardStatus: IdRecordStatus;
      readonly applicationStatus: ApplicationStatus;
    };

/**
 * The hand-over: which card left the office, and who gave it. As with readiness, neither status is
 * supplied - both are read from the locked rows - and the actor is the only part of the row this
 * write could not already see.
 */
export type ReleaseWrite = {
  readonly recordId: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
};

/**
 * The seven answers a release request can get.
 *
 * `released` wrote four values across three rows - the card's status and its three attribution
 * columns, the application's status, and one transition - and `already_released` wrote none. The
 * middle two are the refusals the office can act on: a card that was never declared ready, and an
 * application that is not where a card being handed over leaves it.
 *
 * The last three are not refusals. A card with no application, a pair whose copies disagree about
 * who the student is, and a card and an application that disagree about whether the hand-over
 * happened are states this module's own transactions cannot commit, so a request that reaches one
 * has found a bug rather than met a rule - the same reading readiness gives the same three.
 *
 * No answer carries the release metadata. `IdRecordView` is the shape every surface uses to describe
 * a card, and `released_at` is not a property of the card a queue or a student page needs; the office
 * that wants it reads the row, which is what the tests do.
 */
export type ReleaseOutcome =
  | {
      readonly kind: 'released';
      readonly record: IdRecordRow;
      readonly application: ReadyApplicationRow;
    }
  | {
      readonly kind: 'already_released';
      readonly record: IdRecordRow;
      readonly application: ReadyApplicationRow;
    }
  | { readonly kind: 'card_not_releasable'; readonly status: IdRecordStatus }
  | {
      readonly kind: 'application_not_releasable';
      readonly cardStatus: IdRecordStatus;
      readonly applicationStatus: ApplicationStatus;
    }
  | { readonly kind: 'record_not_found' }
  | {
      readonly kind: 'application_not_found';
      readonly applicationId: string;
    }
  | {
      readonly kind: 'student_disagreed';
      readonly cardStudentId: string;
      readonly applicationStudentId: string;
    }
  | {
      readonly kind: 'split_state';
      readonly cardStatus: IdRecordStatus;
      readonly applicationStatus: ApplicationStatus;
    };

/**
 * The withdrawal: which card the office stopped, and who was standing at the desk when they did.
 * As with the hand-over, the status the write moves is read from the locked row, and the request
 * carries no reason - there is nothing for a caller to explain about an act the row already
 * attributes, and no column that would hold one if they did.
 */
export type DeactivateWrite = {
  readonly recordId: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
};

/**
 * The six answers a deactivation request can get.
 *
 * `deactivated` wrote one row - the card's status and its three withdrawal columns - and
 * `already_deactivated` wrote none, which is what makes a double-clicked button one withdrawal
 * restated rather than two. `card_not_deactivable` is the only refusal, and it sends the caller to the
 * card: it never left the office, or a replacement already closed it. Whether a replacement request is
 * open is no longer one of the questions - the owner's ruling of 2026-11-24 - so the ledger appears
 * nowhere here, is not read under any lock, and is left exactly as the student filed it.
 *
 * The last two are the same pair release reports: a card with no application, and a card whose copy
 * of the owner disagrees with the application behind it. Nothing about withdrawal makes either half
 * of that less of a bug, and a card closed in the wrong name is the failure the check refuses to
 * write.
 *
 * No answer carries the withdrawal metadata. `IdRecordView` is the shape every surface uses to
 * describe a card, and the office that needs `deactivated_at` is looking at the record, which the
 * queue and the tests read.
 */
export type DeactivateOutcome =
  | { readonly kind: 'deactivated'; readonly record: IdRecordRow }
  | { readonly kind: 'already_deactivated'; readonly record: IdRecordRow }
  | { readonly kind: 'card_not_deactivable'; readonly status: IdRecordStatus }
  | { readonly kind: 'record_not_found' }
  | {
      readonly kind: 'application_not_found';
      readonly applicationId: string;
    }
  | {
      readonly kind: 'student_disagreed';
      readonly cardStudentId: string;
      readonly applicationStudentId: string;
    };

/**
 * The framing write: which card, and where its two pictures now sit.
 *
 * Both pictures are named on every call, and `null` is a value rather than an absence. The desk
 * edits the face and the signature in one section with one Save button, so a request that said only
 * "the photo moved" would have to mean "and the signature stays", which is a third state a caller
 * can get wrong. `null` means unframe: back to the student's own crop, which is the one thing the
 * desk can always undo and the reason the columns are nullable rather than defaulted.
 */
export type FramingWrite = {
  readonly recordId: string;
  readonly photo: CardFraming | null;
  readonly signature: CardFraming | null;
};

/**
 * The three answers a framing request can get.
 *
 * `framed` wrote the six columns; `record_not_found` wrote nothing and is the 404 the other card
 * routes give for the same words. `card_not_frameable` is the refusal the office can act on, and it
 * carries the status because the status is the whole answer: a card that has left the office, or
 * that a replacement superseded, is not a card anyone is going to look at on a screen again.
 *
 * No integrity alarms, unlike the writers above it. Framing reads one row and writes the same row,
 * so there is no second copy of the owner to disagree with, no application to have vanished and no
 * ledger to have moved underneath it - the same shape `recordPrint` has for the same reason.
 */
export type FramingOutcome =
  | { readonly kind: 'framed'; readonly record: IdRecordRow }
  | { readonly kind: 'card_not_frameable'; readonly status: IdRecordStatus }
  | { readonly kind: 'record_not_found' };

/**
 * The back write: which card, and what its back now says.
 *
 * Three values, always all three, `null` included - {@link FramingWrite}'s reasoning extended to one
 * more field. The desk edits a name, a drawing and a grid in one section with one Save, so "leave the
 * other two alone" is not a state this request can be in, and a body that could say it would be a
 * body that says it by accident.
 */
export type BackWrite = {
  readonly recordId: string;
  readonly principalName: string | null;
  readonly principalSignature: PrincipalSignature | null;
  readonly stampRows: readonly CardStampRow[] | null;
};

/**
 * The three answers a back request can get, with the same shape as the framing's.
 *
 * `card_not_editable` is the framing's `card_not_frameable` under the name of the action that raises
 * it: the same three closed statuses, for the same reason that a card which has left the office is not
 * a card anyone is going to look at on a screen again.
 */
export type BackOutcome =
  | { readonly kind: 'back_saved'; readonly record: IdRecordRow }
  | { readonly kind: 'card_not_editable'; readonly status: IdRecordStatus }
  | { readonly kind: 'record_not_found' };

/**
 * The LRN write: which card, and what number its box carries.
 *
 * `null` is the desk saying the card has no recorded number, which is the same sentence the column
 * held before anyone typed one - {@link FramingWrite}'s use of `null` as a value rather than an
 * absence, in a field that has only one part.
 */
export type LrnWrite = {
  readonly recordId: string;
  readonly lrn: string | null;
};

/**
 * The three answers an LRN request can get - and, unlike framing and the back, no refusal by status.
 *
 * A number the office typed is a fact about a card that exists somewhere: `released` cards have one
 * printed on them and `deactivated` ones had one, which is exactly when the office is most likely to
 * be asked it. The framing and the back close at those statuses because a picture nobody can preview
 * cannot be checked; an LRN is checked against the roster and against the plastic, both of which the
 * office has in front of them.
 *
 * `lrn_taken` is the one refusal this write makes, and it is a refusal about a *person*: the owner's
 * ruling of 2026-11-24 is that a Learner Reference Number identifies one learner, so a number already
 * keyed onto another learner's card cannot be keyed onto this one. The answer carries the other
 * learner's student number because that is what the office has to look up to see who is wrong - the
 * number it typed, or the two roster rows that should be one.
 */
export type LrnOutcome =
  | { readonly kind: 'lrn_saved'; readonly record: IdRecordRow }
  | { readonly kind: 'lrn_taken'; readonly studentNumber: string }
  | { readonly kind: 'record_not_found' };

/**
 * The school's standing back, as one row - and one row is the whole point, so the shared type is
 * reused rather than restated. The signatory's *name* is not among the three it holds: a card's
 * `principal_name` falls back to the print desk's standing signatory, which is a word on the plastic
 * rather than a mark somebody makes at a desk.
 */
export type StandingCardBack = CardBackDefaults;

export interface IdRecordsRepository {
  /** The card an application produced, unlocked. One application, one card, by `id_records_application_unique`. */
  findByApplicationId(applicationId: string): Promise<IdRecordRow | null>;
  /** Every card the student's applications produced, newest first - all of `/me`'s history. */
  listByStudent(studentId: string): Promise<readonly IdRecordRow[]>;
  /** The student's live card, unlocked, for the service's pre-check. The locked read has the last word. */
  findLiveByStudent(studentId: string): Promise<IdRecordRow | null>;
  /** The application and the roster row a first-issue card would be cut from, unlocked. */
  findIssueCandidate(applicationId: string): Promise<IssueCandidate | null>;
  /** Group 4's writer: one `id_records` row for one approved first-issue application. */
  createFirstIssue(write: FirstIssueWrite): Promise<FirstIssueOutcome>;
  /**
   * Group 2's writer: one print attempt at one card, and the card's status when the attempt is the
   * first successful one. Locks the card and nothing else - see the method's comment.
   */
  recordPrint(write: PrintWrite): Promise<PrintOutcome>;
  /**
   * Group 5D's writer: the office's word that a printed card may now be handed over, and the
   * application that produced it moves with it. Locks the card and its application - the pair, and
   * nothing above them - see the method's comment.
   */
  markReadyForRelease(write: ReadyWrite): Promise<ReadyOutcome>;
  /**
   * Group 6B's writer: the card leaves the office. `released` on both halves, the three attribution
   * columns on the card, and one transition - locks the same pair readiness locks, in the same order.
   */
  releaseRecord(write: ReleaseWrite): Promise<ReleaseOutcome>;
  /**
   * Phase 6C's writer: the office takes a card the student is holding out of circulation. One row
   * moves - the card, with its withdrawal status and its three attribution columns - and the
   * application, its history and the ledger are read under locks and left exactly as they were.
   */
  deactivateRecord(write: DeactivateWrite): Promise<DeactivateOutcome>;
  /**
   * The desk's framing of the two pictures on a card. One row moves - the card's six framing
   * columns - and the card, its application and the print log are left exactly as they were. Locks
   * the card and nothing else, for `recordPrint`'s reason: this is a fact about the sheet of paper.
   */
  setFraming(write: FramingWrite): Promise<FramingOutcome>;
  /**
   * What the office wrote on the back of a card. One row moves - the card's three back columns - and
   * exactly the rest of the row, including its two framings, is left as it was. The locks are
   * {@link setFraming}'s, for the same object and the same reason: a signatory and a stamped year are
   * facts about this sheet of paper.
   */
  setBack(write: BackWrite): Promise<BackOutcome>;
  /**
   * The Learner Reference Number printed on a card. One column moves, and the card, its application
   * and the print log are left as they were; {@link setFraming}'s lock on the card row, one lock above
   * it - the number itself - and no status that refuses the write: see {@link LrnOutcome}.
   */
  setLrn(write: LrnWrite): Promise<LrnOutcome>;
  /**
   * The school's standing back, unlocked. Four absences when the table holds no row, which is the
   * same answer as a row nobody has filled in and the reason nothing is seeded on the day this runs.
   */
  standingBack(): Promise<StandingCardBack>;
  /**
   * Replace the school's standing back - one row, whichever of its four parts moved.
   *
   * There is no `record_not_found` and no status to refuse: this is not a card, and an office cannot
   * hand over a setting. The write creates the row the first time and overwrites it after that.
   */
  writeStandingBack(write: StandingCardBack): Promise<StandingCardBack>;
  /** The administrator's queue, filtered and paginated. */
  queue(filter: IdRecordFilter): Promise<IdRecordQueueResult>;
  /**
   * Approved first-issue requests that have produced no card, oldest submission first - the hand-off
   * the print desk works down.
   *
   * A read of `id_applications`, not of `id_records`: the thing on this list is a request whose card
   * has not been cut, so most rows have no card row to join. It mirrors the preconditions issuance
   * checks rather than inventing a rule of its own, which is why every row is one the desk can act
   * on and none is a dead end.
   */
  waitingToPrint(filter: WaitingToPrintFilter): Promise<WaitingToPrintResult>;
  /** The caller's own roster row and applications, for `/me`. Keyed by the caller, never by input. */
  meRows(
    studentId: string,
  ): Promise<{ student: MeStudentRow | null; applications: readonly StudentApplicationRow[] }>;
}

/** `id_records` alone, as the tier 1 lock and the idempotent conflict read return it. */
type RawCardDbRow = {
  id: string;
  id_number: string;
  student_id: string;
  application_id: string;
  issue_type: string;
  replaced_from_record_id: string | null;
  status: string;
  /** Twelve digits or `null`, exactly as the CHECK keeps them - no separators to turn around. */
  lrn: string | null;
  created_at: Date;
  updated_at: Date;
} & FramingDbColumns &
  CardBackDbColumns;

/**
 * The six framing columns, as the driver hands them over.
 *
 * `numeric` arrives as a string, not a number - the same reason `id_print_events.attempt` is counted
 * defensively - so a framing read back from the database has to be turned around before it means
 * anything to the renderer. A `null` is the desk having never touched that picture, which is not the
 * same row of the table as `1.00 / 0.00 / 0.00` and prints the same card.
 */
type FramingDbColumns = {
  photo_zoom: string | null;
  photo_offset_x: string | null;
  photo_offset_y: string | null;
  signature_zoom: string | null;
  signature_offset_x: string | null;
  signature_offset_y: string | null;
};

/**
 * The three back columns, as the driver hands them over.
 *
 * The two `jsonb` ones arrive already parsed - the driver reads `json`/`jsonb` into JS values, so
 * unlike `numeric` there is no string to turn around. That is also why they are `unknown` rather than
 * the shape the code wants: a `jsonb` column can hold anything the CHECK did not refuse, and the CHECK
 * bounds the size of a signature rather than the value of a coordinate. {@link toCardBack} is where
 * the two documents either are the shapes `card-back.ts` describes or become absent.
 */
type CardBackDbColumns = {
  principal_name: string | null;
  principal_signature: unknown;
  stamp_rows: unknown;
};

/**
 * The three columns of `card_back_defaults`, as the driver hands them over.
 *
 * The same `unknown` for the same reason: `jsonb` arrives parsed, and what it was parsed into is only
 * bounded in size by the table's own CHECKs. {@link toStandingBack} is where each one either is the
 * document `card-back.ts` describes or is absent.
 */
type StandingBackDbColumns = {
  principal_signature: unknown;
  oic_signature: unknown;
  stamp_rows: unknown;
  oic_cells: unknown;
};

/** The same card with its application's owner and the roster number, for the display surfaces. */
type CardDbRow = RawCardDbRow & { application_student_id: string };

type CardDetailDbRow = CardDbRow & {
  student_number: string;
  full_name: string;
  application_number: string;
  application_status: string;
  account_status: string | null;
  /** The scalar subquery's answer: `rfid_assignments.id` of the owner's live credential, else null. */
  rfid_assignment_id: string | null;
};

type CandidateDbRow = {
  id: string;
  student_id: string;
  status: string;
  type: string;
  student_number: string;
  deleted_at: Date | null;
  account_status: string | null;
  source: string;
};

/**
 * One row of the waiting list, as the driver hands it over.
 *
 * The joined columns are the ones `findIssueCandidate` reads for the same purpose, plus the two the
 * desk prints in the row itself. There is no `EXISTS` among them: the live card that used to be
 * reported is now a predicate of the read, so a row that arrives here has no card to report about.
 */
type WaitingToPrintDbRow = {
  id: string;
  application_number: string;
  source: string;
  submitted_at: Date;
  student_id: string;
  student_number: string;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  course: string | null;
  year_level: string | null;
  account_status: string | null;
};

/** The one column of `student_accounts` the issuance gate reads. */
type AccountStatusDbRow = { status: string };

type ApplicationDbRow = {
  id: string;
  student_id: string;
  application_number: string;
  type: string;
  status: string;
  submitted_at: Date | null;
  created_at: Date;
  source: string;
};

type LockedApplicationDbRow = Pick<
  ApplicationDbRow,
  'id' | 'student_id' | 'status' | 'type' | 'source'
>;

/** The locked application as the readiness write reads it: the number is for the answer, not the guard. */
type ReadyApplicationDbRow = Pick<
  ApplicationDbRow,
  'id' | 'student_id' | 'application_number' | 'status'
>;

/** One row of `id_print_events`, as the insert returns it. */
type PrintEventDbRow = {
  id: string;
  id_record_id: string;
  attempt: string | number;
  result: string;
  note: string | null;
  occurred_at: Date;
};

type StudentDbRow = {
  id: string;
  student_number: string;
  first_name: string;
  middle_name: string;
  last_name: string;
  course: string | null;
  year_level: string | null;
  /**
   * Read because issuance decides on it: a roster row the registry has withdrawn is still a row, and
   * `students` has no status column that could say so more than once. Every other module reaches this
   * table through `students()` in the students repository, which filters the column away in SQL;
   * issuance reads the locked row itself, so it filters here, where the refusal can name it.
   */
  deleted_at: Date | null;
};

/** The same three parts every other surface assembles a name from. */
function displayName(row: StudentDbRow): string {
  return [row.first_name, row.middle_name, row.last_name]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join(' ');
}

function isLive(status: string): boolean {
  return (ID_RECORD_LIVE_STATUSES as readonly string[]).includes(status);
}

/** Whether the printer will take this card. See `PRINTABLE_ID_RECORD_STATUSES` for the rule. */
function isPrintable(status: string): boolean {
  return (PRINTABLE_ID_RECORD_STATUSES as readonly string[]).includes(status);
}

/**
 * The application statuses readiness moves from.
 *
 * `for_printing` is the one every new card arrives through - the application has produced a card, so
 * the work is on the printer rather than in the queue. `rfid_assigned` is the legacy one: before
 * Phase 5D an administrator recorded an RFID scan between those two, and rows written under that
 * lifecycle still sit in the database with that status. Leaving it out of this list would strand
 * them, because readiness is the only action that moves a card's application forward.
 */
const READY_SOURCE_APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  'for_printing',
  'rfid_assigned',
];

function isReadySource(status: string): boolean {
  return READY_SOURCE_APPLICATION_STATUSES.includes(status as ApplicationStatus);
}

/**
 * The application statuses release moves from.
 *
 * There is one, and it is the only one there can be: readiness writes both halves of the
 * `ready_for_release` pair in a single transaction, so the office standing at a card it is about to
 * hand over is standing at an application that readiness moved beside it. `rfid_assigned` keeps its
 * place in the readiness list because a legacy row can only move forward through that door; release
 * is not a door a card that never went through readiness can be handed over from, and a request that
 * tries gets the answer that says so rather than a write that invents the readiness it skipped.
 */
const RELEASE_SOURCE_APPLICATION_STATUSES: readonly ApplicationStatus[] = ['ready_for_release'];

function isReleaseSource(status: string): boolean {
  return RELEASE_SOURCE_APPLICATION_STATUSES.includes(status as ApplicationStatus);
}

/**
 * The card statuses that have not been handed over.
 *
 * `releaseRecord` is the only writer of an application `released`, and it writes the card's
 * `released` in the same transaction, so an application that says the card was given cannot sit
 * behind one of these three: the card has not reached the branch of this method that moves a pair,
 * and no other request moves either half past it.
 *
 * `replaced` and `deactivated` are deliberately absent, and that is the whole narrowness of the
 * rule. Closing a card keeps the hand-over on the row - 6B-A's third CHECK branch exists to say a
 * card that left the office and was later withdrawn still records who gave it - so an application
 * `released` beside a closed card is the ordinary history of a card that was handed over and then
 * disowned, not a database that disagrees with itself. The office's refusal is the right answer
 * there, and an alarm would be a false one.
 */
const PRE_RELEASE_CARD_STATUSES: readonly IdRecordStatus[] = [
  'pending_print',
  'printed',
  'ready_for_release',
];

function isPreReleaseCard(status: string): boolean {
  return PRE_RELEASE_CARD_STATUSES.includes(status as IdRecordStatus);
}

/**
 * Where the application of a card that has already been handed over is allowed to sit.
 *
 * `released` is the pair as the hand-over left it, and it is what a second click is replaying.
 * `replacement_requested` is the same fact one step on: Stage A suspends the application and leaves
 * the card at `released` on purpose, so "this card was given to the student, and they have since
 * asked for another" is a live pair this API produces, not a contradiction. Everything else beside a
 * released card - an application still at `approved`, or one `replaced` by a card that is not this
 * one - is a state no workflow commits, and is reported as what it is.
 */
const RELEASED_CARD_APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  'released',
  'replacement_requested',
];

function followsRelease(status: string): boolean {
  return RELEASED_CARD_APPLICATION_STATUSES.includes(status as ApplicationStatus);
}

/**
 * The card statuses a withdrawal moves from.
 *
 * There is one, and it is the only one there can be: `deactivated` is the office taking a card back
 * out of circulation, which is a sentence about a card the student is holding. `pending_print`,
 * `printed` and `ready_for_release` are still the office's own - printing, readiness and the
 * withdrawal are three different acts on a card that has not left, and closing one of those on the
 * shelf would erase the difference. `replaced` was already closed by the issuance that superseded it,
 * and `deactivated` is the fact this call restates rather than repeats.
 *
 * The list is deliberately not derived from {@link PRE_RELEASE_CARD_STATUSES} or from
 * `ID_RECORD_LIVE_STATUSES`: the live set includes the shelf statuses, and the release rule's
 * `replaced` exclusion is about a hand-over that genuinely happened. Neither is the question a
 * withdrawal asks.
 */
const DEACTIVATABLE_CARD_STATUSES: readonly IdRecordStatus[] = ['released'];

function isDeactivatable(status: string): boolean {
  return DEACTIVATABLE_CARD_STATUSES.includes(status as IdRecordStatus);
}

/**
 * One picture's framing, read back.
 *
 * All three numbers or none. The CHECK makes a half framing un-storable, so a `null` here means what
 * it should: nobody framed this picture. Reading them independently would turn a missing axis into a
 * `NaN` in a CSS transform, which is a card that prints in the wrong place and a console that says
 * nothing about it.
 */
function toFraming(
  zoom: string | null,
  offsetX: string | null,
  offsetY: string | null,
): CardFraming | null {
  if (zoom === null || offsetX === null || offsetY === null) return null;
  return { zoom: Number(zoom), offsetX: Number(offsetX), offsetY: Number(offsetY) };
}

/**
 * The back of the card, read back.
 *
 * Each of the three is checked against the same predicate the request was checked with, and one that
 * fails is read as absent rather than half-rendered. The reason is not paranoia about the writer -
 * that route validates - but about the column: `jsonb` keeps whatever the CHECK allowed, and the
 * CHECK bounds how *big* a signature may be, not whether its coordinates are on the pad. A document
 * from outside the API that does not describe ink is a card that should print no ink, which is the
 * same outcome as `null` and a great deal better than a path with `NaN` in it.
 */
function toCardBack(row: CardBackDbColumns): IdRecordCardBack {
  return {
    principalName: row.principal_name,
    principalSignature: isPrincipalSignature(row.principal_signature)
      ? row.principal_signature
      : null,
    stampRows: isCardStampRows(row.stamp_rows) ? row.stamp_rows : null,
  };
}

/** The card, as this module describes it. `ownerStudentId` is passed in rather than read from the
 * row, because which half is authoritative differs by call: the application's student for anything
 * a person will look at, and the column for the conflict the index is about to enforce.
 */
function toRow(row: RawCardDbRow, ownerStudentId: string): IdRecordRow {
  return {
    id: row.id,
    idNumber: row.id_number,
    studentId: ownerStudentId,
    applicationId: row.application_id,
    issueType: row.issue_type as IdRecordIssueType,
    replacedFromRecordId: row.replaced_from_record_id,
    status: row.status as IdRecordStatus,
    framing: {
      photo: toFraming(row.photo_zoom, row.photo_offset_x, row.photo_offset_y),
      signature: toFraming(row.signature_zoom, row.signature_offset_x, row.signature_offset_y),
    },
    cardBack: toCardBack(row),
    lrn: row.lrn ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toQueueRow(row: CardDetailDbRow): IdRecordQueueRow {
  return {
    ...toRow(row, row.application_student_id),
    studentNumber: row.student_number,
    fullName: row.full_name,
    applicationNumber: row.application_number,
    applicationStatus: row.application_status as ApplicationStatus,
    accountStatus: (row.account_status as StudentAccountStatus | null) ?? null,
    rfidAssignmentId: row.rfid_assignment_id ?? null,
  };
}

/**
 * The request the desk is waiting to cut, with the roster row it would print.
 *
 * The name is left in three parts rather than assembled like `/me` does it, because this row is read
 * by the screen that cuts the card: `direct-preparation.ts` builds the printed name from the
 * application snapshot and falls back to these three, and a list that arrived with one string has
 * thrown away the fallback it is the source of.
 */
function toWaitingRow(row: WaitingToPrintDbRow): WaitingToPrintRow {
  return {
    applicationId: row.id,
    applicationNumber: row.application_number,
    source: row.source as ApplicationSource,
    submittedAt: row.submitted_at,
    student: {
      id: row.student_id,
      studentNumber: row.student_number,
      firstName: row.first_name,
      middleName: row.middle_name,
      lastName: row.last_name,
      course: row.course,
      yearLevel: row.year_level,
      accountStatus: (row.account_status as StudentAccountStatus | null) ?? null,
    },
  };
}

function firstOf<T>(result: T | T[] | undefined): T | undefined {
  return Array.isArray(result) ? result[0] : result;
}

/**
 * The print event, with the attempt number as a number.
 *
 * `attempt` is an `integer`, which the driver hands over unquoted; counting it defensively is the
 * same `Number(...)` the paginated reads do for `count`, and it keeps a change of column type from
 * turning a JSON number into a JSON string in the response.
 */
function toEvent(row: PrintEventDbRow): PrintEventRow {
  return {
    id: row.id,
    idRecordId: row.id_record_id,
    attempt: Number(row.attempt),
    result: row.result as PrintEventResult,
    note: row.note,
    occurredAt: row.occurred_at,
  };
}

/**
 * The six framing columns, in the order the two pictures appear on the card.
 *
 * One list, spread into both select lists, because a framing the read forgets is a framing the desk
 * sets and then watches vanish on the next repaint - and the renderer cannot tell that from a card
 * nobody framed.
 */
const FRAMING_COLUMNS: readonly (keyof FramingDbColumns)[] = [
  'photo_zoom',
  'photo_offset_x',
  'photo_offset_y',
  'signature_zoom',
  'signature_offset_x',
  'signature_offset_y',
];

/**
 * The write side of {@link FRAMING_COLUMNS}: an unframed picture is six NULLs, not six zeroes.
 *
 * `null` has to reach the column as `null`, because the CHECK's first branch - and the student's own
 * crop, and the desk's Reset button - all three mean "nobody framed this", and `1.00 / 0.00 / 0.00`
 * means somebody did and left it alone.
 */
function framingColumns(
  framing: Pick<FramingWrite, 'photo' | 'signature'>,
): Record<keyof FramingDbColumns, number | null> {
  return {
    photo_zoom: framing.photo?.zoom ?? null,
    photo_offset_x: framing.photo?.offsetX ?? null,
    photo_offset_y: framing.photo?.offsetY ?? null,
    signature_zoom: framing.signature?.zoom ?? null,
    signature_offset_x: framing.signature?.offsetX ?? null,
    signature_offset_y: framing.signature?.offsetY ?? null,
  };
}

/**
 * The three back columns, in the order they are answered on the card.
 *
 * The same argument {@link FRAMING_COLUMNS} makes: one list, spread into both select lists, so a read
 * cannot forget the signature while remembering the name and hand the desk a card that looks unsigned
 * and then save that emptiness back over the ink.
 */
const BACK_COLUMNS: readonly (keyof CardBackDbColumns)[] = [
  'principal_name',
  'principal_signature',
  'stamp_rows',
];

/**
 * The write side of {@link BACK_COLUMNS}, with one trap handled.
 *
 * The two documents go to the driver as their own JSON text. A JS object would be serialised the same
 * way, but a JS *array* is turned into a PostgreSQL array literal - `{a,b,c}`, which is not the JSON
 * array `principal_signature` holds - and the difference only shows up as a parse error on the way in.
 *
 * `null` on every one of them is the same statement it is on the framing columns: this card prints the
 * school's standing answer, which is not the same fact as an empty one and is the only thing the desk
 * can always go back to.
 */
function backColumns(
  write: Pick<BackWrite, 'principalName' | 'principalSignature' | 'stampRows'>,
): Record<keyof CardBackDbColumns, string | null> {
  return {
    principal_name: write.principalName,
    principal_signature:
      write.principalSignature === null ? null : JSON.stringify(write.principalSignature),
    stamp_rows: write.stampRows === null ? null : JSON.stringify(write.stampRows),
  };
}

/** {@link BACK_COLUMNS} for the school's own row, with no name: the standing back has nothing to
 * fall back to, because it *is* the fallback. */
const STANDING_BACK_COLUMNS: readonly (keyof StandingBackDbColumns)[] = [
  'principal_signature',
  'oic_signature',
  'stamp_rows',
  'oic_cells',
];

/**
 * The standing back, read back - with one difference from {@link toCardBack} that matters.
 *
 * A card with no row has no back, so `toCardBack` is never handed `undefined`. The school's row, by
 * contrast, genuinely may not exist yet: nothing seeds it, and the first day after this migration is
 * a day nobody has signed anything. All four absent is the same answer an empty row gives, so the
 * caller does not have to know which of the two happened.
 */
function toStandingBack(row: StandingBackDbColumns | undefined): StandingCardBack {
  const principal = row?.principal_signature;
  const oic = row?.oic_signature;
  const rows = row?.stamp_rows;
  const cells = row?.oic_cells;

  return {
    principalSignature: isPrincipalSignature(principal) ? principal : null,
    oicSignature: isPrincipalSignature(oic) ? oic : null,
    stampRows: isCardStampRows(rows) ? rows : null,
    // Boxes the renderer cannot name are read as no choice at all, which is the first Initials cell of
    // the first row - the same card the school printed the day before this column was added. An empty
    // array is not this branch: it names nothing on purpose, and prints the ink nowhere.
    oicCells: isOicSignatureCells(cells) ? cells : null,
  };
}

/** The write side of {@link STANDING_BACK_COLUMNS}, with {@link backColumns}' JSON-text trap handled
 * the same way - the two documents are arrays of strokes, and an array the driver turns into a
 * PostgreSQL array literal is a row the CHECK refuses. */
function standingBackColumns(
  write: StandingCardBack,
): Record<keyof StandingBackDbColumns, string | null> {
  return {
    principal_signature:
      write.principalSignature === null ? null : JSON.stringify(write.principalSignature),
    oic_signature: write.oicSignature === null ? null : JSON.stringify(write.oicSignature),
    stamp_rows: write.stampRows === null ? null : JSON.stringify(write.stampRows),
    // The same trap as the two documents above it, and the empty list travels through it the same way:
    // `[]` stringified is jsonb that means *nowhere*, while the same value handed over unstringified is
    // an argument PostgreSQL cannot cast.
    oic_cells: write.oicCells === null ? null : JSON.stringify(write.oicCells),
  };
}

/**
 * The columns the display reads share. Qualified, so the join cannot make them ambiguous, and
 * without `id_records.student_id`: every reader of these surfaces wants the owner, and the only
 * column that can be trusted to name one is the application's.
 */
const CARD_COLUMNS = [
  'id_records.id',
  'id_records.id_number',
  'id_records.application_id',
  'id_records.issue_type',
  'id_records.replaced_from_record_id',
  'id_records.status',
  'id_records.lrn',
  ...FRAMING_COLUMNS.map((column) => `id_records.${column}`),
  ...BACK_COLUMNS.map((column) => `id_records.${column}`),
  'id_records.created_at',
  'id_records.updated_at',
  'id_applications.student_id as application_student_id',
];

/** The columns the conflict read needs, none of them qualified because no join is involved. */
const RAW_CARD_COLUMNS = [
  'id',
  'id_number',
  'student_id',
  'application_id',
  'issue_type',
  'replaced_from_record_id',
  'status',
  'lrn',
  ...FRAMING_COLUMNS,
  ...BACK_COLUMNS,
  'created_at',
  'updated_at',
];

/**
 * The learner who already owns a number, when that learner is not the one this card belongs to.
 *
 * Answers `null` for "key it", which is the common case and the reason the question is asked inside
 * {@link IdRecordsRepository.setLrn}'s transaction rather than before it: an answer read outside the
 * write's own commit is a fact about the instant it was read, and two desks keying the same number at
 * the same moment both read an empty register.
 *
 * The lock is taken before the read, on the number rather than on either card, because the rule is
 * about a person and a person has no row in this transaction to hold. `hashtext` is a 32-bit key, so
 * two different numbers can share one lock: that makes a writer wait for a decision that was never
 * about its own digits, which costs a moment and no correctness, because the read below matches the
 * number itself.
 *
 * The owner is the *application's*, not the card's copy. That is the key every display surface of this
 * register reports, the one `id_records_one_live_per_student` is not built over, and the only thing a
 * replacement card is guaranteed to share with the card it superseded - which is the pair the rule must
 * let through, since a learner who lost a card keeps their number and the office types it again.
 */
async function lrnOfAnotherLearner(
  trx: Knex.Transaction,
  write: { readonly recordId: string; readonly applicationId: string; readonly lrn: string },
): Promise<string | null> {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [write.lrn]);

  // `id_applications.student_id` is NOT NULL with a RESTRICT reference, so a card row always has an
  // owner to compare against; a card whose application is gone is a row the schema cannot hold.
  const owner = await trx('id_applications')
    .select('student_id')
    .where({ id: write.applicationId })
    .first<{ student_id: string }>();
  if (!owner) throw new Error(`Card LRN write found no application ${write.applicationId}.`);

  // Every status, closed ones included: a number a learner was handed once is theirs whether the
  // plastic is in their pocket, in the office's drawer or in the bin. No status belongs in this
  // predicate, which is the same reason `setLrn` has no status guard.
  const holder = await trx('id_records as other')
    .join('id_applications as other_app', 'other_app.id', 'other.application_id')
    .join('students as other_student', 'other_student.id', 'other_app.student_id')
    .where('other.lrn', write.lrn)
    .whereNot('other.id', write.recordId)
    .whereNot('other_app.student_id', owner.student_id)
    .limit(1)
    .first<{ student_number: string }>();

  return holder?.student_number ?? null;
}

export function createIdRecordsRepository(db: Knex): IdRecordsRepository {
  /**
   * A card joined to the application that produced it.
   *
   * The join is inner and cannot drop a row: `id_records.application_id` is NOT NULL with a RESTRICT
   * reference to `id_applications`, so a card without an application is not a row this database can
   * hold. No `forUpdate()` anywhere in here - locking is `createFirstIssue`'s business.
   */
  function cardQuery() {
    return db('id_records')
      .join('id_applications', 'id_applications.id', 'id_records.application_id')
      .select(...CARD_COLUMNS);
  }

  /**
   * A card cut from the request the waiting-list row is about.
   *
   * Correlated, and so a fresh builder per use: the clause asks about whichever `id_applications` row
   * the outer select is on, which a value cannot express.
   */
  function cardOfThisRequest() {
    return db('id_records')
      .where('id_records.application_id', db.ref('id_applications.id'))
      .select(db.raw('1'));
  }

  /**
   * A card cut from the request the waiting-list row is about and not yet taken to the printer.
   *
   * The second door on the desk. `already_created` answers a re-pressed Prepare with this very card,
   * so a request behind one is a request the desk can still act on; a card that has been printed is
   * not, and `for_printing` on its own cannot tell the two apart - it survives printing until the
   * RFID tagging moves it on.
   */
  function unprintedCardOfThisRequest() {
    return db('id_records')
      .where('id_records.application_id', db.ref('id_applications.id'))
      .where('id_records.status', 'pending_print')
      .select(db.raw('1'));
  }

  /**
   * A live card belonging to the student the waiting-list row is about, from other paperwork.
   *
   * `id_records.student_id` and the live statuses, which is exactly `findLiveByStudent`'s question and
   * the collision `createFirstIssue` refuses with `student_has_live_card` - hence the last clause,
   * which sets that request's own card aside. Without it, the card this row produced would be the
   * thing that hid the row that produced it.
   */
  function liveCardOfStudent() {
    return db('id_records')
      .where('id_records.student_id', db.ref('id_applications.student_id'))
      .whereIn('id_records.status', [...ID_RECORD_LIVE_STATUSES])
      .whereNot('id_records.application_id', db.ref('id_applications.id'))
      .select(db.raw('1'));
  }

  async function lockApplications(
    trx: Knex.Transaction,
    applicationIds: readonly string[],
  ): Promise<ReadonlyMap<string, LockedApplicationDbRow>> {
    const locked = new Map<string, LockedApplicationDbRow>();
    for (const applicationId of [...new Set(applicationIds)].sort()) {
      const row = await trx('id_applications')
        .where({ id: applicationId })
        .forUpdate()
        .first<LockedApplicationDbRow>();
      if (row) locked.set(applicationId, row);
    }
    return locked;
  }

  return {
    async findByApplicationId(applicationId) {
      const row = await cardQuery()
        .where('id_records.application_id', applicationId)
        .first<CardDbRow>();
      return row ? toRow(row, row.application_student_id) : null;
    },

    async listByStudent(studentId) {
      // Newest first, so `/me` reads as "the card I have now, then the ones before it".
      const rows = (await cardQuery()
        .where('id_applications.student_id', studentId)
        .orderBy('id_records.created_at', 'desc')
        .orderBy('id_records.id', 'desc')) as unknown as CardDbRow[];

      return rows.map((row) => toRow(row, row.application_student_id));
    },

    async findLiveByStudent(studentId) {
      // Keyed on the column the partial index is built over, and reading that column back as the
      // owner: this is the row the insert would collide with, whatever its application says.
      const row = await db('id_records')
        .where({ student_id: studentId })
        .whereIn('status', [...ID_RECORD_LIVE_STATUSES])
        .orderBy('created_at', 'desc')
        .first<RawCardDbRow>();

      return row ? toRow(row, row.student_id) : null;
    },

    async findIssueCandidate(applicationId) {
      const row = await db('id_applications')
        .join('students', 'students.id', 'id_applications.student_id')
        // Left, for the same reason the review queue leaves it: a roster entry that has never
        // registered still owns an application, and "no account yet" is the answer the refusal has to
        // be able to give. An inner join would turn it into a 404 about the application.
        .leftJoin('student_accounts', 'student_accounts.student_id', 'students.id')
        .where('id_applications.id', applicationId)
        // A request the office put in Recently Deleted produces no card. This is the read that answers
        // "may I cut a card from this paperwork", so the mark belongs on it and not on the card-driven
        // transactions below: a card that already exists stays releasable, printable and deactivatable
        // whatever happened to the request that produced it.
        .whereNull('id_applications.deleted_at')
        .select(
          'id_applications.id',
          'id_applications.student_id',
          'id_applications.status',
          'id_applications.type',
          'students.student_number',
          'students.deleted_at',
          'student_accounts.status as account_status',
          'id_applications.source',
        )
        .first<CandidateDbRow>();

      return row
        ? {
            applicationId: row.id,
            studentId: row.student_id,
            status: row.status as ApplicationStatus,
            type: row.type as ApplicationType,
            studentNumber: row.student_number,
            deletedAt: row.deleted_at,
            accountStatus: (row.account_status as StudentAccountStatus | null) ?? null,
            source: row.source as ApplicationSource,
          }
        : null;
    },

    async createFirstIssue(write) {
      return db.transaction(async (trx) => {
        // Tier 1, one statement: the card this application already produced, if any, and every card
        // whose own row names this student. Both are questions the insert has to answer before it
        // runs, and splitting them across two statements would be a second ordering to keep in step
        // with issuance, which locks the card it supersedes first.
        const held = ((await trx('id_records')
          .select(...RAW_CARD_COLUMNS)
          .where((builder) => {
            void builder
              .where('application_id', write.applicationId)
              .orWhere('student_id', write.studentId);
          })
          .forUpdate()
          .orderBy('id', 'asc')) ?? []) as RawCardDbRow[];

        // Tier 2: the student - both because `id_number` comes from this row and because it is the
        // mutex every other writer in this phase takes before it touches an application.
        const student = await trx('students')
          .where({ id: write.studentId })
          .forUpdate()
          .first<StudentDbRow>();

        // Tier 3: the applications the held cards and this write name, one statement each, ascending.
        const applications = await lockApplications(trx, [
          write.applicationId,
          ...held.map((card) => card.application_id),
        ]);

        const application = applications.get(write.applicationId);
        if (!application) {
          return { kind: 'application_not_found' } satisfies FirstIssueOutcome;
        }
        if (!student) {
          return {
            kind: 'student_not_found',
            studentId: application.student_id,
          } satisfies FirstIssueOutcome;
        }

        // Integrity before eligibility, the order a resolution and an issuance both use: a row that
        // disagrees with the pre-read is not something the office can fix by approving again.
        if (application.student_id !== write.studentId) {
          return {
            kind: 'application_disagreed',
            studentId: application.student_id,
          } satisfies FirstIssueOutcome;
        }

        const existing = held.find((card) => card.application_id === write.applicationId);
        if (existing) {
          // The application's own student, now that it is locked and confirmed to be the caller's.
          return {
            kind: 'already_created',
            record: toRow(existing, application.student_id),
          } satisfies FirstIssueOutcome;
        }

        const status = application.status as ApplicationStatus;
        const type = application.type as ApplicationType;
        if (status !== 'approved' || type !== 'new') {
          // A `replacement` application is not eligible here whatever its status: its card is cut by
          // issuance, from the ledger that names the card it supersedes. Two writers for one card is
          // how a chain gets a fork.
          //
          // Checked before the live-card question, in this order and no other, because the service
          // asks the same two questions from unlocked reads in front of the transaction. An
          // application that is both ineligible and belongs to a student who already holds a card
          // has to get the same refusal either way, and "approve it first" is the half the office can
          // act on without deciding what to do with the card it already issued.
          //
          // One refusal needs a question asked first, because Phase 5C gave it a false negative: the
          // tier 1 scan found no card for this application, then this transaction waited on the
          // student lock, and the writer it waited behind committed both the card and the
          // `approved -> for_printing` move. The application now reads `for_printing` and the answer
          // below would be "approve it again" - about a card the office is already printing. So the
          // idempotent question is re-read here, the same one the service asks in front of this
          // transaction: is there already a card for this application? A plain SELECT, deliberately,
          // because the ladder is an ordering of locks and a read takes none.
          const settled = await trx('id_records')
            .where({ application_id: write.applicationId })
            .first<RawCardDbRow>();
          if (settled) {
            return {
              kind: 'already_created',
              record: toRow(settled, application.student_id),
            } satisfies FirstIssueOutcome;
          }

          return { kind: 'ineligible', status, type } satisfies FirstIssueOutcome;
        }

        // The student's own half of eligibility: the application is the review queue's verdict, and
        // student is the registry's, and a card needs both. Placed after the application guard and
        // before the live-card one, because the service asks the same three questions from unlocked
        // reads in front of this transaction and a refusal has to be the same sentence either way;
        // and after `already_created`, so a card that exists is still restated to a caller whose
        // student has since lost their verification - the card is a fact, and this is not the
        // request that un-makes it.
        if (student.deleted_at !== null) {
          // Compared rather than filtered out of the lock, because the row is the thing the foreign
          // key guarantees the application points at, and a refusal that says what to do about it has
          // to have read it. `students` has no status column: `deleted_at` is the whole of what the
          // roster knows about a withdrawn student, and `COMMENT ON TABLE students` keeps the row
          // precisely because ID history must survive it.
          return { kind: 'student_deleted', studentId: student.id } satisfies FirstIssueOutcome;
        }

        // The account, under its own lock. `student_accounts.status` is the only verification this
        // schema has - `student_accounts_verification_coherent` ties it to a who-and-when, and no
        // other column or table records the fact - so the gate reads it and nothing else. Taking the
        // row lock is what makes the answer survive to the commit: `recordAccountDecision` writes
        // this row, the login and the student's tokens, and this lock is the one all three must
        // wait behind, so a decision landed while this transaction ran cannot slip past the gate.
        // The position - after the student and the application, before the live-card question - is
        // where the pre-read already asks. It cannot be inverted: the decision writer takes the
        // login before the account, and never reaches for the student or the application this
        // transaction already holds, so the two can only queue on the account row.
        //
        // The counter's own request skips it, and the stamp is the whole of the reason: an office
        // application is typed by an administrator with the student standing at the desk, so there is
        // no account for a verdict to be recorded against and no verdict to wait for. That is one
        // condition and no actor clause, because the route that reaches here is already admin-only -
        // unlike leaving draft, which a student and an administrator can both ask for and therefore
        // has to check who is asking. Reading the column from the locked application, not from the
        // pre-read, is what keeps the exemption from being something a request can claim: the row
        // holds `source` under the same `FOR UPDATE` that holds its status.
        if (application.source !== 'office') {
          const account = await trx('student_accounts')
            .where({ student_id: student.id })
            .forUpdate()
            .first<AccountStatusDbRow>('status');

          if (!account || account.status !== 'verified') {
            return {
              kind: 'student_not_verified',
              studentId: student.id,
              accountStatus: (account?.status as StudentAccountStatus | undefined) ?? null,
            } satisfies FirstIssueOutcome;
          }
        }

        const live = held.find((card) => isLive(card.status));
        if (live) {
          // Either predicate that pulled this row in is a reason the insert cannot run: a live card
          // naming this student is what `id_records_one_live_per_student` refuses a second of.
          return {
            kind: 'student_has_live_card',
            record: toRow(live, live.student_id),
          } satisfies FirstIssueOutcome;
        }

        const inserted = await trx('id_records')
          .insert({
            // The number printed on the card. There is no generator in this project and inventing
            // one is out of scope, so the card carries the number the roster already verified - the
            // same snapshot rule an application's name follows.
            id_number: student.student_number,
            student_id: application.student_id,
            application_id: application.id,
            issue_type: 'new',
            replaced_from_record_id: null,
            status: 'pending_print',
          })
          .returning<RawCardDbRow>('*');

        const record = firstOf(inserted);
        if (!record) throw new Error('First-issue card insert returned no row.');

        // The application moves with the card it produced: `approved` is the verdict somebody gave,
        // `for_printing` is the fact that there is now a thing to print. The predicate is the status
        // the eligibility guard above read from the locked row, so zero rows here means the row moved
        // inside a transaction holding a `FOR UPDATE` on it - which cannot happen, and an exception
        // that rolls the card back is the right answer to something that cannot happen. Half of it
        // cannot be left behind: a card whose application still reads `approved` is the state the
        // printing phase would have to guess about, and the second issue attempt would re-run the
        // eligibility question on a verdict that no longer describes the work.
        const advanced = await trx('id_applications')
          .update({ status: 'for_printing' })
          .where({ id: application.id, status });
        if (advanced !== 1) throw new Error('First-issue application sync updated no row.');

        // The same transaction again, which is what makes the record and the status inseparable; the
        // actor snapshot is the caller's, not a re-read, because a transition is a fact about who
        // stood at the desk when it happened.
        await appendStatusHistory(trx, [
          {
            applicationId: application.id,
            fromStatus: status,
            toStatus: 'for_printing',
            changedBy: write.actorUserId,
            changedByRole: write.actorRole,
            // `application_status_history_reason_when_negative` asks for an explanation of a refusal
            // or a correction. A card being cut is neither.
            reason: null,
          },
        ]);

        return {
          kind: 'created',
          record: toRow(record, application.student_id),
        } satisfies FirstIssueOutcome;
      });
    },

    async recordPrint(write) {
      return db.transaction(async (trx) => {
        // The card, and only the card. A print attempt is about a sheet of paper: the status it
        // reads, the number it is given and the row it writes all hang off this one lock, so the
        // transaction takes no application lock and no student lock. That is not a shortcut - an
        // attempt that queued behind a review would be a print desk waiting on a decision, and a
        // writer that reached `id_applications` after taking `id_print_events` would invert the
        // ladder every other module in this phase keeps.
        const card = await trx('id_records')
          .select(...RAW_CARD_COLUMNS)
          .where({ id: write.recordId })
          .forUpdate()
          .first<RawCardDbRow>();

        if (!card) return { kind: 'record_not_found' } satisfies PrintOutcome;

        const status = card.status as IdRecordStatus;
        if (!isPrintable(status)) {
          // Refused before the log, which is the whole point of the rule: a released, replaced or
          // deactivated card has no attempts left to record, and an event for it would be a print
          // history of a card the office no longer has. Nothing else is written either - no card
          // update, no application row, no application history.
          return { kind: 'not_printable', status } satisfies PrintOutcome;
        }

        // The next attempt number, counted under the lock taken above. Only a transaction holding
        // that lock writes a row for this card, so the count cannot move while this one reads it;
        // `id_print_events_attempt_unique` is what makes the same promise about a writer that does
        // not hold it, and its 23505 is what reaches the service if something ever does.
        const counted = await trx('id_print_events')
          .where({ id_record_id: write.recordId })
          .max<{ max: string | number | null }>({ max: 'attempt' })
          .first();
        const attempt = Number(counted?.max ?? 0) + 1;

        const succeeded = write.result === 'printed_ok';
        // The one case where printing moves the card, and the only write of `id_records` in this
        // transaction. Every other accepted attempt - a reprint of a card already printed or ready
        // to hand over, and any failure - records the event and leaves the status exactly where the
        // lock found it. A reprint that pushed a `ready_for_release` card back to `printed` would
        // un-tell the student what the release phase already said.
        const movesCard = succeeded && status === 'pending_print';

        let record = toRow(card, card.student_id);
        if (movesCard) {
          // The predicate is the status read from the locked row, so zero rows means the card moved
          // inside a transaction holding `FOR UPDATE` on it. That cannot happen, and an exception
          // that rolls the event back is the right answer to something that cannot happen: a 409
          // would tell the office to retry against a bug. Half of it cannot be committed alone -
          // an event claiming the first pass with the card still at `pending_print` is the
          // disagreement the print log exists to prevent.
          const moved = await trx('id_records')
            .update({ status: 'printed' })
            .where({ id: write.recordId, status })
            .returning<RawCardDbRow>('*');

          const after = firstOf(moved);
          if (!after) throw new Error('Print status update returned no row.');
          record = toRow(after, after.student_id);
        }

        const inserted = await trx('id_print_events')
          .insert({
            id_record_id: write.recordId,
            attempt,
            result: write.result,
            // The snapshot, not a re-read: who stood at the machine is a fact about the moment the
            // attempt happened, and `SET NULL` on the actor column is what keeps it after they leave.
            performed_by: write.actorUserId,
            performed_by_role: write.actorRole,
            note: write.note,
          })
          .returning<PrintEventDbRow>('*');

        const event = firstOf(inserted);
        if (!event) throw new Error('Print event insert returned no row.');

        if (!succeeded) {
          return {
            kind: 'failure_recorded',
            record,
            event: toEvent(event),
          } satisfies PrintOutcome;
        }

        const kind = movesCard ? ('printed' as const) : ('reprint_recorded' as const);
        return { kind, record, event: toEvent(event) } satisfies PrintOutcome;
      });
    },

    async markReadyForRelease(write) {
      return db.transaction(async (trx) => {
        // Tier 1: the card. Everything below is decided from what this lock found, including the
        // application it belongs to, which is reached through `application_id` rather than named by
        // the caller.
        const card = await trx('id_records')
          .select(...RAW_CARD_COLUMNS)
          .where({ id: write.recordId })
          .forUpdate()
          .first<RawCardDbRow>();

        if (!card) return { kind: 'record_not_found' } satisfies ReadyOutcome;

        const cardStatus = card.status as IdRecordStatus;

        // Tier 3, and deliberately not tier 2. Nothing in this transaction writes `students`, and the
        // ladder is an ordering of the tiers a writer *writes*: taking a student lock here would make
        // readiness queue behind roster edits it has no interest in, and would put a second writer in
        // front of the same application row `createFirstIssue` reaches the same way. Printing takes
        // the card lock alone; this takes the card and the one application the card names.
        const application = await trx('id_applications')
          .select('id', 'student_id', 'application_number', 'status')
          .where({ id: card.application_id })
          .forUpdate()
          .first<ReadyApplicationDbRow>();

        if (!application) {
          // `id_records.application_id` is NOT NULL with a RESTRICT reference, so this is not a card
          // the office can go and find. It is the same corruption the display reads cannot render,
          // and it is answered as what it is rather than as the 404 a missing id gets.
          return {
            kind: 'application_not_found',
            applicationId: card.application_id,
          } satisfies ReadyOutcome;
        }

        // The ownership question, both halves locked. `id_records.student_id` is a copy with no
        // foreign key behind it, so the two can only disagree because something wrote one of them
        // outside this module - and a card handed to the wrong student is the failure this check
        // exists to refuse rather than to record.
        if (card.student_id !== application.student_id) {
          return {
            kind: 'student_disagreed',
            cardStudentId: card.student_id,
            applicationStudentId: application.student_id,
          } satisfies ReadyOutcome;
        }

        const applicationStatus = application.status as ApplicationStatus;
        const applicationView = (status: ApplicationStatus): ReadyApplicationRow => ({
          id: application.id,
          applicationNumber: application.application_number,
          status,
        });

        if (cardStatus === 'ready_for_release') {
          // The no-op and the split look the same from the card alone, which is why the application
          // is read before either is decided. Both sides ready is the second click of the same
          // button: nothing is written, no timestamp moves, and the answer is the pair as it stands.
          // One side ready and the other not is a state this transaction never commits, so it is
          // reported as the integrity failure it is rather than repaired.
          return applicationStatus === 'ready_for_release'
            ? {
                kind: 'already_ready',
                record: toRow(card, application.student_id),
                application: applicationView(applicationStatus),
              }
            : { kind: 'split_state', cardStatus, applicationStatus };
        }

        if (cardStatus !== 'printed') {
          // `pending_print` has not gone through the machine, and `released`, `replaced` and
          // `deactivated` have left the office's hands or been disowned by it. Readiness is only a
          // word about a card that exists on the shelf.
          return { kind: 'card_not_releasable', status: cardStatus } satisfies ReadyOutcome;
        }

        // The card is printed, so the application is the remaining question - and the half of the
        // pair that could have moved on its own. An application already at `ready_for_release` with a
        // card still at `printed` is the other direction of the split above.
        if (applicationStatus === 'ready_for_release') {
          return { kind: 'split_state', cardStatus, applicationStatus } satisfies ReadyOutcome;
        }

        if (!isReadySource(applicationStatus)) {
          return {
            kind: 'application_not_releasable',
            cardStatus,
            applicationStatus,
          } satisfies ReadyOutcome;
        }

        // The evidence, read after both locks and never before them. `movesCard` in `recordPrint`
        // makes `printed` imply a successful attempt for every card this API wrote, so this is not a
        // guard against the normal path - it is the guard against a row that arrived at `printed`
        // some other way, which is the only way a card with nothing but jams on its log can be here.
        const evidence = await trx('id_print_events')
          .where({ id_record_id: write.recordId, result: 'printed_ok' })
          .first('id');

        if (!evidence) {
          return { kind: 'no_successful_print', status: cardStatus } satisfies ReadyOutcome;
        }

        // Both predicates are the statuses read from the locked rows, so a zero-row update means the
        // row moved inside a transaction holding `FOR UPDATE` on it. That cannot happen, and the
        // exception that rolls the pair back is the right answer to something that cannot happen -
        // half of it cannot be committed alone, which is why neither update is allowed to succeed by
        // itself.
        const moved = await trx('id_records')
          .update({ status: 'ready_for_release' })
          .where({ id: write.recordId, status: cardStatus })
          .returning<RawCardDbRow>('*');

        const after = firstOf(moved);
        if (!after) throw new Error('Ready-for-release card update returned no row.');

        const advanced = await trx('id_applications')
          .update({ status: 'ready_for_release' })
          .where({ id: application.id, status: applicationStatus });
        if (advanced !== 1) throw new Error('Ready-for-release application sync updated no row.');

        // One transition, attributed to the administrator standing at the desk rather than re-read
        // from anywhere, and with no reason: `application_status_history_reason_when_negative` asks
        // for an explanation of a refusal or a correction, and a card being declared ready is neither.
        await appendStatusHistory(trx, [
          {
            applicationId: application.id,
            fromStatus: applicationStatus,
            toStatus: 'ready_for_release',
            changedBy: write.actorUserId,
            changedByRole: write.actorRole,
            reason: null,
          },
        ]);

        return {
          kind: 'ready',
          record: toRow(after, application.student_id),
          application: applicationView('ready_for_release'),
        } satisfies ReadyOutcome;
      });
    },

    async releaseRecord(write) {
      return db.transaction(async (trx) => {
        // Tier 1, and the same tier readiness starts on: the card is the object being handed over,
        // and the application it belongs to is reached through `application_id` rather than named by
        // the caller.
        const card = await trx('id_records')
          .select(...RAW_CARD_COLUMNS)
          .where({ id: write.recordId })
          .forUpdate()
          .first<RawCardDbRow>();

        if (!card) return { kind: 'record_not_found' } satisfies ReleaseOutcome;

        const cardStatus = card.status as IdRecordStatus;

        // Tier 3, still skipping tier 2 for readiness's reason: nothing here writes `students`. The
        // hand-over takes the card lock and the one application that card names, which is the order
        // every other writer of this pair keeps, so a release racing a readiness or an issuance
        // queues instead of deadlocking.
        const application = await trx('id_applications')
          .select('id', 'student_id', 'application_number', 'status')
          .where({ id: card.application_id })
          .forUpdate()
          .first<ReadyApplicationDbRow>();

        if (!application) {
          return {
            kind: 'application_not_found',
            applicationId: card.application_id,
          } satisfies ReleaseOutcome;
        }

        // Both halves locked, which is the only moment the two copies of the owner can be compared
        // truthfully. A card released into the wrong hands is the failure this refuses to write.
        if (card.student_id !== application.student_id) {
          return {
            kind: 'student_disagreed',
            cardStudentId: card.student_id,
            applicationStudentId: application.student_id,
          } satisfies ReleaseOutcome;
        }

        const applicationStatus = application.status as ApplicationStatus;
        const applicationView = (status: ApplicationStatus): ReadyApplicationRow => ({
          id: application.id,
          applicationNumber: application.application_number,
          status,
        });

        if (cardStatus === 'released') {
          // The replay and the split are decided together, from the same two locked rows readiness
          // reads them from. An application that is still where the hand-over left it, or has moved
          // on exactly one step further, means the release happened and this call is a restatement:
          // no status, no timestamp, no attribution and no history row, because the first one of
          // each is the fact being reported. Anything else beside a released card is a pair this
          // module's transactions never committed, and saying "already released" about it would be
          // the lie this branch exists to avoid.
          return followsRelease(applicationStatus)
            ? {
                kind: 'already_released',
                record: toRow(card, application.student_id),
                application: applicationView(applicationStatus),
              }
            : { kind: 'split_state', cardStatus, applicationStatus };
        }

        // The application ahead of its card, in the direction this module's own transaction makes
        // impossible rather than merely premature: `released` is a status only the write below
        // produces, and it produces the card's `released` in the same statement, so a card still in
        // the pipeline behind an application that says it left is a pair no request sequence
        // commits. Putting it back together means deciding which half is wrong, which is not this
        // call's to decide - and `replaced` and `deactivated` are outside the rule for the reason
        // `PRE_RELEASE_CARD_STATUSES` gives.
        if (applicationStatus === 'released' && isPreReleaseCard(cardStatus)) {
          return { kind: 'split_state', cardStatus, applicationStatus } satisfies ReleaseOutcome;
        }

        if (cardStatus !== 'ready_for_release') {
          // `pending_print` and `printed` are cards still on the shelf, and `replaced` /
          // `deactivated` are cards the office has already disowned or closed. Neither group is
          // handed over, and a release does not get to decide which of them should have been.
          return { kind: 'card_not_releasable', status: cardStatus } satisfies ReleaseOutcome;
        }

        if (!isReleaseSource(applicationStatus)) {
          return {
            kind: 'application_not_releasable',
            cardStatus,
            applicationStatus,
          } satisfies ReleaseOutcome;
        }

        // Both predicates are the statuses read from the locked rows, so a zero-row update means the
        // row moved inside a transaction holding `FOR UPDATE` on it. Neither half is allowed to
        // succeed by itself: a card stamped released against an application still at
        // `ready_for_release` is the split this method alarms on when it finds one, so the exception
        // that rolls the pair back is the same decision, made before it can happen.
        const moved = await trx('id_records')
          .update({
            status: 'released',
            // The database's clock, in the transaction's own statement - the convention
            // `submitted_at` and `revoked_at` keep, and the reason a replay cannot move it: this
            // statement is not reached when the card is already released.
            released_at: trx.fn.now(),
            released_by: write.actorUserId,
            released_by_role: write.actorRole,
          })
          .where({ id: write.recordId, status: cardStatus })
          .returning<RawCardDbRow>('*');

        const after = firstOf(moved);
        if (!after) throw new Error('Release card update returned no row.');

        const advanced = await trx('id_applications')
          .update({ status: 'released' })
          .where({ id: application.id, status: applicationStatus });
        if (advanced !== 1) throw new Error('Release application sync updated no row.');

        // One transition for the pair, attributed to the administrator at the desk rather than read
        // back from anywhere, with no reason: the hand-over is neither a refusal nor a correction,
        // and the person who made it is in the card row as well as in this one.
        await appendStatusHistory(trx, [
          {
            applicationId: application.id,
            fromStatus: applicationStatus,
            toStatus: 'released',
            changedBy: write.actorUserId,
            changedByRole: write.actorRole,
            reason: null,
          },
        ]);

        return {
          kind: 'released',
          record: toRow(after, application.student_id),
          application: applicationView('released'),
        } satisfies ReleaseOutcome;
      });
    },

    async deactivateRecord(write) {
      return db.transaction(async (trx) => {
        // Tier 1, and the tier every other writer of this row starts on. It is what keeps the two
        // workflows off one another now that the withdrawal asks the ledger nothing: Stage A holds this
        // same lock before it reads the card it judges, and `replacement_requests.id_record_id` is a
        // RESTRICT foreign key, so its INSERT takes `FOR KEY SHARE` on the card and cannot land while
        // this transaction holds `FOR UPDATE` on it. A request therefore cannot be opened against a
        // card this call has withdrawn, and is refused by the `released` question instead.
        const card = await trx('id_records')
          .select(...RAW_CARD_COLUMNS)
          .where({ id: write.recordId })
          .forUpdate()
          .first<RawCardDbRow>();

        if (!card) return { kind: 'record_not_found' } satisfies DeactivateOutcome;

        const cardStatus = card.status as IdRecordStatus;

        // Tier 3, held rather than written. The withdrawal is judged on the card, and the application
        // is locked for two things the card alone cannot give: the answer to whether this row's copy
        // of the owner is the truth, and the row the response describes. Nothing here updates it -
        // an application keeps whatever status the hand-over left it at, because a card the office
        // has stopped working is not a judgement about the paperwork that produced it.
        const application = await trx('id_applications')
          .select('id', 'student_id', 'application_number', 'status')
          .where({ id: card.application_id })
          .forUpdate()
          .first<ReadyApplicationDbRow>();

        if (!application) {
          return {
            kind: 'application_not_found',
            applicationId: card.application_id,
          } satisfies DeactivateOutcome;
        }

        // Both halves locked, so the comparison cannot be contradicted before the write - which is
        // the same reason release makes it. Withdrawing a card that belongs to somebody else would
        // strand the real owner's record with no note and no appeal.
        if (card.student_id !== application.student_id) {
          return {
            kind: 'student_disagreed',
            cardStudentId: card.student_id,
            applicationStudentId: application.student_id,
          } satisfies DeactivateOutcome;
        }

        if (cardStatus === 'deactivated') {
          // A restatement, with nothing to add: no second timestamp, no second name, no read of
          // anything the card itself does not answer. The replay is unconditional on the application
          // because the withdrawal is a fact about the card, and it is why this branch writes nothing.
          return {
            kind: 'already_deactivated',
            record: toRow(card, application.student_id),
          } satisfies DeactivateOutcome;
        }

        if (!isDeactivatable(cardStatus)) {
          // `pending_print`, `printed` and `ready_for_release` never left the office, and `replaced`
          // was closed by the issuance that superseded it. Neither is fixed by asking again, and none
          // of the four is this call's to reinterpret as a withdrawal that should have happened.
          return { kind: 'card_not_deactivable', status: cardStatus } satisfies DeactivateOutcome;
        }

        // The ledger is not read, which is the owner's ruling of 2026-11-24 and the reason this
        // transaction stops at two locks. A card the student reports lost is lost whether or not a
        // replacement request was filed first - and in the ordinary case it was filed first, because
        // the request is how the office hears about it. Refusing the withdrawal used to send the desk
        // away to decide a request whose only evidence was that same loss.
        //
        // What the withdrawal still does not do is settle that request: no verdict, no timestamp, no
        // name is borrowed from the office standing at this desk. The ledger stays `open` for whoever
        // decides it, and the application stays suspended for exactly as long as it was before.
        //
        // One row, three values, guarded on the status read from the locked row: a card that is no
        // longer `released` here has moved inside a transaction holding `FOR UPDATE` on it, which is
        // the contradiction the exception exists to refuse rather than to paper over. The release
        // attribution is not in the column list, and that is the rule - a withdrawal reports who
        // stopped the card and keeps, untouched, who handed it over.
        const moved = await trx('id_records')
          .update({
            status: 'deactivated',
            deactivated_at: trx.fn.now(),
            deactivated_by: write.actorUserId,
            deactivated_by_role: write.actorRole,
          })
          .where({ id: write.recordId, status: cardStatus })
          .returning<RawCardDbRow>('*');

        const after = firstOf(moved);
        if (!after) throw new Error('Deactivation card update returned no row.');

        return {
          kind: 'deactivated',
          record: toRow(after, application.student_id),
        } satisfies DeactivateOutcome;
      });
    },

    async setFraming(write) {
      return db.transaction(async (trx) => {
        // The card, and only the card - `recordPrint`'s reasoning, and for the same object. Where the
        // photograph sits is a fact about this sheet of paper: it decides nothing about the
        // application that produced the card, the student holding it or the attempts already logged,
        // so it takes no lock above the card row and queues behind none.
        const card = await trx('id_records')
          .select(...RAW_CARD_COLUMNS)
          .where({ id: write.recordId })
          .forUpdate()
          .first<RawCardDbRow>();

        if (!card) return { kind: 'record_not_found' } satisfies FramingOutcome;

        const status = card.status as IdRecordStatus;
        if (!isPrintable(status)) {
          // The same three statuses the print route accepts, because it is the same question the desk
          // is answering about the same card: is this one I am about to put through the machine. A
          // `released` card is with the student, and a `replaced` or `deactivated` one is history -
          // nobody frames either, and a framing written on them would never be printed to check.
          return { kind: 'card_not_frameable', status } satisfies FramingOutcome;
        }

        // All six columns, every time, guarded on the status read under the lock. Writing them as a
        // set is what makes `null` mean unframe rather than mean "unchanged", and a card that moved
        // inside a transaction holding `FOR UPDATE` on it is the contradiction the exception refuses
        // to paper over rather than answer with a retry.
        const moved = await trx('id_records')
          .update(framingColumns(write))
          .where({ id: write.recordId, status })
          .returning<RawCardDbRow>('*');

        const after = firstOf(moved);
        if (!after) throw new Error('Card framing update returned no row.');

        // The column's owner, as the print writer returns it: nothing about where a picture sits
        // depends on whose card it is, and this row is an echo of a write rather than a display read.
        return { kind: 'framed', record: toRow(after, after.student_id) } satisfies FramingOutcome;
      });
    },

    async setBack(write) {
      return db.transaction(async (trx) => {
        // The card, and only the card - {@link setFraming}'s lock, copied rather than shared, for the
        // same object and the same reason. A signatory's name and the year the registrar stamped are
        // facts about this sheet of paper; they decide nothing about the application, the student or
        // the print log, so they take no lock above the card row and queue behind none.
        const card = await trx('id_records')
          .select(...RAW_CARD_COLUMNS)
          .where({ id: write.recordId })
          .forUpdate()
          .first<RawCardDbRow>();

        if (!card) return { kind: 'record_not_found' } satisfies BackOutcome;

        const status = card.status as IdRecordStatus;
        if (!isPrintable(status)) {
          // The same three statuses framing refuses, and the same argument: the card is not on the
          // shelf being prepared, so nobody is going to look at its back on a screen again - which is
          // the only way a signature drawn at a desk can be checked.
          return { kind: 'card_not_editable', status } satisfies BackOutcome;
        }

        // All three columns, every time, guarded on the status read under the lock - and the framing
        // columns deliberately absent from the update. The back is one section of the desk and the
        // face is another; a save of the name, the ink and the grid must leave the six numbers that
        // position the photographs exactly where the last save put them.
        const moved = await trx('id_records')
          .update(backColumns(write))
          .where({ id: write.recordId, status })
          .returning<RawCardDbRow>('*');

        const after = firstOf(moved);
        if (!after) throw new Error('Card back update returned no row.');

        return { kind: 'back_saved', record: toRow(after, after.student_id) } satisfies BackOutcome;
      });
    },

    /**
     * The desk's Learner Reference Number for a card: one column of the card's row, and one read of
     * the register beside it to ask who else already carries the number.
     *
     * The same single-row shape as {@link setFraming}, and the same reason for it - a number keyed at
     * the desk says nothing about the application the card came from or the attempts already logged, so
     * it writes no other column and locks no application. What differs is the guard: the status is read
     * under the lock and then not consulted. Framing and the back close at `released` because the office
     * cannot preview what it cannot put on a screen; an LRN is previewed against the plastic in the
     * office's hand, and the cards whose numbers are missing are the ones that have already left.
     *
     * The lock above the card row is the one thing a number needs that a picture does not. Two cards
     * can be keyed at two desks in the same second, and the question "does anyone else hold this LRN"
     * has no index and no constraint to answer it - the rule is per *learner*, so the same twelve
     * digits are lawful on two rows whenever they belong to the one learner who lost a card. Serialising
     * on the number is what turns the read and the write into one decision. Every writer takes the card
     * first and the number second, so the two cannot be held in opposite orders and wait on each other.
     *
     * The update is guarded on the id and the status the read returned rather than on the id alone, so
     * a card that moved underneath this transaction fails the write instead of recording a number
     * against a row that is no longer the one the desk looked at - which is the contradiction
     * `setFraming` also refuses to paper over with a retry.
     */
    async setLrn(write) {
      return db.transaction(async (trx) => {
        const card = await trx('id_records')
          .select(...RAW_CARD_COLUMNS)
          .where({ id: write.recordId })
          .forUpdate()
          .first<RawCardDbRow>();

        if (!card) return { kind: 'record_not_found' } satisfies LrnOutcome;

        const status = card.status as IdRecordStatus;

        if (write.lrn !== null) {
          const taken = await lrnOfAnotherLearner(trx, {
            recordId: write.recordId,
            applicationId: card.application_id,
            lrn: write.lrn,
          });
          if (taken) return { kind: 'lrn_taken', studentNumber: taken } satisfies LrnOutcome;
        }

        const moved = await trx('id_records')
          .update({ lrn: write.lrn })
          .where({ id: write.recordId, status })
          .returning<RawCardDbRow>('*');

        const after = firstOf(moved);
        if (!after) throw new Error('Card LRN update returned no row.');

        return { kind: 'lrn_saved', record: toRow(after, after.student_id) } satisfies LrnOutcome;
      });
    },

    async standingBack() {
      // No transaction and no lock: one row, read to be displayed. The row's absence is not an error -
      // nothing seeds it - so an office that has never signed anything answers with four absences and
      // every card keeps printing the way it printed the day before this table existed.
      const row = await db('card_back_defaults')
        .select(...STANDING_BACK_COLUMNS)
        .where({ id: 1 })
        .first<StandingBackDbColumns>();

      return toStandingBack(row);
    },

    async writeStandingBack(write) {
      // The one row the table's CHECK permits, created by the first save that needs it. `id` is both
      // the conflict target and the literal that makes a concurrent pair survivable: the loser merges
      // into the winner's row rather than raising, and the merge names all four columns so the row
      // that comes back is this save, not whichever of the two the server executed first.
      const moved = await db('card_back_defaults')
        .insert({ id: 1, ...standingBackColumns(write) })
        .onConflict('id')
        .merge([...STANDING_BACK_COLUMNS])
        .returning<StandingBackDbColumns[]>([...STANDING_BACK_COLUMNS]);

      const after = firstOf(moved);
      if (!after) throw new Error('Card back defaults write returned no row.');

      return toStandingBack(after);
    },

    async queue(filter) {
      // The credential the owner is wearing, asked of the register's own ledger instead of stored on
      // the card. The two pipelines write nothing into each other - the owner's ruling of 2026-11-23,
      // which also took away the readiness write this read used to need - so a card's tagged-ness is
      // only ever true at the moment it is read. Correlated on `id_applications.student_id`, the owner
      // every display column of this read reports, with the `LIMIT 1` the `one_live_per_student` index
      // already guarantees; written once because the column below and the filter beside it are the
      // same question and two spellings of it are two chances to drift.
      const liveCredentialOfOwner = `(select ra.id from rfid_assignments ra where ra.status = 'assigned' and ra.student_id = id_applications.student_id limit 1)`;

      const base = db('id_records')
        .join('id_applications', 'id_applications.id', 'id_records.application_id')
        .join('students', 'students.id', 'id_applications.student_id')
        // Left, and unique per student, so the count below still counts cards: a queue row for a
        // roster entry that never registered is a row with no badge, not a missing row.
        .leftJoin('student_accounts', 'student_accounts.student_id', 'students.id');

      if (filter.status === 'handed_over') {
        // The register's question, and a set rather than a word: `released` is the hand-over itself,
        // and the two closed statuses are only reachable through it - issuance and withdrawal each
        // refuse a card that never left the counter, which is what makes the three of them one fact.
        void base.whereIn('id_records.status', [...HANDED_OVER_ID_RECORD_STATUSES]);
      } else if (filter.status) {
        void base.where('id_records.status', filter.status);
      }
      if (filter.studentId) void base.where('id_applications.student_id', filter.studentId);
      // Not a join: a predicate, so a page of `untagged` cards is twenty rows that all still need
      // tagging rather than twenty rows of which some have quietly been tagged underneath the desk.
      if (filter.rfid === 'tagged') void base.where(db.raw(`exists ${liveCredentialOfOwner}`));
      if (filter.rfid === 'untagged') {
        void base.where(db.raw(`not exists ${liveCredentialOfOwner}`));
      }
      // The register's search, on the print desk's rules: `ILIKE`, with the wildcards escaped so a
      // search box is not a way to probe for rows containing a literal percent sign. It reaches the
      // four things the row itself prints - the roster's number, the name as the application filed it,
      // the card's own number and the request number - and nothing else, because a box that matched a
      // row the office cannot see a match in reads as a bug. `id_records.id_number` is listed beside
      // `students.student_number` because the card carries a *copy* of the roster's number, and an
      // office reading plastic has the copy in front of them.
      if (filter.search) {
        const pattern = `%${filter.search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
        void base.where(function buildCardSearch(this: Knex.QueryBuilder) {
          void this.where('students.student_number', 'ILIKE', pattern)
            .orWhere('id_applications.full_name', 'ILIKE', pattern)
            .orWhere('id_records.id_number', 'ILIKE', pattern)
            .orWhere('id_applications.application_number', 'ILIKE', pattern);
        });
      }

      const [rows, countRow] = await Promise.all([
        base
          .clone()
          .select(
            ...CARD_COLUMNS,
            'students.student_number',
            'id_applications.full_name',
            'id_applications.application_number',
            'id_applications.status as application_status',
            'student_accounts.status as account_status',
            // The assignment's id, never its UID: the number belongs to the register, and this row has
            // no reason to carry it at all - only the fact that there is one to point at.
            db.raw(`${liveCredentialOfOwner} as rfid_assignment_id`),
          )
          // Oldest card first, so a printing list does not reorder underneath the person working
          // down it; the id breaks a tie inside one timestamp, as the review queue's does.
          .orderBy('id_records.created_at', 'asc')
          .orderBy('id_records.id', 'asc')
          .limit(filter.limit)
          .offset(filter.offset) as unknown as Promise<CardDetailDbRow[]>,
        base.clone().count('id_records.id as count').first<{ count: string | number }>(),
      ]);

      return { items: rows.map(toQueueRow), total: Number(countRow?.count ?? 0) };
    },

    async waitingToPrint(filter) {
      // A read of the requests, not of the cards: what is on this list is a piece of paperwork the
      // desk still owes a printed card for, so no card column is selected. Both card questions are
      // asked as correlated `EXISTS` clauses, which is also why a page of this list cannot repeat a card.
      const base = db('id_applications')
        .join('students', 'students.id', 'id_applications.student_id')
        // Left, for `findIssueCandidate`'s reason: a roster entry that never registered still owns a
        // request, and the desk has to see that request to learn the account is what is missing. An
        // inner join would drop the student from the list that needs verifying most.
        .leftJoin('student_accounts', 'student_accounts.student_id', 'students.id');

      // The first three clauses are issuance's own preconditions, restated: `createFirstIssue` refuses
      // everything else, so a list that carried one of those rows would be an offer to click a button
      // the server answers 409 about.
      void base
        .where('id_applications.type', 'new')
        .whereNull('id_applications.deleted_at')
        .whereNull('students.deleted_at')
        // The desk still owes this request a printed card, which it can still owe in two ways.
        // Unissued: `approved`, with no card cut from it - pressing Prepare makes one. Cut and not
        // yet printed: `for_printing` with its own card at `pending_print` - pressing Prepare is
        // `already_created` and returns that card, so the row is actionable the second time as much
        // as the first. Ruled on 2026-11-23, over the earlier reading that dropped a request the
        // moment a card was cut: the desk that cut one had no way back to it, and a jammed printer
        // left the request on no list at all.
        //
        // `for_printing` alone is not that second door. It survives a successful print until the RFID
        // tagging moves it on, so the card's own status is what says whether the desk is still owed
        // paper - and a `for_printing` request with no card behind it stays off, because that is the
        // row the server would answer 409 about.
        .where(function deskStillOwesCard(this: Knex.QueryBuilder) {
          void this.where(function unissued(this: Knex.QueryBuilder) {
            void this.where('id_applications.status', 'approved').whereNotExists(
              cardOfThisRequest(),
            );
          }).orWhere(function cutNotPrinted(this: Knex.QueryBuilder) {
            void this.where('id_applications.status', 'for_printing').whereExists(
              unprintedCardOfThisRequest(),
            );
          });
        })
        // The last clause is the other half of "for printing". A student who already holds a live card
        // cut from different paperwork cannot be handed a second one, and `POST /id-records` answers
        // that request with `student_has_live_card`. That card's next step belongs to the screens that
        // own a card; this row, which cannot be printed, does not belong on the desk's work list.
        .whereNotExists(liveCardOfStudent());

      // The desk's search, and the reason it exists: this list is the only way onto the print desk, so
      // an operator has to be able to find one student inside it. It reaches the three things typed
      // there - the Student Number, the name as the card prints it, and the request number the row
      // shows. `concat_ws` rather than `||` because a student with no middle name still has a full
      // name, and a search for it must not fail on the NULL the school never recorded.
      if (filter.search) {
        // ILIKE with escaped wildcards: a search box is not a way to probe for rows containing a
        // literal percent sign.
        const pattern = `%${filter.search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
        void base.where(function buildSearch(this: Knex.QueryBuilder) {
          void this.where('students.student_number', 'ILIKE', pattern)
            .orWhereRaw(
              "btrim(concat_ws(' ', students.first_name, students.middle_name, students.last_name)) ILIKE ?",
              [pattern],
            )
            .orWhere('id_applications.application_number', 'ILIKE', pattern);
        });
      }

      const [rows, countRow] = await Promise.all([
        base
          .clone()
          .select(
            'id_applications.id',
            'id_applications.application_number',
            'id_applications.source',
            'id_applications.submitted_at',
            'id_applications.student_id',
            'students.student_number',
            'students.first_name',
            'students.middle_name',
            'students.last_name',
            'students.course',
            'students.year_level',
            'student_accounts.status as account_status',
          )
          // Oldest approval-waiting request first, so the one the office has sat on longest is next,
          // and so the list does not reorder underneath the person working down it. The id breaks a
          // tie inside one timestamp, as the review queue's and the card queue's do.
          .orderBy('id_applications.submitted_at', 'asc')
          .orderBy('id_applications.id', 'asc')
          .limit(filter.limit)
          .offset(filter.offset) as unknown as Promise<WaitingToPrintDbRow[]>,
        base.clone().count('id_applications.id as count').first<{ count: string | number }>(),
      ]);

      return { items: rows.map(toWaitingRow), total: Number(countRow?.count ?? 0) };
    },

    async meRows(studentId) {
      const [student, applications] = await Promise.all([
        db('students').where({ id: studentId }).first<StudentDbRow>(),
        db('id_applications')
          .where({ student_id: studentId })
          // The student's own list of requests, held to the same rule as `GET /applications`: a
          // request the office put away is not something they are waiting on, and the form treats its
          // absence as permission to start again. Their cards are read separately and keep showing.
          .whereNull('deleted_at')
          .select('id', 'application_number', 'type', 'status', 'submitted_at', 'created_at')
          // Newest first, matching the cards: `/me` opens on what the student is waiting for now.
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc') as unknown as Promise<ApplicationDbRow[]>,
      ]);

      return {
        student: student
          ? {
              id: student.id,
              studentNumber: student.student_number,
              fullName: displayName(student),
              course: student.course,
              yearLevel: student.year_level,
            }
          : null,
        applications: applications.map((row) => ({
          id: row.id,
          applicationNumber: row.application_number,
          type: row.type as ApplicationType,
          status: row.status as ApplicationStatus,
          submittedAt: row.submitted_at,
          createdAt: row.created_at,
        })),
      };
    },
  };
}
