import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MAX_MESSAGE,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MIN_MESSAGE,
} from '@rh-sti/shared';

import type { AccountSection } from './account-list';

/**
 * The two boxes an administrator fills in to hand a student a new secret.
 *
 * Kept out of the page for the same reason the sign-up rules are: these are the checks the API
 * makes against the same constants, so a screen that guessed would either refuse a password the
 * server accepts or, worse, offer one it will reject after the write has already been planned.
 * `confirmPassword` is the one rule here that the server does not share - the body carries a single
 * `password` field, and the second box exists only because a mistyped secret, handed over in
 * person at a desk, is a rewrite of the record and a new sign-in refusal for the office.
 */

export type ResetForm = {
  readonly password: string;
  readonly confirmPassword: string;
};

export type ResetField = keyof ResetForm;

export const EMPTY_RESET_FORM: ResetForm = { password: '', confirmPassword: '' };

/** Shown under the first box, phrased as the server's own rule rather than as a strength meter. */
export const RESET_PASSWORD_HINT = `At least ${PASSWORD_MIN_LENGTH} characters. Spaces are allowed, so a phrase the student can remember is better than a short code.`;

export const RESET_MISMATCH_MESSAGE = 'The two passwords do not match.';

/**
 * Which section offers a new secret: the verified list, and no other.
 *
 * This is a property of the list on screen, not of the row in it. Every row the verified section
 * holds was answered by `?accountStatus=verified`, so there is no login here that does not exist and
 * no roster row that nobody registered - the two cases the button used to have to refuse. The other
 * four sections are where decisions are made, and an office that reaches a locked-out student through
 * Awaiting validation or Disabled settles the access question there; the secret comes after the
 * verdict, not beside it.
 */
export function canResetPassword(section: AccountSection): boolean {
  return section === 'verified';
}

/** Errors by field, so each message sits under the box that caused it. */
export function validateReset(form: ResetForm): Partial<Record<ResetField, string>> {
  const errors: Partial<Record<ResetField, string>> = {};

  // Not trimmed, here or at the server: a space the administrator typed is part of the secret, and
  // trimming one box would store a password that differs from what was shown twice.
  if (form.password.length < PASSWORD_MIN_LENGTH) {
    errors.password = PASSWORD_MIN_MESSAGE;
  } else if (form.password.length > PASSWORD_MAX_LENGTH) {
    errors.password = PASSWORD_MAX_MESSAGE;
  }

  if (form.confirmPassword.length > 0 && form.confirmPassword !== form.password) {
    errors.confirmPassword = RESET_MISMATCH_MESSAGE;
  }

  return errors;
}

/** Whether the confirm button may send anything, computed from the same rules as the messages. */
export function canSubmitReset(form: ResetForm): boolean {
  return (
    form.password.length > 0 &&
    form.confirmPassword.length > 0 &&
    Object.keys(validateReset(form)).length === 0
  );
}

/**
 * What the screen tells the office once the write is done.
 *
 * The count is the server's, and the sentence has to be honest about what it means: the student is
 * signed out of every browser that was open, but a tab holding an already-issued access token keeps
 * working until that token expires on its own.
 */
export function resetNotice(name: string, studentNumber: string, revokedSessions: number): string {
  const sessions =
    revokedSessions === 0
      ? 'No session was open, so nothing was signed out.'
      : `${revokedSessions} ${revokedSessions === 1 ? 'session was' : 'sessions were'} signed out.`;

  return `Password reset for ${name} (${studentNumber}). ${sessions} A tab that was already open stays usable until its access token expires.`;
}
