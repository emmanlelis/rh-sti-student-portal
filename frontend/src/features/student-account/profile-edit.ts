import {
  APPLICATION_TEXT_LIMITS,
  CONTACT_NUMBER_MESSAGE,
  PROFILE_NAME_LIMITS,
  dateOfBirthProblem,
  isContactNumberFormat,
  profileLimitMessage,
  type ApplicationTextField,
  type ProfileNameField,
} from '@rh-sti/shared';

import type { WireStudentRecord } from '../accounts/types';

/**
 * The profile form, as data rather than as screens.
 *
 * The same reason the application and the sign-up form each have a model file: the rules below decide
 * when a student may press Save, and a rule that lives only inside a component can only be checked by
 * clicking. The API stays the authority - the body this file builds is checked again by
 * `updateProfileSchema`, which is what actually refuses - but a form that offers to send what the
 * server would refuse has only moved the failure somewhere worse.
 *
 * Every box travels on every request, so the body describes the whole profile and a cleared box means
 * "put it back to not on file". That is why the optional rules accept an empty string: a form cannot
 * send an absence for an input it has just rendered.
 *
 * Three things this file does not have boxes for. The student number is the school's own key for the
 * person - the roster is matched on it when an account is verified. The emergency contact belongs to
 * the application form, which is the door the school chose for it. And course and year level are still
 * carried in `ProfileValues`, because the body is the whole profile and a box this form never showed
 * must not arrive as a clearing - but they are not shown or editable, because the sign-up that made
 * this account was never asked them and the application is where the school reads them.
 */

/**
 * Every column the profile request speaks for.
 *
 * `course` and `yearLevel` are in it and not on the page: the PATCH body is the whole profile, so a
 * column this form does not show still has to travel with the ones it does, or a save would blank the
 * year level the registrar back-filled from the application.
 */
export type ProfileField =
  | 'firstName'
  | 'middleName'
  | 'lastName'
  | 'dateOfBirth'
  | 'email'
  | 'course'
  | 'yearLevel'
  | 'address'
  | 'contactNumber';

/** Strings, not `string | null`: an empty input is an empty string, and that is what `value` holds. */
export type ProfileValues = Record<ProfileField, string>;

export type ProfileErrors = Partial<Record<ProfileField, string>>;

/**
 * Three boxes the student's own hand does not fill.
 *
 * The name and the birthday are what the office matched the account against when it verified it, so a
 * self-service edit of them would restate the evidence the verdict was made from. They stay on the form
 * as text - a fact the student cannot correct is shown precisely so it does not look like a box they
 * left empty - and `PATCH /students/:id/profile` refuses to move them for anybody but the office.
 */
export const VERIFIED_PROFILE_FIELDS = ['firstName', 'lastName', 'dateOfBirth'] as const;

export function isVerifiedField(field: ProfileField): boolean {
  return (VERIFIED_PROFILE_FIELDS as readonly ProfileField[]).includes(field);
}

/** The sentence the form says under a box it will not hand over to the student. */
export const VERIFIED_FIELD_NOTE =
  'The office verified you against this, so only they can change it.';

export type ProfileFieldSpec = {
  readonly field: ProfileField;
  readonly label: string;
  readonly type: 'text' | 'email' | 'tel' | 'date';
  readonly autoComplete: string;
  readonly required: boolean;
  /** The copy under the box: either the ceiling, in the API's own sentence, or a hint. */
  readonly note: string;
};

/** Which free-text box the application form's ceiling governs - one column, so one cap. */
const ACADEMIC_LIMITS: Partial<Record<ProfileField, ApplicationTextField>> = {
  address: 'address',
};

const NAME_LIMITS: Partial<Record<ProfileField, ProfileNameField>> = {
  firstName: 'firstName',
  middleName: 'middleName',
  lastName: 'lastName',
};

/** One row per box, in the order a student reads them: the same seven the sign-up form asked. */
export const PROFILE_FIELDS: readonly ProfileFieldSpec[] = [
  {
    field: 'firstName',
    label: 'First name',
    type: 'text',
    autoComplete: 'given-name',
    required: true,
    note: profileLimitMessage('firstName'),
  },
  {
    field: 'middleName',
    label: 'Middle name',
    type: 'text',
    autoComplete: 'additional-name',
    required: false,
    note: `${profileLimitMessage('middleName')} Leave blank if you do not have one.`,
  },
  {
    field: 'lastName',
    label: 'Last name',
    type: 'text',
    autoComplete: 'family-name',
    required: true,
    note: profileLimitMessage('lastName'),
  },
  {
    field: 'dateOfBirth',
    label: 'Date of birth',
    type: 'date',
    autoComplete: 'bday',
    required: false,
    note: 'Your birthday, as it appears on your school records.',
  },
  {
    field: 'email',
    label: 'Email address',
    type: 'email',
    autoComplete: 'email',
    required: true,
    note: 'You sign in with this address, or with your student ID number.',
  },
  {
    field: 'address',
    label: 'Address',
    type: 'text',
    autoComplete: 'street-address',
    required: false,
    note: `${profileLimitMessage('address')} House or site, barangay, city, province.`,
  },
  {
    field: 'contactNumber',
    label: 'Contact number',
    type: 'tel',
    autoComplete: 'tel',
    required: false,
    note: 'Include the country or area code, for example +63 917 555 0123.',
  },
];

/**
 * The record, as form values.
 *
 * The email is asked for beside the record rather than read out of it, because it belongs to the login
 * and `GET /students/:id` answers with the roster row - the same split the read-only profile panel
 * already draws, and the reason a session that has not refreshed shows the address it was given.
 */
