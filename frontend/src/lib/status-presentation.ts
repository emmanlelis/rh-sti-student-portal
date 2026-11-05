import type { ApplicationStatus, ReviewStatus, StudentAccountStatus } from '@rh-sti/shared';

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
