import { z } from 'zod';

import { MAX_UID_HEX_LENGTH, MIN_UID_HEX_LENGTH, normalizeRfidUid } from './rfid-uid.js';

/**
 * Student number format taken from the worked example in requirements section 9
 * (`2026-00001`). Confirm against the live RH-STI roster before Phase 2; if the
 * institution uses a different pattern this constant is the only place to change.
 */
export const STUDENT_NUMBER_PATTERN = /^\d{4}-\d{5}$/;

/** Named so a form that checks the shape shows the API's sentence rather than a paraphrase. */
export const STUDENT_NUMBER_MESSAGE = 'Use the format YYYY-NNNNN, for example 2026-00001.';

export const studentNumberSchema = z
  .string()
  .trim()
  .regex(STUDENT_NUMBER_PATTERN, STUDENT_NUMBER_MESSAGE);

export const uidSchema = z
  .string()
  .min(1, 'RFID UID is required.')
  .transform((raw, ctx) => {
    const result = normalizeRfidUid(raw);
    if (!result.ok) {
      ctx.addIssue({ code: 'custom', message: result.message });
      return z.NEVER;
    }
    return result.uid;
  });

export const RFID_UID_MIN_LENGTH = MIN_UID_HEX_LENGTH;
export const RFID_UID_MAX_LENGTH = MAX_UID_HEX_LENGTH;

/**
 * A Learner Reference Number, as the school types it: twelve digits and nothing else.
 *
 * The reference card's is `107949150106`. Spaces and hyphens are refused rather than stripped,
 * because a number copied from a form that used them prints a twelve-digit box with a gap in the
 * middle, and the desk finds that out on the card rather than here. The card desk validates against
 * this while typing and the database refuses it again on the way in
 * (`id_records_lrn_shape`), so the same rule cannot be met by one and broken by the other.
 */
export const LRN_DIGITS = 12;
export const LRN_PATTERN = /^\d{12}$/;
export const LRN_MESSAGE = 'An LRN is twelve digits, with no spaces or dashes.';

export function isLrn(value: string): boolean {
  return LRN_PATTERN.test(value.trim());
}

export const lrnSchema = z.string().trim().regex(LRN_PATTERN, LRN_MESSAGE);

export const emailSchema = z.email().toLowerCase();

/**
 * The one rule a contact number has to satisfy, named so the application form can check the
 * same thing in the browser without restating it (see `application-fields.ts`).
 */
export const PHONE_PATTERN = /^[+\d][\d\s\-()]{6,19}$/;
export const PHONE_MESSAGE = 'Enter a valid contact number.';

export const phoneSchema = z.string().trim().regex(PHONE_PATTERN, PHONE_MESSAGE);
