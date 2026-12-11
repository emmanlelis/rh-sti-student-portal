import type { ApplicationStatus, RfidCardStockStatus } from './statuses.js';

/**
 * Legal application status transitions (requirements section 3).
 *
 * Kept as data rather than scattered `if` statements so that the backend guard,
 * the admin UI action list, and the tests all read one source of truth.
 */
export const APPLICATION_STATUS_TRANSITIONS: Readonly<
  Record<ApplicationStatus, readonly ApplicationStatus[]>
> = {
  // `cancelled` is a student's own ending, and only ever for an application nobody has judged:
  // a draft they walk away from, or one still sitting in the queue. Once an administrator has
  // the application, the answer is theirs - `approved`, `rejected` or `needs_correction` - and
  // a withdrawal cannot preempt it.
  //
  // Recorded because the database disagreed with the draft half: `draft -> cancelled` is refused
  // by `id_applications_submitted_needs_timestamp`, which requires a `submitted_at` on any status
  // that is not `draft`, and a cancelled draft has never been submitted. Proved against
  // rh_sti_id_test by `cancelled-status-integration.test.ts`, and widened by
  // `20261108000002_never_submitted_statuses.ts` in Group 2, which is the group that writes it.
  //
  // `rejected` joins `cancelled` for the same reason and the same one writer: an administrator who
  // refuses a replacement request has to end the application it produced, and a replacement is
  // often still a draft when they decide - the student was asked to correct the information, not
  // to re-submit first. This is not a fourth verb for the review screen: `decisionPath` answers
  // null for anything that is not `submitted` or `under_review`, so the only path that can write
  // `draft -> rejected` is the replacement decision, and a rejection of a draft still needs the
  // explanation `application_status_history_reason_when_negative` demands.
  draft: ['submitted', 'cancelled', 'rejected'],
  submitted: ['under_review', 'rejected', 'cancelled'],
  under_review: ['needs_correction', 'approved', 'rejected'],
  needs_correction: ['submitted'],
  approved: ['for_printing', 'replacement_requested'],
  rejected: [],
  // `ready_for_release` is the Phase 5D destination and it is reached straight from `for_printing`:
  // an administrator marks a printed card ready, and the application follows it in the same
  // transaction. `rfid_assigned` stays as both a source and a target because the status is still
  // persisted by rows written before that decision, and `rfid_assigned → ready_for_release` is what
  // lets one of those rows move forward rather than sit outside the lifecycle forever.
  for_printing: ['rfid_assigned', 'ready_for_release', 'replacement_requested'],
  rfid_assigned: ['ready_for_release', 'replacement_requested'],
  ready_for_release: ['released', 'replacement_requested'],
  released: ['replacement_requested'],
  // A replacement request spawns a *new* application that walks the normal pipeline. The
  // suspended one (`A_old`) is not finished there: withdrawing or rejecting the request puts it
  // back into exactly the status the ledger recorded before the suspension, which is the five
  // restore targets below. `replaced` and `rejected` are kept as the committed map had them -
  // whether `replaced` still deserves an outbound edge is a separate ruling, and removing an
  // edge is not this file's call to make quietly.
  replacement_requested: [
    'replaced',
    'rejected',
    'approved',
    'for_printing',
    'rfid_assigned',
    'ready_for_release',
    'released',
  ],
  replaced: [],
  cancelled: [],
} as const;

export function canTransition(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return APPLICATION_STATUS_TRANSITIONS[from].includes(to);
}

export function allowedTransitions(from: ApplicationStatus): readonly ApplicationStatus[] {
  return APPLICATION_STATUS_TRANSITIONS[from];
}

/**
 * Progress track rendered by the student tracking page (requirements section 7).
 * Branch states (needs_correction, rejected, replacement) are shown separately.
 *
 * `rfid_assigned` is not one of the steps: RFID assignment is a property of the student, not of the
 * card being made ready (Phase 5D), so a row in that status is shown as a branch rather than as
 * progress. It remains in `APPLICATION_STATUSES`, in the database CHECKs and in the transition map,
 * because the track is presentation and the union is persisted data - and because `stepIndex`
 * answers -1 for anything off the track, which is exactly the answer `rejected` already gets.
 */
