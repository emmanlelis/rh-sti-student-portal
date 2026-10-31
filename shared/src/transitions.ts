import type { ApplicationStatus } from './statuses.js';

/**
 * Legal application status transitions (requirements section 3).
 *
 * Kept as data rather than scattered `if` statements so that the backend guard,
 * the admin UI action list, and the tests all read one source of truth.
 */
export const APPLICATION_STATUS_TRANSITIONS: Readonly<
  Record<ApplicationStatus, readonly ApplicationStatus[]>
> = {
  draft: ['submitted'],
  submitted: ['under_review', 'rejected'],
  under_review: ['needs_correction', 'approved', 'rejected'],
  needs_correction: ['submitted'],
  approved: ['for_printing', 'replacement_requested'],
  rejected: [],
  for_printing: ['rfid_assigned', 'replacement_requested'],
  rfid_assigned: ['ready_for_release', 'replacement_requested'],
  ready_for_release: ['released', 'replacement_requested'],
  released: ['replacement_requested'],
  // A replacement request spawns a *new* application that walks the normal
  // pipeline; the superseded application ends here.
  replacement_requested: ['replaced', 'rejected'],
  replaced: [],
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
 */
export const APPLICATION_PROGRESS_STEPS = [
  'submitted',
  'under_review',
  'approved',
  'for_printing',
  'rfid_assigned',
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
