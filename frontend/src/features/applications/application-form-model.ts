import {
  APPLICATION_INFORMATION_FIELDS,
  APPLICATION_TEXT_LIMITS,
  CONTACT_NUMBER_MESSAGE,
  SCHOOL_EMAIL_MESSAGE,
  computeApplicationReadiness,
  isApplicationTextField,
  isContactNumberFormat,
  isSchoolEmailShape,
  textLimitMessage,
  type ApplicationInformationField,
  type ApplicationReadiness,
  type MissingItemCode,
} from '@rh-sti/shared';

import type { FieldIssue } from '../../lib/api';
import type { WireApplicationInformation } from './types';

/**
 * The student's application form, as data rather than as screens.
 *
 * Everything here is a pure function, for one reason that matters more than tidiness: the
 * rules below decide when a student is allowed to press Submit, and a rule that only exists
 * inside a component can only be checked by clicking. The API remains the authority - a
 * browser is trivially not honest about its own inputs - but a form that lets someone submit
 * something the server will refuse has simply moved the failure somewhere worse.
 *
 * Two rules are deliberately not here. `full_name` and `student_number` are not fields: they
 * are copied from the verified student row when the draft is created, and no request this
 * page sends can change them. The completeness question - what is still outstanding - is
 * answered by the shared `computeApplicationReadiness`, which the review queue reads too, so
 * the form and the administrator cannot disagree about what is missing.
 */

export type ApplicationInformationFieldKey = ApplicationInformationField;

export const INFORMATION_FIELDS = APPLICATION_INFORMATION_FIELDS;

export const FIELD_LABELS: Record<ApplicationInformationField, string> = {
  course: 'Course',
  yearLevel: 'Year level',
  address: 'Address',
  contactNumber: 'Contact number',
  schoolEmail: 'School email',
};

/**
 * What each box wants. Year level stays free text because the roster keeps it that way
 * (`year_level` is a string, and the institutions that write "4th Year" and the ones that
 * write "4" both exist), so the form helps rather than constrains.
 */
export const FIELD_HINTS: Record<ApplicationInformationField, string> = {
  course: 'For example BS Computer Engineering.',
  yearLevel: 'For example 3 or 3rd Year.',
  address: 'Where a letter reaches you.',
  contactNumber: 'Include the country or area code, for example +63 917 555 0123.',
  schoolEmail: 'Your school address, not a personal one.',
};

/** Strings, not `string | null`: an empty input is an empty string, and that is what `value` holds. */
export type InformationValues = Record<ApplicationInformationField, string>;

export type FieldErrors = Partial<Record<ApplicationInformationField, string>>;

export function emptyInformation(): InformationValues {
  return { course: '', yearLevel: '', address: '', contactNumber: '', schoolEmail: '' };
}

/**
 * The saved application, as form values.
 *
 * Only the five editable fields cross into the form. The snapshot name and student number are
 * read from the same response but rendered as text, never as inputs, so a student cannot
 * "correct" the identity the roster verified.
 */
export function informationFromApplication(
  information: WireApplicationInformation,
): InformationValues {
  return {
    course: information.course ?? '',
    yearLevel: information.yearLevel ?? '',
    address: information.address ?? '',
    contactNumber: information.contactNumber ?? '',
    schoolEmail: information.schoolEmail ?? '',
  };
}

/** Trimmed, in place-safe form: the API trims too, so the counter and the request agree. */
export function normalizeInformation(values: InformationValues): InformationValues {
  return {
    course: values.course.trim(),
    yearLevel: values.yearLevel.trim(),
    address: values.address.trim(),
    contactNumber: values.contactNumber.trim(),
    schoolEmail: values.schoolEmail.trim(),
  };
}

/**
 * The problem with one value that is not about it being missing, or `null` when the value is
 * one the API would take.
 */
function formatProblem(field: ApplicationInformationField, value: string): string | null {
  if (isApplicationTextField(field) && value.length > APPLICATION_TEXT_LIMITS[field]) {
    return textLimitMessage(field);
  }
  if (field === 'contactNumber' && !isContactNumberFormat(value)) {
    return CONTACT_NUMBER_MESSAGE;
  }
  if (field === 'schoolEmail' && !isSchoolEmailShape(value)) {
    return SCHOOL_EMAIL_MESSAGE;
  }
  return null;
}

/**
 * Every problem with the typed information, per field.
 *
 * A field that is empty gets the "required" sentence and nothing else, because "Enter a valid
 * contact number." under a blank box is noise. Input is never modified on the way through, so
 * what a student typed survives a failed validation exactly as they typed it.
 */
