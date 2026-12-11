import {
  APPLICATION_INFORMATION_FIELDS,
  APPLICATION_TEXT_LIMITS,
  CLUSTER_MESSAGE,
  CONTACT_NUMBER_MESSAGE,
  GRADES,
  GRADE_MESSAGE,
  TRACKS,
  TRACK_MESSAGE,
  clustersForTrack,
  computeApplicationReadiness,
  isApplicationInformationField,
  isApplicationTextField,
  isContactNumberFormat,
  textLimitMessage,
  type ApplicationInformationField,
  type ApplicationReadiness,
  type MissingItemCode,
  type StudentAccountStatus,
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
  grade: 'Grade',
  section: 'Section',
  track: 'Tracks',
  cluster: 'Cluster',
  address: 'Address',
  contactNumber: 'Contact number',
};

/**
 * What each box wants.
 *
 * Grade, tracks and cluster are chosen rather than typed, so their hint says what the choice is
 * instead of what to type - and the cluster's hint says why the box is empty before a track is picked.
 * The section is typed, because the school names its sections class by class, so its hint is the
 * example the box has nothing else to show.
 */
export const FIELD_HINTS: Record<ApplicationInformationField, string> = {
  grade: 'Which year of senior high you are in.',
  section: "Your class within the grade, as your adviser writes it, for example 'Sto. Domingo'.",
  track: 'The track your strand sits under.',
  cluster: 'Chosen from the clusters your track offers.',
  address: 'Where a letter reaches you.',
  contactNumber: 'Include the country or area code, for example +63 917 555 0123.',
};

/** The three boxes that offer the school's own lists. */
export type ChoiceField = 'grade' | 'track' | 'cluster';

const CHOICE_MESSAGES: Record<ChoiceField, string> = {
  grade: GRADE_MESSAGE,
  track: TRACK_MESSAGE,
  cluster: CLUSTER_MESSAGE,
};

export function isChoiceField(field: ApplicationInformationField): field is ChoiceField {
  return field === 'grade' || field === 'track' || field === 'cluster';
}

/**
 * The answers one box offers, or `null` when the student types their own.
 *
 * The cluster box is the only one whose list belongs to another box: a cluster is a division of a
 * track, so until a track is chosen there is nothing honest to offer. Returning the empty list rather
 * than every cluster is the difference between a student being told to pick a track first and being
 * allowed to file `Maritime` against `Academic Track`.
 */
export function optionsFor(
  field: ApplicationInformationField,
  values: InformationValues,
): readonly string[] | null {
  if (field === 'grade') return GRADES;
  if (field === 'track') return TRACKS;
  if (field === 'cluster') return clustersForTrack(values.track);
  return null;
}

/** Strings, not `string | null`: an empty input is an empty string, and that is what `value` holds. */
export type InformationValues = Record<ApplicationInformationField, string>;

export type FieldErrors = Partial<Record<ApplicationInformationField, string>>;

export function emptyInformation(): InformationValues {
  return {
    grade: '',
    section: '',
    track: '',
    cluster: '',
    address: '',
    contactNumber: '',
  };
}

/**
 * The saved application, as form values.
 *
 * Only the editable fields cross into the form. The snapshot name and student number are
 * read from the same response but rendered as text, never as inputs, so a student cannot
 * "correct" the identity the roster verified.
 */
export function informationFromApplication(
  information: WireApplicationInformation,
): InformationValues {
  return {
    grade: information.grade ?? '',
    section: information.section ?? '',
    track: information.track ?? '',
    cluster: information.cluster ?? '',
    address: information.address ?? '',
    contactNumber: information.contactNumber ?? '',
  };
}

/** Trimmed, in place-safe form: the API trims too, so the counter and the request agree. */
export function normalizeInformation(values: InformationValues): InformationValues {
  return {
    grade: values.grade.trim(),
    section: values.section.trim(),
    track: values.track.trim(),
    cluster: values.cluster.trim(),
    address: values.address.trim(),
    contactNumber: values.contactNumber.trim(),
  };
}

/**
 * The problem with one value that is not about it being missing, or `null` when the value is
 * one the API would take.
 */
