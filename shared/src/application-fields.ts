/**
 * The application form's field contract (requirements sections 5 and 9).
 *
 * A student answers six things on an application: a grade, a section, a track, the cluster under that
 * track, an address and a contact number. Grade, track and cluster are choices off the school's own
 * lists ({@link ./programmes.js}); section is typed, because the school names its sections class by
 * class and no list would be complete. The boxes a student types into are the ones that carry a
 * ceiling here. Those limits used to exist in one place only - the backend request schema - which
 * left a browser form with nothing honest to say before a request failed. Living here, the same
 * numbers serve the zod schema that refuses a request, the input that shows the counter, and
 * `test/application-schema-contract.test.ts` which fails the build if the schema ever drifts.
 *
 * Grade and section lead because the card prints them in this order, and the order the questions are
 * asked in is the order the desk reads them back. The cluster follows the track it belongs under.
 *
 * Name and student number are deliberately absent: they are copied from the verified
 * student row and never accepted from a form (requirement 17).
 */

import { PHONE_MESSAGE, PHONE_PATTERN } from './identifiers.js';

/**
 * Maximum length, in characters, of each box a student types into.
 *
 * `section` is the school's own answer-shaped box: a section is a name like `Sto. Domingo`, not a
 * value off a list, so it is capped rather than checked. `course` and `yearLevel` are the ceilings of
 * the roster's own columns, which the student corrects on their profile and the office groups the
 * dashboard by - the profile form reads its numbers from here rather than from a second set, because
 * the box and the column cannot be allowed to disagree about how much either of them holds.
 */
export const APPLICATION_TEXT_LIMITS = {
  address: 300,
  section: 40,
  course: 60,
  yearLevel: 20,
} as const;

export type ApplicationTextField = keyof typeof APPLICATION_TEXT_LIMITS;

/** Every field a student may edit, in the order a form presents them. */
export const APPLICATION_INFORMATION_FIELDS = [
  'grade',
  'section',
  'track',
  'cluster',
  'address',
  'contactNumber',
] as const;

export type ApplicationInformationField = (typeof APPLICATION_INFORMATION_FIELDS)[number];

export function isApplicationTextField(field: string): field is ApplicationTextField {
  return Object.hasOwn(APPLICATION_TEXT_LIMITS, field);
}

/**
 * Whether a name the API reported is one of the boxes on the form.
 *
 * A validation failure names a field and an incomplete submission names a section, and the form has
 * to tell those apart to know whether to mark a box or move the student to a part of the page. Every
 * field key is here rather than only the typed ones, because a grade and an address fail in
 * different ways but both belong under a box.
 */
export function isApplicationInformationField(field: string): field is ApplicationInformationField {
  return (APPLICATION_INFORMATION_FIELDS as readonly string[]).includes(field);
}

/**
 * Contact number, as the API will judge it.
 *
 * This is the same pattern object `phoneSchema` is built from, not a copy of it - a second
 * literal here would be a second rule to keep in sync. A leading `+` or a digit is required,
 * so a landline written as `(02) 8123 4567` is refused here exactly as it is at the API.
 */
export function isContactNumberFormat(value: string): boolean {
  return PHONE_PATTERN.test(value.trim());
}

export const CONTACT_NUMBER_MESSAGE = PHONE_MESSAGE;

/** Copy for the ceiling, so the counter under an input cannot disagree with the API. */
export function textLimitMessage(field: ApplicationTextField): string {
  return `Keep this to ${APPLICATION_TEXT_LIMITS[field]} characters or fewer.`;
}
