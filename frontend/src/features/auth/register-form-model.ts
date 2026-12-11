import {
  APPLICATION_TEXT_LIMITS,
  CONTACT_NUMBER_MESSAGE,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MAX_MESSAGE,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MIN_MESSAGE,
  STUDENT_NUMBER_MESSAGE,
  STUDENT_NUMBER_PATTERN,
  dateOfBirthProblem,
  isContactNumberFormat,
  textLimitMessage,
  type ApplicationTextField,
} from '@rh-sti/shared';

import type { FieldIssue } from '../../lib/api';

/**
 * The sign-up form, as data rather than as a screen.
 *
 * Same reason the application form has a model file of its own: the rules below decide when a
 * person may press Create account, and a rule that only exists inside a component can only be
 * checked by clicking. What the API answers to `POST /auth/register` is the whole of this form and
 * nothing else - the emergency contact is not part of it. Opening an account is not a reason to
 * name somebody to call, and the boxes for that live with the request that needs them, in
 * `../applications/emergency-contact-form`.
 *
 * What the server checks that this file deliberately does not: whether an email address is
 * real, whether the student number belongs to this particular person, and whether either is
 * already taken. Those have one answer and it lives in the database, so the request asks and
 * the reply is shown under the field it names.
 */

export type RegisterField =
  | 'firstName'
  | 'middleName'
  | 'lastName'
  | 'studentNumber'
  | 'dateOfBirth'
  | 'address'
  | 'contactNumber'
  | 'email'
  | 'password'
  | 'confirmPassword';

/** Every box holds a string, because that is what an `<input>` reports; blank is `''`, not `null`. */
export type RegisterValues = Record<RegisterField, string>;

export type RegisterErrors = Partial<Record<RegisterField, string>>;

/**
 * The body `POST /api/v1/auth/register` accepts: every field, including the repeat, which the
 * schema compares rather than trusts. Middle name travels as the empty string when it is blank -
 * the server turns that into `null`, and does not accept `null` itself.
 */
export type RegisterRequest = RegisterValues;

/**
 * One row per input, in the order a student reads them: who they are, how to reach them, then
 * the two halves of a credential.
 *
 * `limit` doubles as the character counter under the box, and `required` is what the empty-field
 * sentence and the disabled button both consult, so a field cannot be required in one place and
 * optional in another.
 */
export type RegisterFieldSpec = {
  readonly field: RegisterField;
  readonly label: string;
  readonly type: 'text' | 'email' | 'tel' | 'password' | 'date';
  readonly autoComplete: string;
  readonly required: boolean;
  readonly limit?: number;
  readonly hint?: string;
  readonly placeholder?: string;
};

/** The free-text field whose ceiling the API already publishes for the application form. */
const PROFILE_TEXT_FIELDS: readonly RegisterField[] = ['address'];

export const REGISTER_FIELDS: readonly RegisterFieldSpec[] = [
  {
    field: 'firstName',
    label: 'First name',
    type: 'text',
    autoComplete: 'given-name',
    required: true,
    limit: 80,
  },
  {
    field: 'middleName',
    label: 'Middle name',
    type: 'text',
    autoComplete: 'additional-name',
    required: false,
    limit: 80,
    hint: 'Leave blank if you do not have one.',
  },
  {
    field: 'lastName',
    label: 'Last name',
    type: 'text',
    autoComplete: 'family-name',
    required: true,
    limit: 80,
  },
  {
    field: 'studentNumber',
    label: 'Student ID number',
    type: 'text',
    autoComplete: 'off',
    required: true,
    placeholder: '2026-00001',
    hint: 'The number on your ID, in the form YYYY-NNNNN.',
  },
  {
    field: 'dateOfBirth',
    label: 'Date of birth',
    type: 'date',
    autoComplete: 'bday',
    required: true,
    hint: 'Your birthday, as it appears on your school records.',
  },
  {
    field: 'address',
    label: 'Complete address',
    type: 'text',
    autoComplete: 'street-address',
    required: true,
    limit: APPLICATION_TEXT_LIMITS.address,
    hint: 'House or site, barangay, city, province.',
  },
  {
    field: 'contactNumber',
    label: 'Contact number',
    type: 'tel',
    autoComplete: 'tel',
    required: true,
    placeholder: '+63 917 555 0123',
    hint: 'Include the country or area code.',
  },
  {
    field: 'email',
    label: 'Email address',
    type: 'email',
    autoComplete: 'username',
    required: true,
    hint: 'You will sign in with this address, or with your student ID number.',
  },
  {
    field: 'password',
    label: 'Password',
    type: 'password',
    autoComplete: 'new-password',
    required: true,
    hint: `At least ${PASSWORD_MIN_LENGTH} characters. Spaces are allowed, so a phrase you can remember is better than a short code.`,
  },
  {
    field: 'confirmPassword',
    label: 'Confirm password',
    type: 'password',
    autoComplete: 'new-password',
    required: true,
  },
];

