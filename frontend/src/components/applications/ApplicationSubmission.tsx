import { useState } from 'react';
import type { ReactNode } from 'react';

import {
  APPLICATION_TEXT_LIMITS,
  MAX_DOCUMENT_BYTES_DESCRIPTION,
  isApplicationTextField,
  type ApplicationTextField,
  type MissingItemCode,
  type StudentAccountStatus,
} from '@rh-sti/shared';

import { ApiRequestError } from '../../lib/api';
import {
  FIELD_HINTS,
  FIELD_LABELS,
  INFORMATION_FIELDS,
  MISSING_ITEM_SECTION,
  accountSubmitNotice,
  buildInformationPatch,
  informationFromApplication,
  issuesFromServer,
  normalizeInformation,
  optionsFor,
  readinessFor,
  submitGate,
  validateDraft,
  validateInformation,
  withChoice,
  type FieldErrors,
  type InformationValues,
} from '../../features/applications/application-form-model';
import { DOCUMENT_KIND_LABELS } from '../../features/applications/document-selection';
import {
  buildEmergencyContactPatch,
  emergencyContactFromAccount,
  EMERGENCY_CONTACT_FIELDS,
  formatEmergencyContact,
  validateEmergencyContact,
  type EmergencyContactValues,
} from '../../features/applications/emergency-contact-form';
import { SQUARE_CROP_ASPECT } from '../../features/applications/photo-crop';
import {
  useSaveEmergencyContact,
  useSaveInformation,
  useSubmitApplication,
} from '../../features/applications/use-application-form';
import type { WireApplication } from '../../features/applications/types';
import { PhotoCropper } from './PhotoCropper';
import { SignaturePad } from './SignaturePad';
import { ErrorPanel } from '../ui/feedback';

/**
 * The part of a student's application they can still change: the six information fields, the
 * photograph and the signature, and the step that hands the whole thing to an administrator.
 *
 * Five rules shape it, and each one exists because the alternative is worse:
 *
 * - A draft saves what is merely unfinished, but never what is invalid. A blank address is a
 *   student who has not got to it yet; an address of three hundred and one characters is a
 *   request the API will refuse, and refusing to store it costs nothing.
 * - Nothing a student typed is ever lost. Values live in this component's state and errors are
 *   computed alongside them, so a failed save or a refused submission leaves every box exactly
 *   as it was - which is the only reason a correction round does not mean retyping a form.
 * - Submission is a step, not a click. "Review" moves to a summary of what is on file, and the
 *   summary needs an explicit tick before the button will act. After that the control is held
 *   shut while the request is in flight and for good once it has succeeded; the API guards the
 *   same transition, so even a request that arrives twice cannot be stamped twice. "On file" is
 *   the rule that makes the review step refuse: a box that has not been saved is not on file, and
 *   the school's own completeness check reads the stored columns, so an unsaved draft would look
 *   finished here and arrive as missing information.
 * - An account an administrator has not verified cannot submit at all, and says so before it
 *   complains about a missing photograph. The rest of the form stays open: waiting for a verdict
 *   is not a reason to be unable to prepare.
 * - The emergency contact sits on this page but is not part of this form. It belongs to the
 *   account, so it has its own Save, its own note, and its own rule about what has to be true
 *   before the review step opens: the three boxes must say what the school already holds. A
 *   contact still being typed is neither saved nor lost, and a review screen that showed a number
 *   nobody had sent would be showing an answer the office cannot see on their own screen.
 *
 * The parent owns what happens when the application stops being editable - this component is
 * mounted only while it is, and unmounted when the status moves.
 */

type Stage = 'edit' | 'review';

const MISSING_ITEM_COPY: Record<MissingItemCode, string> = {
  student_information: 'Grade, section, tracks, cluster, address and contact number.',
  photograph: 'An ID photograph.',
  signature: 'A signature drawn on the pad.',
};

/**
 * Where on this page each outstanding part is fixed.
 *
 * The API's refusal of an incomplete submission names the part, not a field, and the comment in
 * the backend asks the form to "jump to the missing tab". An anchor is the honest version of
 * that on a single scrolling page: one place for the five fields, one for both uploads.
 */
