import { useState } from 'react';
import type { ReactNode } from 'react';

import {
  APPLICATION_TEXT_LIMITS,
  MAX_DOCUMENT_BYTES_DESCRIPTION,
  isApplicationTextField,
  type ApplicationTextField,
  type MissingItemCode,
} from '@rh-sti/shared';

import { ApiRequestError } from '../../lib/api';
import {
  FIELD_HINTS,
  FIELD_LABELS,
  INFORMATION_FIELDS,
  MISSING_ITEM_SECTION,
  buildInformationPatch,
  informationFromApplication,
  issuesFromServer,
  normalizeInformation,
  readinessFor,
  submitGate,
  validateDraft,
  validateInformation,
  type FieldErrors,
  type InformationValues,
} from '../../features/applications/application-form-model';
import { DOCUMENT_KIND_LABELS } from '../../features/applications/document-selection';
import {
  useSaveInformation,
  useSubmitApplication,
} from '../../features/applications/use-application-form';
import type { WireApplication } from '../../features/applications/types';
import { DocumentUpload } from './DocumentUpload';
import { ErrorPanel } from '../ui/feedback';

/**
 * The part of a student's application they can still change: the five information fields, the
 * photograph and the signature, and the step that hands the whole thing to an administrator.
 *
 * Three rules shape it, and each one exists because the alternative is worse:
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
 *   same transition, so even a request that arrives twice cannot be stamped twice.
 *
 * The parent owns what happens when the application stops being editable - this component is
 * mounted only while it is, and unmounted when the status moves.
 */

type Stage = 'edit' | 'review';

const MISSING_ITEM_COPY: Record<MissingItemCode, string> = {
  student_information: 'Course, year level, address, contact number and school email.',
  photograph: 'An ID photograph.',
  signature: 'A signature.',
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

export function ApplicationSubmission({
  application,
  onSubmitted,
}: {
  application: WireApplication;
  onSubmitted: () => void;
}): ReactNode {
  const save = useSaveInformation(application.id);
  const submit = useSubmitApplication(application.id);

  // Seeded once, from the saved application: a refetch must not overwrite a half-typed box.
  const [baseline, setBaseline] = useState<InformationValues>(() =>
    informationFromApplication(application.information),
  );
  const [values, setValues] = useState<InformationValues>(baseline);
  const [stage, setStage] = useState<Stage>('edit');
  const [confirmed, setConfirmed] = useState(false);
  const [sent, setSent] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [touched, setTouched] = useState<Partial<Record<keyof InformationValues, boolean>>>({});

  const submitErrors = validateInformation(values);
  const draftErrors = validateDraft(values);
  const patch = buildInformationPatch(values, baseline);
  const hasChanges = patch !== null;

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

  const gate = submitGate({
    hasFieldErrors: Object.keys(errors).length > 0,
    readiness,
    confirmed,
    pending: submit.isPending,
    submitted: sent,
  });

  function edit(field: keyof InformationValues, value: string): void {
    setValues((current) => ({ ...current, [field]: value }));
    setTouched((current) => ({ ...current, [field]: true }));
    setNote(null);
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

            return (
              <div key={field} className="flex flex-col gap-1">
                <label htmlFor={`application-${field}`} className="text-sm font-medium text-ink">
                  {label}
                </label>
                <input
                  id={`application-${field}`}
                  name={field}
                  value={value}
                  onChange={(event) => edit(field, event.target.value)}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={`hint-${field}${error ? ` error-${field}` : ''}`}
                  className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
                    error ? 'border-red-300' : 'border-hairline'
                  }`}
                />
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

        {Object.keys(draftErrors).length > 0 && hasChanges ? (
          <p className="text-xs text-warning">
            Fix the highlighted fields before saving - the school refuses a value that is not a
            valid phone number, email or length.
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
            JPG or PNG, up to {MAX_DOCUMENT_BYTES_DESCRIPTION} each. Choose a file, look at the
            preview, and choose it again to replace it before you submit.
          </p>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <DocumentUpload
            applicationId={application.id}
            kind="photo"
            document={application.documents.photo}
          />
          <DocumentUpload
            applicationId={application.id}
            kind="signature"
            document={application.documents.signature}
          />
        </div>
      </section>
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
