import {
  STUDENT_NUMBER_MESSAGE,
  STUDENT_NUMBER_PATTERN,
  PROFILE_NAME_LIMITS,
  profileLimitMessage,
  type ApplicationReadiness,
  type ProfileNameField,
} from '@rh-sti/shared';

import type { SubmitGate } from './application-form-model';

/**
 * The counter's own filing: the four boxes that open a manual application, and the gate that sends it.
 *
 * A walk-in has no login, so nobody signs in to type this form and nothing about it can be inferred
 * from a session. The office names the student instead - the number the registrar issued and the three
 * parts of the name - and `POST /applications/office` either claims that roster row or creates it. This
 * module is the browser's half of that conversation: what has to be true before the request is worth
 * making, and what has to be true before the finished draft is worth submitting.
 *
 * The rule this file exists to state is the one the school ruled on 2026-11-23: a manual application
 * needs no verified student account, because there is no account for a verdict to sit on. That
 * exemption is the server's to grant - `filedAtCounter` in the applications service, and the locked gate
 * behind `POST /id-records` - and the two gates here only refuse to *ask* the question the server will
 * not ask. Where they could ever disagree, the refusal from the API is the answer and this is a preview
 * of it. Everything the exemption does not cover is enforced exactly as it is on the student's own form:
 * the same field validation, the same completeness list, the same requirement that what is sent was
 * saved first.
 *
 * The advisor's ruling of 2026-11-26 is the second half of the same thought, and it replaced part of
 * the 2026-11-23 journey: the submit a desk makes is also that desk's approval, so the request goes to
 * Print ID instead of into the review queue. Nothing in this file has to enforce that - it is a write
 * the transaction makes - but the copy here no longer speaks of a reviewer waiting behind the button.
 */

export type OfficeIdentity = {
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string;
  readonly lastName: string;
};

export const EMPTY_OFFICE_IDENTITY: OfficeIdentity = {
  studentNumber: '',
  firstName: '',
  middleName: '',
  lastName: '',
};

export type OfficeIdentityErrors = Partial<Record<keyof OfficeIdentity, string>>;

/** The body `POST /applications/office` accepts: the four boxes, trimmed, and no empty middle name. */
export type OfficeIdentityBody = {
  readonly studentNumber: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly middleName?: string;
};

/** The three name boxes, in the order they are asked for. */
const NAME_FIELDS: readonly {
  readonly field: 'firstName' | 'middleName' | 'lastName';
  readonly label: string;
}[] = [
  { field: 'firstName', label: 'First name' },
  { field: 'middleName', label: 'Middle name' },
  { field: 'lastName', label: 'Last name' },
];

/**
 * What the counter has to get right before a roster row can be claimed.
 *
 * The number is checked against the shape the database enforces (`students_number_format`) rather than
 * searched for: "that is not a Student Number" and "nobody holds that number" are different problems,
 * and only the second one is answered by asking the server.
 *
 * The middle name is the one box a walk-in may be missing, and the roster column is nullable, so an
 * empty middle name is not an error. Every other box is required with the school's own sentence,
 * because a draft with no name on it is a request nobody can review.
 */
export function validateOfficeIdentity(values: OfficeIdentity): OfficeIdentityErrors {
  const errors: OfficeIdentityErrors = {};
  const studentNumber = values.studentNumber.trim();

  if (studentNumber.length === 0) {
    errors.studentNumber = 'Type the student number the registrar issued.';
  } else if (!STUDENT_NUMBER_PATTERN.test(studentNumber)) {
    errors.studentNumber = STUDENT_NUMBER_MESSAGE;
  }

  for (const { field, label } of NAME_FIELDS) {
    const name = values[field].trim();

    if (name.length === 0) {
      if (field !== 'middleName') errors[field] = `${label} is required.`;
      continue;
    }
    if (name.length > PROFILE_NAME_LIMITS[field as ProfileNameField]) {
      errors[field] = profileLimitMessage(field as ProfileNameField);
    }
  }

  return errors;
}

export function officeIdentityLooksValid(values: OfficeIdentity): boolean {
  return Object.keys(validateOfficeIdentity(values)).length === 0;
}

/** The body of `POST /applications/office`: trimmed, and silent about a middle name nobody has. */
export function officeIdentityRequest(values: OfficeIdentity): OfficeIdentityBody {
  const middleName = values.middleName.trim();

  return {
    studentNumber: values.studentNumber.trim(),
    firstName: values.firstName.trim(),
    lastName: values.lastName.trim(),
    ...(middleName.length > 0 ? { middleName } : {}),
  };
}

/**
 * Whether the Submit control may act, and what to say when it may not.
 *
 * Compare `submitGate`, the student's version: the account question is gone, and two refusals take its
 * place that a student never sees because their form has no review step - unsaved information and an
 * unsaved contact. Both are the same trap the student page closes by making review a separate press:
 * what the school reads back is the stored row, so a box that was typed and never saved is not an
 * answer, and the office is better told that here than handed the API's "information is missing".
 */
export function officeSubmitGate(input: {
  readonly pending: boolean;
  readonly submitted: boolean;
  readonly hasFieldErrors: boolean;
  readonly unsavedInformation: boolean;
  readonly unsavedContact: boolean;
  readonly readiness: ApplicationReadiness;
}): SubmitGate {
  if (input.submitted) return { allowed: false, blocked: 'This application is already submitted.' };
  if (input.pending) return { allowed: false, blocked: 'The submission is on its way.' };
  if (input.hasFieldErrors) return { allowed: false, blocked: 'Correct the fields marked above.' };
  if (input.unsavedInformation) {
    return {
      allowed: false,
      blocked:
        'Save the information first. What is sent is what is stored, not what is on the screen.',
    };
  }
  if (input.unsavedContact) {
    return {
      allowed: false,
      blocked:
        'Save the emergency contact, or empty all three boxes. The record is what gets filed, not ' +
        'the screen.',
    };
  }
  if (!input.readiness.canSubmit) return { allowed: false, blocked: null };

  return { allowed: true, blocked: null };
}