export function emptyRegisterValues(): RegisterValues {
  const values = {} as Record<RegisterField, string>;
  for (const spec of REGISTER_FIELDS) values[spec.field] = '';
  return values;
}

/**
 * Trimmed, except the two password boxes.
 *
 * A space at either end of a password is a character the student typed, and the server hashes
 * what it receives - trimming on the way out would store a secret the student did not choose and
 * then refuse their own when they typed it again.
 */
export function normalizeRegister(values: RegisterValues): RegisterRequest {
  const trimmed = {} as Record<RegisterField, string>;
  for (const spec of REGISTER_FIELDS) {
    trimmed[spec.field] =
      spec.type === 'password' ? values[spec.field] : (values[spec.field] ?? '').trim();
  }
  return trimmed;
}

/** Why one value that is present is not one the API would take, or `null`. */
function formatProblem(field: RegisterField, value: string): string | null {
  if (field === 'studentNumber') {
    return STUDENT_NUMBER_PATTERN.test(value) ? null : STUDENT_NUMBER_MESSAGE;
  }
  if (field === 'dateOfBirth') {
    return dateOfBirthProblem(value);
  }
  if (field === 'contactNumber') {
    return isContactNumberFormat(value) ? null : CONTACT_NUMBER_MESSAGE;
  }
  if ((PROFILE_TEXT_FIELDS as readonly string[]).includes(field)) {
    const key = field as ApplicationTextField;
    return value.length > APPLICATION_TEXT_LIMITS[key] ? textLimitMessage(key) : null;
  }
  if (field === 'password') {
    if (value.length > PASSWORD_MAX_LENGTH) return PASSWORD_MAX_MESSAGE;
    return value.length < PASSWORD_MIN_LENGTH ? PASSWORD_MIN_MESSAGE : null;
  }
  return null;
}

/**
 * Every problem with the typed form, one sentence per field.
 *
 * A blank box gets the required sentence and nothing else: "Enter a valid contact number." under
 * an empty field blames someone for a mistake they did not make. Middle name is the one optional
 * field, so blank is a complete answer rather than an incomplete one. Input is never rewritten on
 * the way through, so what a student typed survives a refused submission exactly as they typed it.
 */
export function validateRegister(values: RegisterValues): RegisterErrors {
  const trimmed = normalizeRegister(values);
  const errors: RegisterErrors = {};

  for (const spec of REGISTER_FIELDS) {
    const value = trimmed[spec.field];

    if (value.length === 0) {
      if (spec.required) errors[spec.field] = `${spec.label} is required.`;
      continue;
    }

    const problem = formatProblem(spec.field, value);
    if (problem) errors[spec.field] = problem;
  }

  // Compared here rather than per field: the second box is only wrong in terms of the first,
  // and the server runs the same comparison before it hashes anything.
  if (trimmed.confirmPassword.length > 0 && trimmed.confirmPassword !== trimmed.password) {
    errors.confirmPassword = 'The two passwords do not match.';
  }

  return errors;
}

/** Is the form worth sending? Blank fields count as not yet, which is what dims the button. */
export function isRegisterComplete(values: RegisterValues): boolean {
  return REGISTER_FIELDS.every((spec) => !spec.required || values[spec.field].trim().length > 0);
}

/**
 * The server's refusals, moved onto the boxes they name.
 *
 * `path` is the field the schema rejected, so a 422 about `address` lands under the address and
 * not in a paragraph nobody reads. An issue about a field this form does not have stays in the
 * error panel, because dropping it would hide the only description of what went wrong.
 */
export function applyServerIssues(
  local: RegisterErrors,
  issues: readonly FieldIssue[],
): { errors: RegisterErrors; unassigned: readonly FieldIssue[] } {
  const known = new Set<string>(REGISTER_FIELDS.map((spec) => spec.field));
  const errors: RegisterErrors = { ...local };
  const unassigned: FieldIssue[] = [];

  for (const issue of issues) {
    if (known.has(issue.path)) errors[issue.path as RegisterField] = issue.message;
    else unassigned.push(issue);
  }

  return { errors, unassigned };
}