export function profileFromRecord(record: WireStudentRecord, email: string): ProfileValues {
  return {
    firstName: record.firstName,
    middleName: record.middleName ?? '',
    lastName: record.lastName,
    dateOfBirth: record.dateOfBirth ?? '',
    email,
    course: record.course ?? '',
    yearLevel: record.yearLevel ?? '',
    address: record.address ?? '',
    contactNumber: record.contactNumber ?? '',
  };
}

/**
 * Trimmed, and the address lower-cased the way the API stores it.
 *
 * The normalisation is not decoration: the saved email arrives from `GET /auth/me` already lower-case,
 * so a student who retypes theirs with a capital letter would otherwise be offered a save that
 * changes nothing and told, correctly, that the form has unsaved edits.
 */
export function normalizeProfile(values: ProfileValues): ProfileValues {
  return {
    firstName: values.firstName.trim(),
    middleName: values.middleName.trim(),
    lastName: values.lastName.trim(),
    dateOfBirth: values.dateOfBirth.trim(),
    email: values.email.trim().toLowerCase(),
    course: values.course.trim(),
    yearLevel: values.yearLevel.trim(),
    address: values.address.trim(),
    contactNumber: values.contactNumber.trim(),
  };
}

/** Why a value that is present is not one the API would take, or `null`. */
function formatProblem(spec: ProfileFieldSpec, value: string): string | null {
  const nameKey = NAME_LIMITS[spec.field];
  if (nameKey) {
    return value.length > PROFILE_NAME_LIMITS[nameKey] ? `${spec.label} is too long.` : null;
  }

  const academicKey = ACADEMIC_LIMITS[spec.field];
  if (academicKey) {
    return value.length > APPLICATION_TEXT_LIMITS[academicKey]
      ? `${spec.label} is too long.`
      : null;
  }

  if (spec.field === 'dateOfBirth') {
    return dateOfBirthProblem(value);
  }

  if (spec.field === 'contactNumber') {
    return isContactNumberFormat(value) ? null : CONTACT_NUMBER_MESSAGE;
  }

  // The email is the one box left alone: `z.email()` accepts a wider set of addresses than any
  // shape test written here would, and a false refusal leaves a student with a red box they cannot
  // get past. The server answers `EMAIL_IN_USE` when the address belongs to somebody else, which is
  // a fact only the database holds.
  return null;
}

/**
 * Every problem with the typed profile, one sentence per box.
 *
 * A blank box gets the required sentence and nothing else, because "Enter a valid contact number."
 * under an empty field blames somebody for a mistake they did not make. Input is never rewritten on
 * the way through, so what a student typed survives a refused save exactly as they typed it.
 */
export function validateProfile(values: ProfileValues): ProfileErrors {
  const trimmed = normalizeProfile(values);
  const errors: ProfileErrors = {};

  for (const spec of PROFILE_FIELDS) {
    const value = trimmed[spec.field];

    if (value.length === 0) {
      if (spec.required) errors[spec.field] = `${spec.label} is required.`;
      continue;
    }

    const problem = formatProblem(spec, value);
    if (problem) errors[spec.field] = problem;
  }

  return errors;
}

/** The body `PATCH /students/:id/profile` takes: every box, a blank one as null. */
export type ProfilePayload = {
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly dateOfBirth: string | null;
  readonly email: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
};

function blankToNull(value: string): string | null {
  return value.length > 0 ? value : null;
}

/**
 * The whole profile as the API reads it.
 *
 * Not a diff: the request body is the record, so a box the student cleared arrives as `null` and the
 * column goes back to the NULL every reader already shows as "not on file". The three required boxes
 * cannot be blank here because `validateProfile` refused that before this ran.
 */
export function buildProfilePayload(values: ProfileValues): ProfilePayload {
  const trimmed = normalizeProfile(values);

  return {
    firstName: trimmed.firstName,
    middleName: blankToNull(trimmed.middleName),
    lastName: trimmed.lastName,
    dateOfBirth: blankToNull(trimmed.dateOfBirth),
    email: trimmed.email,
    course: blankToNull(trimmed.course),
    yearLevel: blankToNull(trimmed.yearLevel),
    address: blankToNull(trimmed.address),
    contactNumber: blankToNull(trimmed.contactNumber),
  };
}

/** Compared normalised, so a trailing space or a retyped case is not offered as a change to save. */
export function profileIsDirty(values: ProfileValues, baseline: ProfileValues): boolean {
  const current = normalizeProfile(values);
  const saved = normalizeProfile(baseline);
  return PROFILE_FIELDS.some((spec) => current[spec.field] !== saved[spec.field]);
}

/**
 * Whether the Save control may act, and what to say when it may not.
 *
 * A form that has not changed is refused quietly - the button reads "Saved" - while a form with a
 * problem in it says so, because the second one needs the student to do something and the first does
 * not need a request at all.
 */
export function profileSaveGate(input: {
  readonly values: ProfileValues;
  readonly baseline: ProfileValues;
  readonly pending: boolean;
}): { readonly allowed: boolean; readonly reason: string | null } {
  if (input.pending) return { allowed: false, reason: 'Your changes are on their way.' };

  const errors = validateProfile(input.values);
  if (Object.keys(errors).length > 0) {
    return { allowed: false, reason: 'Correct the fields marked above.' };
  }
  if (!profileIsDirty(input.values, input.baseline)) return { allowed: false, reason: null };

  return { allowed: true, reason: null };
}