export const APPLICATION_PROGRESS_STEPS = [
  'submitted',
  'under_review',
  'approved',
  'for_printing',
  'ready_for_release',
  'released',
] as const satisfies readonly ApplicationStatus[];

export function stepIndex(status: ApplicationStatus): number {
  return APPLICATION_PROGRESS_STEPS.indexOf(status as (typeof APPLICATION_PROGRESS_STEPS)[number]);
}

/** Statuses after which the student may no longer edit the application. */
export const APPLICATION_EDITABLE_STATUSES: readonly ApplicationStatus[] = [
  'draft',
  'needs_correction',
];

export function isEditable(status: ApplicationStatus): boolean {
  return APPLICATION_EDITABLE_STATUSES.includes(status);
}

/** A reason is mandatory whenever an application is sent back (requirements section 6). */
export function requiresReason(status: ApplicationStatus): boolean {
  return status === 'rejected' || status === 'needs_correction';
}

/**
 * The RFID stock statuses that mean *unissued plastic with a future*: `in_stock`, and the visitor's
 * pass the school keeps back since 2026-11-23. Both are retired and voided by the same two office
 * writes, and both replay a registration instead of refusing it - a card nobody holds has not gone
 * anywhere, whichever shelf of the office it is sitting on.
 *
 * Assignable stock is deliberately narrower and is not stated here: `in_stock` alone. A pass is not
 * a student credential, and the row that says otherwise is the bug the status exists to prevent.
 */
export const RFID_CARD_UNISSUED_STATUSES: readonly RfidCardStockStatus[] = [
  'in_stock',
  'visitor_pass',
];

export function isRfidCardUnissued(status: RfidCardStockStatus): boolean {
  return RFID_CARD_UNISSUED_STATUSES.includes(status);
}

/**
 * The RFID stock statuses that mean *a student may be named on this plastic*: `assigned`, and
 * `disabled` - the credential switched off. Every writer that ends a live assignment moves the card
 * out of one of these two, so the set is stated once here rather than as the word `assigned` at the
 * bottom of four transactions.
 *
 * The 2026-11-24 ruling that let the office switch off spare plastic makes the name narrower than the
 * status alone: a `disabled` card is in this set because an ending has to be able to reach it, not
 * because a name is always on it. A pass or a spare switched off at the drawer carries no assignment,
 * and the writers that use this set as a from-set are only ever reached through a live ledger row,
 * which is the fact that does say a name is on the card.
 */
export const RFID_CARD_LIVE_STATUSES: readonly RfidCardStockStatus[] = ['assigned', 'disabled'];

export function isRfidCardLive(status: RfidCardStockStatus): boolean {
  return RFID_CARD_LIVE_STATUSES.includes(status);
}

/**
 * The RFID stock statuses the inventory list offers its four buttons on: `in_stock`, `visitor_pass`
 * and `assigned` (owner's ruling of 2026-11-24). Each can be lost, retired, disabled or voided,
 * because each still has a future the office is deciding about.
 *
 * The other four are not here, and each is absent for its own reason. `lost`, `voided` and `disabled`
 * are the three statuses with exactly one way back - Recover for the first two, Re-instate for the
 * third - and a card that has one door does not get asked to choose between four. `retired` is the
 * only status with no door at all.
 *
 * `isRfidCardUnissued` is the narrower question of *nobody holds this*, which the register still asks
 * when it replays a registration; this set answers *the office has moves left to make*, and includes
 * the card a student is wearing.
 */
export const RFID_CARD_ACTIONABLE_STATUSES: readonly RfidCardStockStatus[] = [
  'in_stock',
  'visitor_pass',
  'assigned',
];

export function isRfidCardActionable(status: RfidCardStockStatus): boolean {
  return RFID_CARD_ACTIONABLE_STATUSES.includes(status);
}