export function validateInformation(values: InformationValues): FieldErrors {
  const trimmed = normalizeInformation(values);
  const errors: FieldErrors = {};

  for (const field of INFORMATION_FIELDS) {
    const value = trimmed[field];
    if (value.length === 0) {
      errors[field] = `${FIELD_LABELS[field]} is required.`;
      continue;
    }

    const problem = formatProblem(field, value);
    if (problem) errors[field] = problem;
  }

  return errors;
}

/**
 * What has to be put right before a draft is saved.
 *
 * A draft is allowed to be unfinished - that is the whole idea of one - so a blank box is not
 * a reason to refuse the save. A box with something invalid in it is, because the API would
 * reject the request for a reason the student could have been told without sending anything.
 */
export function validateDraft(values: InformationValues): FieldErrors {
  const trimmed = normalizeInformation(values);
  const errors: FieldErrors = {};

  for (const field of INFORMATION_FIELDS) {
    const value = trimmed[field];
    if (value.length === 0) continue;

    const problem = formatProblem(field, value);
    if (problem) errors[field] = problem;
  }

  return errors;
}

/** The keys the PATCH body carries, or `null` when nothing was edited - an empty patch is a bug. */
export function buildInformationPatch(
  values: InformationValues,
  baseline: InformationValues,
): Partial<InformationValues> | null {
  const current = normalizeInformation(values);
  const saved = normalizeInformation(baseline);
  const patch: Partial<InformationValues> = {};

  for (const field of INFORMATION_FIELDS) {
    if (current[field] !== saved[field]) patch[field] = current[field];
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

export type DocumentPresence = {
  readonly hasPhotograph: boolean;
  readonly hasSignature: boolean;
};

export type IdentityPresence = {
  readonly fullName: string;
  readonly studentNumber: string;
};

/** The same completeness answer the API gives when the submit request is checked. */
export function readinessFor(
  values: InformationValues,
  documents: DocumentPresence,
  identity: IdentityPresence,
): ApplicationReadiness {
  const trimmed = normalizeInformation(values);

  return computeApplicationReadiness({
    hasStudentNumber: identity.studentNumber.length > 0,
    hasFullName: identity.fullName.length > 0,
    hasCourseAndYear: Boolean(trimmed.course && trimmed.yearLevel),
    hasAddress: Boolean(trimmed.address),
    hasContactNumber: Boolean(trimmed.contactNumber),
    hasSchoolEmail: Boolean(trimmed.schoolEmail),
    hasPhotograph: documents.hasPhotograph,
    hasSignature: documents.hasSignature,
  });
}

/** Where the page has to take the student when a required part is still missing. */
export const MISSING_ITEM_SECTION: Record<MissingItemCode, 'information' | 'photo' | 'signature'> =
  {
    student_information: 'information',
    photograph: 'photo',
    signature: 'signature',
  };

/**
 * Field problems the server reported, keyed to the form.
 *
 * Two shapes arrive here: a validation failure names the field (`course`, `schoolEmail`) and
 * an incomplete submission names the section (`information`, `photo`, `signature`). The second
 * is not a mistake in the input, so it must not be printed under a box - it decides which part
 * of the page to show instead.
 */
export function issuesFromServer(details: readonly FieldIssue[]): {
  readonly fields: FieldErrors;
  readonly sections: readonly string[];
} {
  const fields: FieldErrors = {};
  const sections: string[] = [];

  for (const issue of details) {
    if (
      isApplicationTextField(issue.path) ||
      issue.path === 'contactNumber' ||
      issue.path === 'schoolEmail'
    ) {
      // The first problem a field reported is the one worth showing; a second is a detail of
      // the same box.
      if (!fields[issue.path]) fields[issue.path] = issue.message;
    } else {
      sections.push(issue.path);
    }
  }

  return { fields, sections };
}

/**
 * Whether the Submit control may act, and what to say when it may not.
 *
 * Three separate things stop a submission and each needs its own sentence on screen: the form
 * is not complete, the student has not confirmed, or a submission is already on its way. The
 * last one is the accidental double-click, and the button is only half the answer - the API
 * guards the same transition, so a second request that gets through is refused with a 409
 * rather than producing a second submission timestamp.
 */
export type SubmitGate = { readonly allowed: boolean; readonly blocked: string | null };

export function submitGate(input: {
  readonly hasFieldErrors: boolean;
  readonly readiness: ApplicationReadiness;
  readonly confirmed: boolean;
  readonly pending: boolean;
  readonly submitted: boolean;
}): SubmitGate {
  if (input.submitted) return { allowed: false, blocked: 'This application is already submitted.' };
  if (input.pending) return { allowed: false, blocked: 'Your submission is on its way.' };
  if (input.hasFieldErrors) return { allowed: false, blocked: 'Correct the fields marked above.' };
  if (!input.readiness.canSubmit) return { allowed: false, blocked: null };
  if (!input.confirmed) return { allowed: false, blocked: 'Tick the confirmation to submit.' };

  return { allowed: true, blocked: null };
}