const SECTION_ANCHORS: Record<'information' | 'photo' | 'signature', string> = {
  information: '#information-form',
  photo: '#uploads-heading',
  signature: '#uploads-heading',
};

/**
 * What the school asks for, stated before the student takes the picture rather than after the office
 * rejects it.
 *
 * Every line is the office's own wording, kept as the notice the counter hands out. The format line is
 * the one the code can actually honour: `PhotoCropper` re-encodes whatever is chosen as a JPEG, so the
 * page is not asking for a format it would refuse.
 */
const UPLOAD_GUIDELINES: readonly { label: string; detail: string }[] = [
  { label: 'Attire:', detail: 'School uniform, if none, white T-shirt.' },
  {
    label: 'Grooming:',
    detail:
      'Neat hair away from the face (eyes, eyebrows, and ears clearly visible). No caps, hats, sunglasses, or heavy accessories.',
  },
  {
    label: 'Pose & Background:',
    detail:
      'Straight-on, head-and-shoulders shot with a neutral expression or light closed-mouth smile against a plain white background.',
  },
  { label: 'File format:', detail: 'JPEG' },
  { label: 'Signature:', detail: 'Write your standard, official and proper signature.' },
];

export function ApplicationSubmission({
  application,
  studentId,
  accountStatus,
  onSubmitted,
}: {
  application: WireApplication;
  studentId: string | null;
  accountStatus: StudentAccountStatus | null;
  onSubmitted: () => void;
}): ReactNode {
  const save = useSaveInformation(application.id);
  const saveContact = useSaveEmergencyContact(studentId ?? undefined, application.id);
  const submit = useSubmitApplication(application.id);

  // Seeded once, from the saved application: a refetch must not overwrite a half-typed box.
  const [baseline, setBaseline] = useState<InformationValues>(() =>
    informationFromApplication(application.information),
  );
  const [values, setValues] = useState<InformationValues>(baseline);
  const [contactBaseline, setContactBaseline] = useState<EmergencyContactValues>(() =>
    emergencyContactFromAccount(application.emergencyContact),
  );
  const [contactValues, setContactValues] = useState<EmergencyContactValues>(contactBaseline);
  const [stage, setStage] = useState<Stage>('edit');
  const [confirmed, setConfirmed] = useState(false);
  const [sent, setSent] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [contactNote, setContactNote] = useState<string | null>(null);
  const [contactTouched, setContactTouched] = useState(false);
  const [touched, setTouched] = useState<Partial<Record<keyof InformationValues, boolean>>>({});

  const submitErrors = validateInformation(values);
  const draftErrors = validateDraft(values);
  const patch = buildInformationPatch(values, baseline);
  const hasChanges = patch !== null;

  const contactErrors = validateEmergencyContact(contactValues);
  const contactPatch = buildEmergencyContactPatch(contactValues, contactBaseline);

  const documents = {
    hasPhotograph: application.documents.photo !== null,
    hasSignature: application.documents.signature !== null,
  };
  const readiness = readinessFor(values, documents, {
    fullName: application.information.fullName,
    studentNumber: application.information.studentNumber,
  });

  // A refusal from the API is merged into what the form already found: the server is the
  // authority, so where the two disagree the server's sentence is the one that appears.
  const errors: FieldErrors = { ...submitErrors };
  const namedByServer = new Set<keyof InformationValues>();
  for (const failure of [save.error, submit.error]) {
    if (failure instanceof ApiRequestError) {
      const fields = issuesFromServer(failure.details).fields;
      Object.assign(errors, fields);
      for (const field of Object.keys(fields) as (keyof InformationValues)[]) {
        namedByServer.add(field);
      }
    }
  }

  /**
   * Which of those problems this page marks up.
   *
   * A draft a student has not reached yet is full of empty fields, and an empty field is not a
   * mistake - it is the state of not having got there. So a box is only flagged once it has been
   * typed in, once Review has been attempted, or once the API has named that field; the gate and
   * the readiness list still see every problem, so nothing can be submitted on the strength of a
   * hidden error.
   */
  const visibleErrors: FieldErrors = {};
  for (const field of Object.keys(errors) as (keyof InformationValues)[]) {
    if (touched[field] || namedByServer.has(field)) visibleErrors[field] = errors[field];
  }

  /**
   * What the school holds right now, as one line.
   *
   * Read from the application response rather than from the boxes, because the boxes may say
   * something that has not been sent, and this is the string that answers "who does the school
   * have for me". Empty means nothing is recorded, which is a fact worth showing instead of a dash.
   */
  const savedContactText = formatEmergencyContact(application.emergencyContact);
  // One flag for three boxes, because they are one answer: the moment any of them has content the
  // other two are being asked for, so a name typed into the first box makes an empty second box a
  // mistake rather than a place nobody has reached yet - and an untouched contact stays quiet.
  const visibleContactErrors = contactTouched ? contactErrors : {};

  const gate = submitGate({
    accountStatus,
    hasFieldErrors: Object.keys(errors).length > 0,
    readiness,
    confirmed,
    pending: submit.isPending,
    submitted: sent,
  });

  // Null once an administrator has accepted the account, which is what makes the same sentence the
  // banner's and the button's without the two of them being able to drift apart.
  const accountNotice = accountSubmitNotice(accountStatus);
  const accountHeading =
    accountStatus === 'rejected' ? 'Account not accepted' : 'Waiting for verification';

  function edit(field: keyof InformationValues, value: string): void {
    setValues((current) => withChoice(current, field, value));
    setTouched((current) => ({ ...current, [field]: true }));
    setNote(null);
  }

  function editContact(field: keyof EmergencyContactValues, value: string): void {
    setContactValues((current) => ({ ...current, [field]: value }));
    setContactTouched(true);
    setContactNote(null);
  }

  /**
   * Write the contact to the account.
   *
   * Separate from `saveDraft` because it is a separate thing: the answer goes to the student's
   * record, the application is not touched, and the two can disagree about what has changed. The
   * server's reply is the new record, so the baseline moves to what it says and the Save control
   * shuts itself - which is also what tells the student the number is no longer merely typed.
   */
  function saveContactDetails(): void {
    if (!contactPatch || saveContact.isPending || studentId === null) return;

    saveContact.mutate(contactPatch, {
      onSuccess: (record) => {
        setContactBaseline(emergencyContactFromAccount(record.emergencyContact));
        setContactNote(
          'Saved to your student record. This is the contact the school holds for you.',
        );
      },
    });
  }

  function saveDraft(): void {
    if (!patch || save.isPending) return;

    save.mutate(patch, {
      onSuccess: (saved) => {
        setBaseline(informationFromApplication(saved.information));
        setNote('Saved. Nothing has been sent to the school yet.');
      },
    });
  }

  function toReview(): void {
    // Asking to review is the point at which an empty field becomes an answer the student has
    // chosen, so every problem the summary step would have refused is marked up here.
    if (Object.keys(submitErrors).length > 0) {
      const everyField: Partial<Record<keyof InformationValues, boolean>> = {};
      for (const field of INFORMATION_FIELDS) everyField[field] = true;
      setTouched(everyField);
      setNote('Every field has to be filled in before you can review the application.');
      return;
    }
    // The same rule as the contact below it, and the reason this page once refused a student who
    // had filled in every box: the completeness check the school runs reads the columns it holds,
    // while the boxes hold whatever was typed last. An unsaved draft looks finished here and is
    // empty information there, so the fix has to be asked for before the review rather than
    // reported as a mistake after a submit the student cannot understand.
    if (patch !== null) {
      setNote(
        'Save your answers with "Save for later" before you review. What gets sent is what is stored, not what is still on the screen.',
      );
      return;
    }
    // The contact gets its own refusal, in its own words, because it is the one thing on this page
    // the review step cannot show honestly from the boxes: what the school will see is the value on
    // the account, and a number that is still being typed is not on any account yet. It comes
    // before the uploads because that is the order the sections are in on the page.
    if (contactPatch !== null) {
      setContactTouched(true);
      setNote(
        Object.keys(contactErrors).length > 0
          ? 'Finish the emergency contact - all three boxes - and save it before you review.'
          : 'Save the emergency contact before you review. The review shows what the school holds, not what is still on the screen.',
      );
      return;
    }
    if (!readiness.canSubmit) {
      setNote('The photograph and the signature are both needed before you can review.');
      return;
    }
    setNote(null);
    setStage('review');
  }

  function send(): void {
    if (!gate.allowed) return;

    submit.mutate(undefined, {
      onSuccess: () => {
        setConfirmed(false);
        setSent(true);
        setStage('edit');
        onSubmitted();
      },
    });
  }

  if (stage === 'review') {
    return (
      <section
        aria-labelledby="review-before-submit"
        className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
      >
        <div>
          <h2 id="review-before-submit" className="text-base font-semibold text-ink">
            Check it over, then submit
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            This is what the school will see. Once it is submitted you can still change it only if
            an administrator sends it back.
          </p>
        </div>

        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
          <ReviewField label="Full name" value={application.information.fullName} />
          <ReviewField label="Student number" value={application.information.studentNumber} />
          {Object.entries(FIELD_LABELS).map(([field, label]) => (
            <ReviewField
              key={field}
              label={label}
              value={normalizeInformation(values)[field as keyof InformationValues]}
            />
          ))}
          {/* The account's value, not the boxes' - reached only when the two already agree. */}
          <ReviewField
            label="Emergency contact"
            value={savedContactText.length > 0 ? savedContactText : 'Nothing on file'}
          />
        </dl>

        <div className="grid gap-4 sm:grid-cols-2">
          {(['photo', 'signature'] as const).map((kind) => {
            const document = application.documents[kind];
            return (
              <div key={kind} className="flex flex-col gap-1">
                <p className="text-xs text-ink-muted">
                  {DOCUMENT_KIND_LABELS[kind].replace('The ', '')}
                </p>
                {document ? (
                  <p className="text-sm text-ink">
                    On file - version {document.version}, {document.widthPx}&times;
                    {document.heightPx} px
                  </p>
                ) : (
                  <p className="text-sm text-danger">Missing</p>
                )}
              </div>
            );
          })}
        </div>

        {readiness.missing.length > 0 ? (
          <ul className="list-disc space-y-1 pl-5 text-sm text-warning">
            {readiness.missing.map((code) => (
              <li key={code}>{MISSING_ITEM_COPY[code]}</li>
            ))}
          </ul>
        ) : null}

        <label
          htmlFor="submit-confirmation"
          className="flex items-start gap-3 rounded-md border border-hairline bg-surface-muted p-3 text-sm text-ink"
        >
          <input
            id="submit-confirmation"
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            className="mt-0.5 size-4"
          />
          <span>
            I confirm the information above is correct and that both images are mine. Submitting
            sends this application to an administrator for review.
          </span>
        </label>

        {submit.error ? <ErrorPanel error={submit.error} context="your submission" /> : null}

        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            id="submit-application"
            onClick={send}
            disabled={!gate.allowed}
            className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submit.isPending ? 'Submitting...' : 'Submit application'}
          </button>
          <button
            type="button"
            onClick={() => setStage('edit')}
            className="rounded-md border border-hairline bg-surface px-4 py-2.5 text-sm font-semibold text-ink transition-colors hover:bg-surface-muted"
          >
            Go back and change something
          </button>
        </div>

        {gate.blocked ? <p className="text-xs text-ink-muted">{gate.blocked}</p> : null}
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {accountNotice !== null ? (
        <section
          aria-labelledby="account-verification-heading"
          className="rounded-lg border border-amber-200 bg-amber-50 p-4"
        >
          <h2 id="account-verification-heading" className="text-sm font-semibold text-warning">
            {accountHeading}
          </h2>
          <p className="mt-1 text-sm text-ink">{accountNotice}</p>
          <p className="mt-1 text-sm text-ink-muted">
            Keep filling this in. Everything you save stays here, and the Submit step opens as soon
            as the decision changes - you will not have to type any of it again.
          </p>
        </section>
      ) : null}

      {!readiness.canSubmit ? (
        <nav
          aria-label="Still outstanding"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3"
        >
          <span className="text-sm font-semibold text-warning">Still outstanding</span>
          {readiness.missing.map((code) => (
            <a
              key={code}
              href={SECTION_ANCHORS[MISSING_ITEM_SECTION[code]]}
              className="rounded-md border border-amber-200 bg-surface px-3 py-1.5 text-xs text-warning transition-colors hover:bg-amber-50"
            >
              {MISSING_ITEM_COPY[code]}
            </a>
          ))}
        </nav>
      ) : null}

      <section
        aria-labelledby="information-form"
        className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
      >
        <div>
          <h2 id="information-form" className="text-base font-semibold text-ink">
            Your information
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            {application.information.fullName} &middot; {application.information.studentNumber} -
            your name and student number come from the school records and cannot be typed here.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          {Object.entries(FIELD_LABELS).map(([key, label]) => {
            const field = key as keyof InformationValues;
            const value = values[field];
            const error = visibleErrors[field];
            const limit = isApplicationTextField(field)
              ? APPLICATION_TEXT_LIMITS[field as ApplicationTextField]
              : undefined;
            const options = optionsFor(field, values);
            // A programme filed before the school's lists existed is still the student's answer, so
            // it stays on the box rather than being quietly replaced by the placeholder. It cannot be
            // chosen again once it has been left: the lists are the only way forward.
            const asFiled =
              options !== null && value.length > 0 && !options.includes(value) ? value : null;
            const boxClass = `rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
              error ? 'border-red-300' : 'border-hairline'
            }`;
            const describedBy = `hint-${field}${error ? ` error-${field}` : ''}`;

            return (
              <div key={field} className="flex flex-col gap-1">
                <label htmlFor={`application-${field}`} className="text-sm font-medium text-ink">
                  {label}
                </label>
                {options ? (
                  <select
                    id={`application-${field}`}
                    name={field}
                    value={value}
                    onChange={(event) => edit(field, event.target.value)}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={describedBy}
                    disabled={options.length === 0}
                    className={boxClass}
                  >
                    <option value="">
                      {field === 'cluster' && values.track.length === 0
                        ? 'Choose the tracks first'
                        : `Choose ${label.toLowerCase()}`}
                    </option>
                    {asFiled ? (
                      <option value={asFiled} disabled>
                        {asFiled} (as filed)
                      </option>
                    ) : null}
                    {options.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={`application-${field}`}
                    name={field}
                    value={value}
                    onChange={(event) => edit(field, event.target.value)}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={describedBy}
                    className={boxClass}
                  />
                )}
                <p id={`hint-${field}`} className="text-xs text-ink-muted">
                  {error ? (
                    <span id={`error-${field}`} role="alert" className="text-danger">
                      {error}
                    </span>
                  ) : (
                    FIELD_HINTS[field]
                  )}
                </p>
                {limit ? (
                  <p
                    className={`text-xs ${value.length > limit ? 'text-danger' : 'text-ink-muted'}`}
                  >
                    {value.length} / {limit}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>

        {save.error ? <ErrorPanel error={save.error} context="your saved answers" /> : null}

        {Object.keys(draftErrors).length > 0 && hasChanges ? (
          <p className="text-xs text-warning">
            Fix the highlighted fields before saving - the school refuses a value that is not one of
            the choices offered, a valid phone number, a valid email or a length it accepts.
          </p>
        ) : null}
      </section>

      <section
        aria-labelledby="emergency-contact-heading"
        id="emergency-contact"
        className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
      >
        <div>
          <h2 id="emergency-contact-heading" className="text-base font-semibold text-ink">
            Emergency contact
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            Whom the school should ring if you cannot be reached. All three live on your student
            account, not on this request - fill them in here, and correct them whenever they change.
          </p>
          <p className="mt-1 text-sm text-ink-muted">
            This is saved to your student record, not to the application: it works whether or not
            you have saved the rest of this form, and an administrator reads it off your record
            rather than off the answers this request wrote down.
          </p>
          {savedContactText.length === 0 ? (
            <p className="mt-2 text-sm text-warning">
              The school has no emergency contact for you yet, so there is nobody on file to ring.
            </p>
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          {EMERGENCY_CONTACT_FIELDS.map((spec) => {
            const value = contactValues[spec.field];
            const error = visibleContactErrors[spec.field];

            return (
              <div key={spec.field} className="flex flex-col gap-1">
                <label htmlFor={`emergency-${spec.field}`} className="text-sm font-medium text-ink">
                  {spec.label}
                </label>
                <input
                  id={`emergency-${spec.field}`}
                  name={spec.field}
                  type={spec.type}
                  autoComplete={spec.autoComplete}
                  value={value}
                  onChange={(event) => editContact(spec.field, event.target.value)}
                  placeholder={spec.placeholder}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={`emergency-hint-${spec.field}${
                    error ? ` emergency-error-${spec.field}` : ''
                  }`}
                  className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
                    error ? 'border-red-300' : 'border-hairline'
                  }`}
                />
                <p id={`emergency-hint-${spec.field}`} className="text-xs text-ink-muted">
                  {error ? (
                    <span id={`emergency-error-${spec.field}`} role="alert" className="text-danger">
                      {error}
                    </span>
                  ) : (
                    spec.hint
                  )}
                </p>
                {spec.limit ? (
                  <p
                    className={`text-xs ${
                      value.length > spec.limit ? 'text-danger' : 'text-ink-muted'
                    }`}
                  >
                    {value.length} / {spec.limit}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>

        {saveContact.error ? (
          <ErrorPanel error={saveContact.error} context="your emergency contact" />
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            id="save-emergency-contact"
            onClick={saveContactDetails}
            disabled={
              studentId === null ||
              contactPatch === null ||
              Object.keys(contactErrors).length > 0 ||
              saveContact.isPending
            }
            className="rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {saveContact.isPending ? 'Saving...' : 'Save emergency contact'}
          </button>

          {contactNote ? (
            <p role="status" className="text-sm text-ink-muted">
              {contactNote}
            </p>
          ) : null}
        </div>

        {Object.keys(contactErrors).length > 0 && contactPatch !== null ? (
          <p className="text-xs text-warning">
            All three boxes have to be filled in - the school holds one contact, not part of one, so
            a name without a number is refused.
          </p>
        ) : null}
      </section>

      <section
        aria-labelledby="uploads-heading"
        className="flex flex-col gap-5 rounded-lg border border-hairline bg-surface p-5"
      >
        <div>
          <h2 id="uploads-heading" className="text-base font-semibold text-ink">
            Your photograph and signature
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            The photograph comes off your device, and you choose the part of it that goes on the
            card. A bigger file opens here than the one that is stored: whatever you pick is cropped
            to a square and re-made on your device as a JPEG under {MAX_DOCUMENT_BYTES_DESCRIPTION},
            so a full-size camera photo is not a problem. Nothing leaves your device until you press
            the button beside the frame.
          </p>
          <p className="mt-1 text-sm text-ink-muted">
            The signature is drawn, not photographed - a mouse, a finger or a stylus, on the pad
            beside this box.
          </p>
        </div>

        <aside
          aria-labelledby="photo-guidelines-heading"
          className="rounded-md border border-hairline bg-surface-muted p-4"
        >
          <h3 id="photo-guidelines-heading" className="text-sm font-semibold text-ink">
            School ID photo and signature guidelines
          </h3>
          <p className="mt-1 text-sm text-ink-muted">
            To avoid delays in your ID processing, please ensure your photo meets these
            requirements:
          </p>
          <dl className="mt-3 flex flex-col gap-1.5 text-sm">
            {UPLOAD_GUIDELINES.map((item) => (
              <div key={item.label} className="flex flex-wrap gap-x-1.5">
                <dt className="font-semibold text-ink">{item.label}</dt>
                <dd className="text-ink-muted">{item.detail}</dd>
              </div>
            ))}
          </dl>
        </aside>

        <div className="grid gap-6 lg:grid-cols-2">
          <PhotoCropper
            applicationId={application.id}
            document={application.documents.photo}
            aspect={SQUARE_CROP_ASPECT}
          />
          <SignaturePad applicationId={application.id} document={application.documents.signature} />
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          id="save-draft"
          onClick={saveDraft}
          disabled={!hasChanges || Object.keys(draftErrors).length > 0 || save.isPending}
          className="rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {save.isPending ? 'Saving...' : 'Save for later'}
        </button>

        <button
          type="button"
          id="review-application"
          onClick={toReview}
          className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600"
        >
          Review application
        </button>

        {note ? (
          <p role="status" className="text-sm text-ink-muted">
            {note}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function ReviewField({ label, value }: { label: string; value: string }): ReactNode {
  return (
    <div>
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="mt-0.5 text-ink">{value.length > 0 ? value : '-'}</dd>
    </div>
  );
}
