import type {
  ApplicationStatus,
  IdRecordStatus,
  ReviewStatus,
  RfidDisplayState,
  StudentAccountStatus,
} from '@rh-sti/shared';

import type { StatusTone } from '../components/ui/StatusBadge';

/**
 * How a status reads on screen.
 *
 * The vocabularies themselves come from `@rh-sti/shared`, so a status the backend can hold is
 * a status this file must be able to colour - which is why these are exhaustive `Record`s
 * rather than a `default` branch. Adding a status to the workflow without adding its tone
 * here is a type error, not a grey badge someone notices three phases later.
 */

export function formatStatusLabel(status: string): string {
  return status
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

const APPLICATION_TONES: Record<ApplicationStatus, StatusTone> = {
  draft: 'neutral',
  submitted: 'info',
  under_review: 'info',
  needs_correction: 'warning',
  approved: 'success',
  rejected: 'danger',
  for_printing: 'success',
  rfid_assigned: 'success',
  ready_for_release: 'success',
  released: 'success',
  replacement_requested: 'warning',
  replaced: 'success',
  // A student's own ending, not a judgement: neither a refusal nor a delay, so neither colour.
  cancelled: 'neutral',
};

export function applicationTone(status: ApplicationStatus): StatusTone {
  return APPLICATION_TONES[status];
}

const REVIEW_TONES: Record<ReviewStatus, StatusTone> = {
  pending: 'neutral',
  approved: 'success',
  rejected: 'danger',
};

export function reviewTone(status: ReviewStatus): StatusTone {
  return REVIEW_TONES[status];
}

const ACCOUNT_TONES: Record<StudentAccountStatus, StatusTone> = {
  pending: 'warning',
  verified: 'success',
  rejected: 'danger',
  disabled: 'neutral',
};

export function accountTone(status: StudentAccountStatus): StatusTone {
  return ACCOUNT_TONES[status];
}

/**
 * Whether a name earns the check mark.
 *
 * One rule, asked in twelve places: `verified` is the only status a mark can stand for, because it is
 * the only one whose absence is not itself the news. `disabled` and `rejected` say something a tick
 * would contradict, and a row with no account has no verdict to show at all - so all three keep the
 * word and take no mark.
 *
 * `null` and `undefined` are both in the signature because the surfaces differ: the roster list holds
 * `accountStatus: null` for a row nobody registered, while a session may not have a student record yet.
 * The parameter is a plain `string` rather than the enum because two of the projections carry the
 * column loosely; anything that is not the one word takes no mark, so the looseness is safe here.
 */
export function isVerifiedAccount(status: string | null | undefined): boolean {
  return status === 'verified';
}

const ID_RECORD_TONES: Record<IdRecordStatus, StatusTone> = {
  pending_print: 'neutral',
  printed: 'info',
  ready_for_release: 'success',
  released: 'success',
  // A superseded card is history, not a failure; a withdrawn one was stopped on purpose.
  replaced: 'neutral',
  deactivated: 'danger',
};

export function idRecordTone(status: IdRecordStatus): StatusTone {
  return ID_RECORD_TONES[status];
}

/**
 * The RFID register speaks in derived display states, one label for the card-and-assignment pair.
 * A superseded credential is history like a replaced card; a voided one was written off on purpose.
 */
const RFID_DISPLAY_TONES: Record<RfidDisplayState, StatusTone> = {
  ACTIVE: 'success',
  UNASSIGNED: 'info',
  // Neither spare nor issued to a name: it is shelf stock of another kind, so it reads quieter than
  // the `info` a card waiting for its first holder gets.
  VISITOR_PASS: 'neutral',
  // Switched off on purpose, the same fact a deactivated card on the print desk carries. The
  // credential is still live, which is what the row's note says; the badge says it is not working.
  DISABLED: 'danger',
  LOST: 'warning',
  REPLACED: 'neutral',
  RETIRED: 'neutral',
  VOIDED: 'danger',
};

export function rfidDisplayTone(state: RfidDisplayState): StatusTone {
  return RFID_DISPLAY_TONES[state];
}

/**
 * The word a card row wears, for every state the register can derive.
 *
 * Seven of the eight are the state's own word, because the office already says them; `visitor_pass` is not,
 * and the ruling of 2026-11-23 named it a *Visitor's pass* - the same words the stock dropdown and the
 * line under the UID use, which is why the row could say one thing in prose and another on its chip.
 * The table is exhaustive for the same reason the tones are: a state added without a word here is a type
 * error, not a raw enum that reaches the screen.
 */
const RFID_DISPLAY_LABELS: Record<RfidDisplayState, string> = {
  ACTIVE: 'Active',
  DISABLED: 'Disabled',
  UNASSIGNED: 'Unassigned',
  VISITOR_PASS: "Visitor's pass",
  LOST: 'Lost',
  REPLACED: 'Replaced',
  RETIRED: 'Retired',
  VOIDED: 'Voided',
};

export function rfidDisplayLabel(state: RfidDisplayState): string {
  return RFID_DISPLAY_LABELS[state];
}

/**
 * Timestamps arrive as ISO strings from the API.
 *
 * The database sends UTC, and a reviewer reading "submitted 09:14" needs it in the timezone
 * of the office they are standing in, so the browser's locale is the right one to ask.
 */
export function formatDateTime(value: string | null): string {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString();
}
