import { z } from 'zod';

import {
  APPLICATION_TEXT_LIMITS,
  isApplicationTextField,
  type ApplicationTextField,
} from './application-fields.js';
import { PHONE_MESSAGE, PHONE_PATTERN } from './identifiers.js';

/**
 * The fields a student corrects on their own account, after sign-up.
 *
 * Registration asks for some of these and the application form for others; this is the third door,
 * and it is the one that stays open. The rules therefore come from the shapes already in use rather
 * than from new numbers: the name ceiling is the one `POST /auth/register` holds them to today, the
 * course and year-level ceilings are `APPLICATION_TEXT_LIMITS`, and the contact number is the same
 * pattern `phoneSchema` checks. A second literal for any of them would be a second rule that the
 * profile form could satisfy while the API refused it - or, worse, refuse something the API accepts
 * and leave a student with a red box they cannot get past.
 *
 * The student number is absent on purpose. It is the school's own key for the person, unique in
 * `students` and matched against the roster when an account is verified, so a form the student
 * fills in cannot be allowed to move it.
 *
 * The blank boxes here mean *empty*, not *unchanged*: every field travels on one request, so a
 * body describes the whole profile and a cleared address is stored as NULL. That is why each rule
 * accepts the empty string - a form cannot send an absence it has just rendered an input for.
 */

/** The three name parts, at the ceiling sign-up already uses. */
export const PROFILE_NAME_LIMITS = {
  firstName: 80,
  middleName: 80,
  lastName: 80,
} as const;

export type ProfileNameField = keyof typeof PROFILE_NAME_LIMITS;

/**
 * The counter text for every capped box on the form.
 *
 * The academic fields take `APPLICATION_TEXT_LIMITS` rather than numbers of their own: the course
 * typed on an application and the course corrected on a profile are the same column, so one ceiling
 * governs both and the sentence under the box cannot promise more than the API gives.
 */
export function profileLimitMessage(field: ProfileNameField | ApplicationTextField): string {
  const limit: number = isApplicationTextField(field)
    ? APPLICATION_TEXT_LIMITS[field]
    : PROFILE_NAME_LIMITS[field];
  return `Keep this to ${limit} characters or fewer.`;
}

/** Required, trimmed, capped - the same three sentences the sign-up form says. */
export function profileNameSchema(label: string, limit: number) {
  return z.string().trim().min(1, `${label} is required.`).max(limit, `${label} is too long.`);
}

/**
 * A box the student may leave empty, including one the school filled in first.
 *
 * Trimmed, then capped, then blank becomes NULL rather than `''`, because the column's own NULL is
 * what every reader already shows as "not on file" and a stored space is a second answer to that
 * question - one that renders as a gap.
 */
export function optionalTextField(label: string, limit: number) {
  return z
    .string()
    .trim()
    .max(limit, `${label} is too long.`)
    .optional()
    .transform((value) => (value && value.length > 0 ? value : null));
}

/**
 * The contact number, or the empty box that says the student has none.
 *
 * The same pattern object `phoneSchema` is built from, so the number a card prints and the number a
 * student corrects are judged by one rule. Absent is treated as blank: this field is cleared by
 * leaving it, never by leaving it out of a request.
 */
export const optionalContactNumberSchema = z
  .string()
  .trim()
  .optional()
  .refine((value) => !value || value.length === 0 || PHONE_PATTERN.test(value), PHONE_MESSAGE)
  .transform((value) => (value && value.length > 0 ? value : null));

/**
 * The date of birth, in the one shape the column and the browser both speak.
 *
 * `students.date_of_birth` is a `date`, and `<input type="date">` reports `YYYY-MM-DD` or an empty
 * string, so the wire format is the storage format and no translation has to be right in two
 * places. The shape test alone is not enough: `2026-02-30` matches it, and PostgreSQL would refuse
 * that row at insert time with an error the student cannot act on. So the calendar is checked here
 * - the date is rebuilt and required to come back the same, which rejects the impossible day of
 * every short month and every February 29th in a non-leap year - along with the two claims about a
 * birth that the shape cannot make: a person is not born in the future, and nobody studying here
 * was born before {@link MIN_BIRTH_YEAR}.
 */
const DATE_OF_BIRTH_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/** Below this the answer is not a typo about a student, it is a different kind of mistake. */
const MIN_BIRTH_YEAR = 1900;

export const DATE_OF_BIRTH_MESSAGE =
  'Enter a real date of birth in the form YYYY-MM-DD, for example 2006-03-14.';

export const DATE_OF_BIRTH_FUTURE_MESSAGE = 'A date of birth cannot be in the future.';

/**
 * Why a typed date is not one this school would store, or `null` when it is.
 *
 * The sentence comes from here rather than from each caller so that the box, the request schema and
 * the database agree about what is wrong; a browser that invented its own wording would refuse a
 * value the API accepted, or promise one it refused.
 */
export function dateOfBirthProblem(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!DATE_OF_BIRTH_SHAPE.test(trimmed)) return DATE_OF_BIRTH_MESSAGE;

  const year = Number(trimmed.slice(0, 4));
  const month = Number(trimmed.slice(5, 7));
  const day = Number(trimmed.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  const isRealDay =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;

  if (!isRealDay || year < MIN_BIRTH_YEAR) return DATE_OF_BIRTH_MESSAGE;
  if (date.getTime() > Date.now()) return DATE_OF_BIRTH_FUTURE_MESSAGE;

  return null;
}

/** The sign-up answer: the same date, and no blank. */
export const dateOfBirthSchema = z
  .string()
  .trim()
  .min(1, 'Date of birth is required.')
  .superRefine((value, ctx) => {
    const problem = dateOfBirthProblem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/**
 * A box the student may leave empty, cleared by leaving it: the profile's rule.
 *
 * Absent is treated as blank, exactly as `optionalContactNumberSchema` treats it, so a client that
 * does not know about the column cannot be told it wrote an invalid date by leaving it out.
 */
export const optionalDateOfBirthSchema = z
  .string()
  .trim()
  .optional()
  .superRefine((value, ctx) => {
    const problem = dateOfBirthProblem(value ?? '');
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  })
  .transform((value) => (value && value.length > 0 ? value : null));

/** What the three optional boxes come back as: a value, or nothing. */
export type OptionalProfileText = string | null;
