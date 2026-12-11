/**
 * Workflow status vocabularies for the ID lifecycle.
 *
 * The string values are the codes persisted in PostgreSQL, so they must never be
 * renamed casually: changing one is a data migration, not a refactor.
 */

export const USER_ROLES = ['student', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/**
 * Workflow status vocabulary for a single ID application (requirements section 3).
 *
 * The first twelve values are the ones `20261031000003_applications.ts` created and the ones its
 * `id_applications_status_valid` CHECK still lists. `cancelled` is thirteenth, appended by the
 * additive `20261108000001_cancelled_status.ts` rather than written into that file, because an
 * applied migration is a record of what ran. The order is therefore load-bearing: the contract
 * tests compare each migration's CHECK list against a prefix of this array, so a new status
 * belongs at the end unless a widening migration is written for every table that restates it.
 */
export const APPLICATION_STATUSES = [
  'draft',
  'submitted',
  'under_review',
  'needs_correction',
  'approved',
  'rejected',
  'for_printing',
  'rfid_assigned',
  'ready_for_release',
  'released',
  'replacement_requested',
  'replaced',
  /**
   * A replacement application the student withdrew, and nothing more: never a cancel of an
   * application that was under review on its merits. `rejected` is the administrator's word for
   * that; `cancelled` is the student's own for a request they no longer want.
   */
  'cancelled',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

/** Physical card lifecycle (requirements section 19, id_records.status). */
export const ID_RECORD_STATUSES = [
  'pending_print',
  'printed',
  'ready_for_release',
  'released',
  'replaced',
  'deactivated',
] as const;
export type IdRecordStatus = (typeof ID_RECORD_STATUSES)[number];

/**
 * Why a card exists (`id_records.issue_type`), read by Phase 5B's issuance rather than left to
 * the CHECK's literals alone. The two values coincide with `APPLICATION_TYPES` in spelling, but
 * they are not the same fact: that column says what a *student filed*, this one says what the
 * *office printed*, and a `new` application and a `replacement` application both produce a card
 * whose `issue_type` depends on whether it supersedes one. Keeping them as separate vocabularies
 * is what stops a later change to one from silently rewriting the other.
 */
export const ID_RECORD_ISSUE_TYPES = ['new', 'replacement'] as const;
export type IdRecordIssueType = (typeof ID_RECORD_ISSUE_TYPES)[number];

/**
 * The card statuses in which a student still holds one: `id_records_one_live_per_student` is a
 * partial unique index over exactly these four, so a closed card (`replaced`, `deactivated`)
 * leaves the index and history keeps every card a student ever had.
 *
 * The list is a copy of that predicate, and the only reason it exists in shared code is that
 * Phase 5B Group 4 answers "does this student still hold a card?" from two places - the create
 * path's live-card refusal and the student's own `/me` - and each of them has to agree with the
 * database rather than with each other. `backend/test/id-records-schema-contract.test.ts` compares
 * these four values against the migration text, because a set that drifts from the index either
 * lets a pre-check pass that the insert then refuses, or refuses a card the index would have
 * allowed.
 */
export const ID_RECORD_LIVE_STATUSES = [
  'pending_print',
  'printed',
  'ready_for_release',
  'released',
] as const satisfies readonly IdRecordStatus[];

/**
 * The three statuses of a card the office has handed over, which is the question the Released IDs
 * register asks.
 *
 * `ID_RECORD_LIVE_STATUSES` counts `released` as live because the student still holds the card; this
 * list counts it as gone because the office stopped owning it. The two closed statuses are here
 * because a card reaches neither of them without first leaving the counter: replacement issuance
 * refuses a card that was never released, and the withdrawal asks for the same word.
 *
 * Not written as a subtraction from the live list. The complement of those four is two statuses, the
 * register needs three, and a set derived from another one drifts whenever the other is edited.
 */
export const HANDED_OVER_ID_RECORD_STATUSES = [
  'released',
  'replaced',
  'deactivated',
] as const satisfies readonly IdRecordStatus[];

/**
 * What a print attempt can report (`id_print_events.result`).
 *
 * Two values because the printer has two answers, and the second one is a fact worth keeping: a
 * failed attempt does not change the card's status, so without a row it would look like nothing
 * happened at all. `id_print_events_note_when_failed` makes a description of the jam part of the
 * record, the way a refusal's reason is part of an application history row.
 */
export const PRINT_EVENT_RESULTS = ['printed_ok', 'printed_failed'] as const;
export type PrintEventResult = (typeof PRINT_EVENT_RESULTS)[number];

/**
 * The card statuses a print request is accepted for.
 *
 * The three are read as "the card is still in the office's hands": `pending_print` because it has
 * never gone through the machine, `printed` and `ready_for_release` because a reprint of a card
 * that is still on the shelf is a normal thing to need. `released`, `replaced` and `deactivated` are
 * refused - a card that left the office, or that the office disowned, is not something to print
 * again, and the rule that a reprint never reverses a status means there is no legal row to write.
 *
 * This list is the print route's precondition, not a card lifecycle: it omits every closed status on
 * purpose, so a change to `ID_RECORD_STATUSES` alone cannot widen it.
 */
export const PRINTABLE_ID_RECORD_STATUSES = [
  'pending_print',
  'printed',
  'ready_for_release',
] as const satisfies readonly IdRecordStatus[];
export type PrintableIdRecordStatus = (typeof PRINTABLE_ID_RECORD_STATUSES)[number];

/**
 * RFID card inventory lifecycle, in the seven words the office asked for on 2026-11-23: the list had
 * grown past what the screen could explain, so each word now has one job. `in_stock` is unissued
 * plastic that may go out (the office calls it "In stock / Unassigned"), `visitor_pass` is unissued
 * plastic that may not, `assigned` is plastic a student is wearing ("Active / Assigned"), and
 * `disabled` is that same plastic switched off while the assignment stays on the ledger.
 * `unassigned` is still deliberately absent as a value: a card that has never been issued is
 * `in_stock`, and the register describes plastic rather than a relationship.
 *
 * `visitor_pass` was added the same day (owner's ruling: a status on the RFID status, not a second
 * column). It is unissued stock, plastic the office keeps for the front desk rather than for a name
 * on the roster, so it retires and voids exactly like `in_stock` and, like every status but
 * `in_stock`, it is not assignable. Nothing moves a card into or out of a pass afterwards.
 *
 * **Only two endings are final.** `retired` and `voided` end a card and kill its UID. `lost` no
 * longer does: the owner's ruling of 2026-11-23 says a card found again goes back on the shelf, so a
 * lost card has exactly one exit - the mark-found write, to `in_stock` - and `disabled` has exactly
 * one, back to `assigned`. The trigger in `20261123000007_rfid_card_disabled.ts` is what makes those
 * the only exits, rather than the service's good intentions.
 */
export const RFID_CARD_STOCK_STATUSES = [
  'in_stock',
  'visitor_pass',
  'assigned',
  'disabled',
  'lost',
  'retired',
  'voided',
] as const;
export type RfidCardStockStatus = (typeof RFID_CARD_STOCK_STATUSES)[number];

/**
 * RFID assignment lifecycle, keyed on the student rather than the card (ruling F-3). A row is born
 * `assigned` and ends as `replaced`, `retired` or `lost`; there is no reactivation, so an ended
 * assignment is never live again and a replacement is a successor row, not an edit.
 */
export const RFID_ASSIGNMENT_STATUSES = ['assigned', 'replaced', 'retired', 'lost'] as const;
export type RfidAssignmentStatus = (typeof RFID_ASSIGNMENT_STATUSES)[number];

/**
 * Statuses that hold a card and a person. One entry, and both partial unique indexes in
 * `rfid_assignments` read `WHERE status = 'assigned'` - the same fact stated twice, which
 * `backend/test/rfid-schema-contract.test.ts` is what keeps from disagreeing.
 */
export const RFID_ASSIGNMENT_LIVE_STATUSES = [
  'assigned',
] as const satisfies readonly RfidAssignmentStatus[];
export type RfidAssignmentLiveStatus = (typeof RFID_ASSIGNMENT_LIVE_STATUSES)[number];

/** Per-item admin verdicts on an application (requirements sections 5 and 6). */
export const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/**
 * `affidavit` is the sworn statement a student files with a lost-card replacement, and the one
 * document of these that may arrive as a page of paper scanned to PDF rather than as a picture.
 */
export const DOCUMENT_TYPES = ['photo', 'signature', 'other', 'affidavit'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const APPLICATION_TYPES = ['new', 'replacement'] as const;
export type ApplicationType = (typeof APPLICATION_TYPES)[number];

/**
 * Who typed the request in (`id_applications.source`).
 *
 * `student` is the portal's own form, and every row this table has ever held. `office` is a walk-in at
 * the counter: an administrator filled the same form for a person who has no login and may never have
 * one. The pair is not a label for the reviewer's benefit. Two gates in this system ask for a verified
 * student account - leaving draft, and cutting the card - and an office-filed request has no account
 * for them to read, so the stamp is what each gate honours instead.
 */
export const APPLICATION_SOURCES = ['student', 'office'] as const;
export type ApplicationSource = (typeof APPLICATION_SOURCES)[number];

export const REPLACEMENT_REASONS = ['lost', 'damaged', 'incorrect_info', 'other'] as const;
export type ReplacementReason = (typeof REPLACEMENT_REASONS)[number];

/**
 * Lifecycle of the replacement ledger itself (`replacement_requests.status`), not of the
 * application it suspends - that keeps its own twelve values above, and the two vocabularies
 * must not be merged. `issued | withdrawn | rejected` are the only three outcomes, and there
 * is no `abandoned`: a request ends on a decision, not on silence. The same four values are
 * written into the `replacement_requests_status_valid` CHECK, so changing one here without
 * changing the other lets the database reject what the type says is legal.
 */
export const REPLACEMENT_REQUEST_STATUSES = ['open', 'issued', 'withdrawn', 'rejected'] as const;
export type ReplacementRequestStatus = (typeof REPLACEMENT_REQUEST_STATUSES)[number];

/**
 * Who could have performed a recorded action. Wider than `USER_ROLES` by exactly `system`,
 * because a job may resolve a replacement request and has no user row to name; `system` is
 * never a login, which is why `USER_ROLES` stays as it is.
 */
export const ACTOR_ROLES = [...USER_ROLES, 'system'] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

/** Student self-registration must be confirmed by an admin before use. */
export const STUDENT_ACCOUNT_STATUSES = ['pending', 'verified', 'rejected', 'disabled'] as const;
export type StudentAccountStatus = (typeof STUDENT_ACCOUNT_STATUSES)[number];

/** Sex field on the student record. `null` means simply not captured yet. */
export const SEX_VALUES = ['male', 'female', 'other', 'undisclosed'] as const;
export type SexValue = (typeof SEX_VALUES)[number];

/** Admin decision verbs on the review screen (requirements section 6). */
export const REVIEW_DECISIONS = ['approve', 'reject', 'request_correction'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];
