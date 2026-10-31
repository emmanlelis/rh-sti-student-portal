import { z } from 'zod';

import { MAX_UID_HEX_LENGTH, MIN_UID_HEX_LENGTH, normalizeRfidUid } from './rfid-uid.js';

/**
 * Student number format taken from the worked example in requirements section 9
 * (`2026-00001`). Confirm against the live RH-STI roster before Phase 2; if the
 * institution uses a different pattern this constant is the only place to change.
 */
export const STUDENT_NUMBER_PATTERN = /^\d{4}-\d{5}$/;

export const studentNumberSchema = z
  .string()
  .trim()
  .regex(STUDENT_NUMBER_PATTERN, 'Use the format YYYY-NNNNN, for example 2026-00001.');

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

export const emailSchema = z.email().toLowerCase();

export const phoneSchema = z
  .string()
  .trim()
  .regex(/^[+\d][\d\s\-()]{6,19}$/, 'Enter a valid contact number.');
