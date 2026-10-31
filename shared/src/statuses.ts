/**
 * Workflow status vocabularies for the ID lifecycle.
 *
 * The string values are the codes persisted in PostgreSQL, so they must never be
 * renamed casually: changing one is a data migration, not a refactor.
 */

export const USER_ROLES = ['student', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Lifecycle of a single ID application (requirements section 3). */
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
 * Live assignment lifecycle. `unassigned` is deliberately absent: a row in
 * rfid_assignments always means "assigned at some point". Unassigned state is a
 * property of the card inventory, modelled by rfid_cards.stock_status.
 */
export const RFID_ASSIGNMENT_STATUSES = [
  'assigned',
  'active',
  'disabled',
  'replaced',
  'lost',
  'deactivated',
] as const;
export type RfidAssignmentStatus = (typeof RFID_ASSIGNMENT_STATUSES)[number];

/** Statuses that hold a card/record claim. Enforced by partial unique indexes. */
export const RFID_LIVE_STATUSES = [
  'assigned',
  'active',
] as const satisfies readonly RfidAssignmentStatus[];

export const RFID_CARD_STOCK_STATUSES = ['in_stock', 'assigned', 'retired', 'voided'] as const;
export type RfidCardStockStatus = (typeof RFID_CARD_STOCK_STATUSES)[number];

/** Per-item admin verdicts on an application (requirements sections 5 and 6). */
export const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const DOCUMENT_TYPES = ['photo', 'signature', 'other'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const APPLICATION_TYPES = ['new', 'replacement'] as const;
export type ApplicationType = (typeof APPLICATION_TYPES)[number];

export const REPLACEMENT_REASONS = ['lost', 'damaged', 'incorrect_info', 'other'] as const;
export type ReplacementReason = (typeof REPLACEMENT_REASONS)[number];

export const REPLACEMENT_REQUEST_STATUSES = [
  'submitted',
  'under_review',
  'approved',
  'rejected',
  'fulfilled',
] as const;
export type ReplacementRequestStatus = (typeof REPLACEMENT_REQUEST_STATUSES)[number];

/** Student self-registration must be confirmed by an admin before use. */
export const STUDENT_ACCOUNT_STATUSES = ['pending', 'verified', 'rejected', 'disabled'] as const;
export type StudentAccountStatus = (typeof STUDENT_ACCOUNT_STATUSES)[number];

/** Sex field on the student record. `null` means simply not captured yet. */
export const SEX_VALUES = ['male', 'female', 'other', 'undisclosed'] as const;
export type SexValue = (typeof SEX_VALUES)[number];

/** Admin decision verbs on the review screen (requirements section 6). */
export const REVIEW_DECISIONS = ['approve', 'reject', 'request_correction'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];
