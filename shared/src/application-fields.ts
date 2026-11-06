/**
 * The application form's field contract (requirements sections 5 and 9).
 *
 * A student types exactly five things into an application: course, year level, address,
 * contact number and school email. Each of those limits used to exist in one place only -
 * the backend request schema - which left a browser form with nothing honest to say before
 * a request failed. Living here, the same numbers serve the zod schema that refuses a
 * request, the input that shows the counter, and `test/application-schema-contract.test.ts`
 * which fails the build if the schema ever drifts from them.
 *
 * Name and student number are deliberately absent: they are copied from the verified
 * student row and never accepted from a form (requirement 17).
 */

import { PHONE_MESSAGE, PHONE_PATTERN } from './identifiers.js';

/** Maximum length of each free-text information field, in characters. */
export const APPLICATION_TEXT_LIMITS = {
  course: 60,
  yearLevel: 20,
  address: 300,
} as const;

export type ApplicationTextField = keyof typeof APPLICATION_TEXT_LIMITS;

/** Every field a student may edit, in the order a form presents them. */
export const APPLICATION_INFORMATION_FIELDS = [
  'course',
  'yearLevel',
  'address',
  'contactNumber',
  'schoolEmail',
] as const;

export type ApplicationInformationField = (typeof APPLICATION_INFORMATION_FIELDS)[number];

export function isApplicationTextField(field: string): field is ApplicationTextField {
  return Object.hasOwn(APPLICATION_TEXT_LIMITS, field);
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

/**
 * School email, checked before the request is sent.
 *
 * Deliberately looser than the server's `z.email()`: an odd local part or an underscore slips
 * through here and is refused by the API, which names the field in its answer. That direction is
 * the safe one. The direction that is not safe - this refusing an address the API would take -
 * leaves a student staring at a red box with no way to submit, so it is not allowed, and
 * `shared/test/application-fields.test.ts` pins it against the real schema over a corpus instead
 * of trusting this comment.
 *
 * That is also why a domain label may end in a hyphen even though no hostname is allowed to:
 * `z.email()` accepts `xn--` punycode labels, and a shape test that ends every label on an
 * alphanumeric would veto exactly those.
 */
const SCHOOL_EMAIL_SHAPE =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*)*\.[A-Za-z]{2,}$/u;

export function isSchoolEmailShape(value: string): boolean {
  return SCHOOL_EMAIL_SHAPE.test(value.trim());
}

export const SCHOOL_EMAIL_MESSAGE = 'Enter a valid school email address.';

/** Copy for the ceiling, so the counter under an input cannot disagree with the API. */
export function textLimitMessage(field: ApplicationTextField): string {
  return `Keep this to ${APPLICATION_TEXT_LIMITS[field]} characters or fewer.`;
}