function formatProblem(
  field: ApplicationInformationField,
  value: string,
  values: InformationValues,
): string | null {
  const options = optionsFor(field, values);
  if (options) {
    return options.includes(value) ? null : CHOICE_MESSAGES[field as ChoiceField];
  }
  if (isApplicationTextField(field) && value.length > APPLICATION_TEXT_LIMITS[field]) {
    return textLimitMessage(field);
  }
  if (field === 'contactNumber' && !isContactNumberFormat(value)) {
    return CONTACT_NUMBER_MESSAGE;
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

    const problem = formatProblem(field, value, trimmed);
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

    const problem = formatProblem(field, value, trimmed);
    if (problem) errors[field] = problem;
  }

  return errors;
}

/**
 * What the answers become when one box changes.
 *
 * A cluster is a division of a track, so the one chosen under the previous track no longer describes
 * the student. Clearing it here - rather than leaving it to fail validation - is what makes the
 * cluster box empty the moment a student switches tracks, which is the question they would otherwise
 * have to remember to answer again.
 */
export function withChoice(
  values: InformationValues,
  field: ApplicationInformationField,
  value: string,
): InformationValues {
  const next: InformationValues = { ...values };
  next[field] = value;
  if (field === 'track') next.cluster = '';
  return next;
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
    hasProgramme: Boolean(trimmed.grade && trimmed.section && trimmed.track && trimmed.cluster),
    hasAddress: Boolean(trimmed.address),
    hasContactNumber: Boolean(trimmed.contactNumber),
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
 * Two shapes arrive here: a validation failure names the field (`grade`, `contactNumber`) and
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
    if (isApplicationInformationField(issue.path)) {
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
 * Four separate things stop a submission and each needs its own sentence on screen: the account
 * has not been accepted, the form is not complete, the student has not confirmed, or a submission
 * is already on its way. The last one is the accidental double-click, and the button is only half
 * the answer - the API guards the same transition, so a second request that gets through is refused
 * with a 409 rather than producing a second submission timestamp.
 */
export type SubmitGate = { readonly allowed: boolean; readonly blocked: string | null };

/**
 * What an unverified account is told, or null when there is nothing to tell.
 *
 * The rule is the school's: only a student an administrator has accepted can send an application.
 * The draft stays open to everyone - filling it in is not a request, and a student who has to wait
 * for a verdict should not be made to retype a form afterwards - so this names the one thing that
 * is withheld, and names it differently for the two verdicts because what the student does next
 * differs: one waits, the other has been refused.
 *
 * `null` is the session having no account row to speak of, which is not a state a signed-in student
 * reaches; it is treated as not verified, exactly as the API treats it.
 */
export function accountSubmitNotice(accountStatus: StudentAccountStatus | null): string | null {
  if (accountStatus === 'verified') return null;
  if (accountStatus === 'rejected') {
    return 'Your account was not accepted, so you cannot submit an application.';
  }
  return 'An administrator still needs to verify your account before you can submit.';
}

/**
 * What an unverified account is told when there is no draft yet, or null when the door is open.
 *
 * `accountSubmitNotice` holds the Submit step and lets a pending student fill a draft in, because
 * typing is not a request. This is the other end: the button that brings the record into existence
 * is the one the school wants held back until an administrator has accepted the account, so it is
 * refused with the same two verdict-specific sentences and the same fail-closed reading of `null`.
 */
export function accountStartNotice(accountStatus: StudentAccountStatus | null): string | null {
  if (accountStatus === 'verified') return null;
  if (accountStatus === 'rejected') {
    return 'Your account was not accepted, so you cannot start an application.';
  }
  return 'An administrator still needs to verify your account before you can start an application.';
}

export function submitGate(input: {
  readonly accountStatus: StudentAccountStatus | null;
  readonly hasFieldErrors: boolean;
  readonly readiness: ApplicationReadiness;
  readonly confirmed: boolean;
  readonly pending: boolean;
  readonly submitted: boolean;
}): SubmitGate {
  if (input.submitted) return { allowed: false, blocked: 'This application is already submitted.' };
  if (input.pending) return { allowed: false, blocked: 'Your submission is on its way.' };

  // Asked before anything about the fields, because it is the one refusal editing cannot fix. A
  // student who is both unverified and incomplete is sent to the desk that can actually help them,
  // which is the same order the API refuses in.
  const accountNotice = accountSubmitNotice(input.accountStatus);
  if (accountNotice !== null) return { allowed: false, blocked: accountNotice };

  if (input.hasFieldErrors) return { allowed: false, blocked: 'Correct the fields marked above.' };
  if (!input.readiness.canSubmit) return { allowed: false, blocked: null };
  if (!input.confirmed) return { allowed: false, blocked: 'Tick the confirmation to submit.' };

  return { allowed: true, blocked: null };
}
