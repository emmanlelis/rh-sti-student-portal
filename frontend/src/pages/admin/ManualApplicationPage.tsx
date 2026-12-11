import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { type MissingItemCode } from '@rh-sti/shared';

import { PhotoCropper } from '../../components/applications/PhotoCropper';
import { SignaturePad } from '../../components/applications/SignaturePad';
import { ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import {
  FIELD_HINTS,
  FIELD_LABELS,
  buildInformationPatch,
  informationFromApplication,
  issuesFromServer,
  optionsFor,
  readinessFor,
  validateDraft,
  validateInformation,
  withChoice,
  type FieldErrors,
  type InformationValues,
} from '../../features/applications/application-form-model';
import {
  EMERGENCY_CONTACT_FIELDS,
  buildEmergencyContactPatch,
  emergencyContactFromAccount,
  formatEmergencyContact,
  validateEmergencyContact,
  type EmergencyContactValues,
} from '../../features/applications/emergency-contact-form';
import {
  EMPTY_OFFICE_IDENTITY,
  officeIdentityRequest,
  officeSubmitGate,
  validateOfficeIdentity,
  type OfficeIdentity,
  type OfficeIdentityErrors,
} from '../../features/applications/office-application-form';
import { SQUARE_CROP_ASPECT } from '../../features/applications/photo-crop';
import {
  useSaveEmergencyContact,
  useSaveInformation,
  useSubmitApplication,
} from '../../features/applications/use-application-form';
import { useApplicationDetail } from '../../features/applications/use-application';
import { useFileAtCounter } from '../../features/applications/use-office-application';
import type { WireApplicationDetail } from '../../features/applications/types';
import { ApiRequestError } from '../../lib/api';
import { applicationTone, formatStatusLabel } from '../../lib/status-presentation';

/**
 * The application an administrator types for a student who walked in.
 *
 * The school's ruling is that a walk-in gets an ID the same way anybody else does: the office fills in
 * the same form - information, emergency contact, photograph, signature - and submits it. So this screen
 * asks for the same things the student's own form asks for, and the paperwork it produces is the same
 * paperwork, stamped `source = 'office'` on the way in.
 *
 * Where the journey parts is the step after submit, on the advisor's ruling of 2026-11-26, which
 * replaced the one this page carried before it: a request the desk typed and sent does not wait in ID
 * applications for a verdict, because the desk that filed it is the desk that would have judged it. The
 * submission is also the approval, and Print ID is the next screen that sees the row. The draft, the
 * pictures and the card are unchanged; only the queue is skipped.
 *
 * What is different is who is answerable for it. No student account is created here, and none is asked
 * about: there is no login for a verification verdict to sit on, and the office that typed the form is
 * the guarantee the verdict would have carried. That is the only rule this page adds, it is the server's
 * to enforce (`source = 'office'`, checked under a row lock on submit and on issue), and every other
 * requirement below is the same one a student at home is held to.
 *
 * The two pictures arrive through the card desk's route rather than the student's, because there is no
 * student session behind them. The signature is the same pad the student signs on at home, with the
 * walk-in drawing it at the counter: the ruling this replaced on 2026-11-23 - that a pad is a person at
 * a screen and this person holds a photograph - was wrong, since signing at a desk is exactly that.
 * Only the route differs, and `SignaturePad` switches on `officeStudentId` for it.
 */
export function ManualApplicationPage(): ReactNode {
  const [identity, setIdentity] = useState<OfficeIdentity>(EMPTY_OFFICE_IDENTITY);
  const [identityTouched, setIdentityTouched] = useState(false);
  const [applicationId, setApplicationId] = useState<string | null>(null);

  const file = useFileAtCounter();
  const detail = useApplicationDetail(applicationId ?? undefined);
  const application = detail.data?.application;

  const identityErrors: OfficeIdentityErrors = validateOfficeIdentity(identity);
  const showIdentityErrors = identityTouched ? identityErrors : {};

  function edit(field: keyof OfficeIdentity, value: string): void {
    setIdentity((current) => ({ ...current, [field]: value }));
    setIdentityTouched(true);
    file.reset();
  }

  function openDraft(): void {
    if (Object.keys(identityErrors).length > 0) {
      setIdentityTouched(true);
      return;
    }

    file.mutate(officeIdentityRequest(identity), {
      onSuccess: (application) => setApplicationId(application.id),
    });
  }

  function startOver(): void {
    file.reset();
    setApplicationId(null);
    setIdentity(EMPTY_OFFICE_IDENTITY);
    setIdentityTouched(false);
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <Link to="/admin/review" className="text-sm text-brand-700 hover:underline">
            &larr; ID applications
          </Link>
          <h1 className="mt-1 text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            Manual ID application
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-ink-muted">
            For a student who came straight to the office instead of signing up online. Type the
            form on their behalf and submit it: the request is approved as it is sent and goes
            straight to Print ID. No student account is created, and none is needed.
          </p>
        </div>

        {applicationId ? (
          <button
            type="button"
            onClick={startOver}
            className="rounded-md border border-hairline bg-surface px-3.5 py-2 text-sm font-semibold text-ink transition-colors hover:bg-brand-50"
          >
            File for another student
          </button>
        ) : null}
      </header>

      <section
        aria-labelledby="office-who"
        className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
      >
        <div>
          <h2 id="office-who" className="text-base font-semibold text-ink">
            Who is at the counter
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            The number the registrar issued and the name as it is spelled on the roll. A row that
            already exists is used as it stands, so a student who registered before keeps what the
            school holds; a number nobody has filed creates the row, and only this request.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <IdentityBox
            id="office-student-number"
            label="Student number"
            value={identity.studentNumber}
            error={showIdentityErrors.studentNumber}
            placeholder="2026-00001"
            hint="The format the registrar issues, YYYY-NNNNN."
            onChange={(value) => edit('studentNumber', value)}
          />
          <IdentityBox
            id="office-first-name"
            label="First name"
            value={identity.firstName}
            error={showIdentityErrors.firstName}
            hint="As it should read on the card."
            onChange={(value) => edit('firstName', value)}
          />
          <IdentityBox
            id="office-middle-name"
            label="Middle name"
            value={identity.middleName}
            error={showIdentityErrors.middleName}
            hint="Optional - leave empty if the student has none."
            onChange={(value) => edit('middleName', value)}
          />
          <IdentityBox
            id="office-last-name"
            label="Last name"
            value={identity.lastName}
            error={showIdentityErrors.lastName}
            hint="Family name."
            onChange={(value) => edit('lastName', value)}
          />
        </div>

        {file.isError ? (
          <ErrorPanel error={file.error} context="the counter's application" />
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            id="open-office-application"
            onClick={openDraft}
            disabled={file.isPending}
            className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {file.isPending ? 'Opening...' : 'Open this application'}
          </button>
          <p className="text-xs text-ink-muted">
            Nothing is submitted yet. This opens a draft, and the same button on the same number
            returns to the draft that is already open rather than filing a second one.
          </p>
        </div>
      </section>

      {applicationId && detail.isLoading ? <LoadingPanel label="Loading the application." /> : null}
      {applicationId && detail.isError ? (
        <ErrorPanel error={detail.error} context="this application" />
      ) : null}

      {application ? (
        <>
          <section
            aria-labelledby="office-standing"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-hairline bg-surface p-4"
          >
            <p className="text-sm text-ink">
              <span className="font-semibold">{application.information.fullName}</span> &middot;{' '}
              {application.information.studentNumber} &middot; {application.applicationNumber}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge
                tone={applicationTone(application.status)}
                label={formatStatusLabel(application.status)}
                srPrefix="Status"
              />
              <StatusBadge tone="info" label="Filed by office" srPrefix="Filed by" />
            </div>
          </section>

          {/* Keyed on the row so filing for the next student cannot inherit the boxes the last one was
              typed into. */}
          <OfficeApplicationForm key={application.id} application={application} />
        </>
      ) : null}
    </div>
  );
}

function IdentityBox({
  id,
  label,
  value,
  error,
  hint,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  error: string | undefined;
  hint: string;
  placeholder?: string;
  onChange: (value: string) => void;
}): ReactNode {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {label}
      </label>
      <input
        id={id}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-hint`}
        className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
          error ? 'border-red-300' : 'border-hairline'
        }`}
      />
      <p id={`${id}-hint`} className="text-xs text-ink-muted">
        {error ? (
          <span role="alert" className="text-danger">
            {error}
          </span>
        ) : (
          hint
        )}
      </p>
    </div>
  );
}

const MISSING_ITEM_COPY: Record<MissingItemCode, string> = {
  student_information: 'Grade, section, tracks, cluster, address and contact number.',
  photograph: 'An ID photograph.',
  signature: 'A signature.',
};

/**
 * The draft, filled in by the office.
 *
 * Every part of this is the student's own form with the pronouns corrected: the same six fields, the
 * same choices the school publishes, the same completeness list, the same rule that what gets sent is
 * what was stored rather than what is on the screen. The emergency contact still belongs to the student
 * record rather than the request - which is why the office writes it to the record too, and why a
 * walk-in who registers later finds the contact already on their account.
 */
function OfficeApplicationForm({ application }: { application: WireApplicationDetail }): ReactNode {
  const studentId = application.studentId;

  const save = useSaveInformation(application.id);
  const saveContact = useSaveEmergencyContact(studentId, application.id);
  const submit = useSubmitApplication(application.id);

  const [baseline, setBaseline] = useState<InformationValues>(() =>
    informationFromApplication(application.information),
  );
  const [values, setValues] = useState<InformationValues>(baseline);
  const [contactBaseline, setContactBaseline] = useState<EmergencyContactValues>(() =>
    emergencyContactFromAccount(application.emergencyContact),
  );
  const [contactValues, setContactValues] = useState<EmergencyContactValues>(contactBaseline);
  const [contactTouched, setContactTouched] = useState(false);
  const [touched, setTouched] = useState<Partial<Record<keyof InformationValues, boolean>>>({});
  const [note, setNote] = useState<string | null>(null);
  const [contactNote, setContactNote] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const submitErrors = validateInformation(values);
  const draftErrors = validateDraft(values);
  const patch = buildInformationPatch(values, baseline);
  const contactErrors = validateEmergencyContact(contactValues);
  const contactPatch = buildEmergencyContactPatch(contactValues, contactBaseline);

  const readiness = readinessFor(
    values,
    {
      hasPhotograph: application.documents.photo !== null,
      hasSignature: application.documents.signature !== null,
    },
    {
      fullName: application.information.fullName,
      studentNumber: application.information.studentNumber,
    },
  );

  // A refusal from the API is merged into what the form already found: the server is the authority,
  // so where the two disagree the server's sentence is the one the box shows.
  const errors: FieldErrors = { ...submitErrors };
  for (const failure of [save.error, submit.error]) {
    if (failure instanceof ApiRequestError) {
      Object.assign(errors, issuesFromServer(failure.details).fields);
    }
  }

  const visibleErrors: FieldErrors = {};
  for (const field of Object.keys(errors) as (keyof InformationValues)[]) {
    if (touched[field]) visibleErrors[field] = errors[field];
  }
  const visibleContactErrors = contactTouched ? contactErrors : {};
  const savedContactText = formatEmergencyContact(application.emergencyContact);

  const editable = application.isEditable && !sent;
  const gate = officeSubmitGate({
    pending: submit.isPending,
    submitted: sent,
    hasFieldErrors: Object.keys(errors).length > 0,
    unsavedInformation: patch !== null,
    unsavedContact: contactPatch !== null,
    readiness,
  });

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

  function saveDraft(): void {
    if (!patch || save.isPending) return;

    save.mutate(patch, {
      onSuccess: (saved) => {
        setBaseline(informationFromApplication(saved.information));
        setNote('Saved to the application. Nothing has been submitted yet.');
      },
    });
  }

  function saveContactDetails(): void {
    if (!contactPatch || saveContact.isPending) return;

    saveContact.mutate(contactPatch, {
      onSuccess: (record) => {
        setContactBaseline(emergencyContactFromAccount(record.emergencyContact));
        setContactNote('Saved to the student record, which is what the request is filed from.');
      },
    });
  }

  function send(): void {
    if (!gate.allowed) return;

    submit.mutate(undefined, {
      onSuccess: () => {
        setSent(true);
        setNote(null);
      },
    });
  }

  return (
    <div className="flex flex-col gap-5">
      {!editable ? (
        <section
          aria-labelledby="office-decided"
          className="rounded-lg border border-emerald-200 bg-emerald-50 p-4"
        >
          <h2 id="office-decided" className="text-sm font-semibold text-success">
            This request is on file as {formatStatusLabel(application.status).toLowerCase()}.
          </h2>
          <p className="mt-1 text-sm text-ink">
            The desk that typed this form is the desk that judged it, so the submission carried the
            verdict with it and the request is on{' '}
            <Link to="/admin/print-id" className="text-brand-600 underline underline-offset-2">
              Print ID
            </Link>{' '}
            to be cut into a card. Only a request the student sends themselves waits in ID
            applications for a review.
          </p>
        </section>
      ) : null}

      {editable && !readiness.canSubmit ? (
        <nav
          aria-label="Still outstanding"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3"
        >
          <span className="text-sm font-semibold text-warning">Still outstanding</span>
          {readiness.missing.map((code) => (
            <span key={code} className="text-sm text-ink">
              {MISSING_ITEM_COPY[code]}
            </span>
          ))}
        </nav>
      ) : null}

      <section
        aria-labelledby="office-information"
        className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
      >
        <div>
          <h2 id="office-information" className="text-base font-semibold text-ink">
            Student information
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            The same six answers the student is asked at home. The name and the number above this
            form are the roster&rsquo;s, not typed here; everything on the card is cut from what is
            saved below.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          {Object.entries(FIELD_LABELS).map(([key, label]) => {
            const field = key as keyof InformationValues;
            const value = values[field];
            const error = visibleErrors[field];
            const options = optionsFor(field, values);
            const asFiled =
              options !== null && value.length > 0 && !options.includes(value) ? value : null;
            const boxClass = `rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
              error ? 'border-red-300' : 'border-hairline'
            }`;

            return (
              <div key={field} className="flex flex-col gap-1">
                <label htmlFor={`office-${field}`} className="text-sm font-medium text-ink">
                  {label}
                </label>
                {options ? (
                  <select
                    id={`office-${field}`}
                    value={value}
                    onChange={(event) => edit(field, event.target.value)}
                    aria-invalid={error ? true : undefined}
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
                    id={`office-${field}`}
                    value={value}
                    onChange={(event) => edit(field, event.target.value)}
                    aria-invalid={error ? true : undefined}
                    className={boxClass}
                  />
                )}
                <p className="text-xs text-ink-muted">
                  {error ? (
                    <span role="alert" className="text-danger">
                      {error}
                    </span>
                  ) : (
                    FIELD_HINTS[field]
                  )}
                </p>
              </div>
            );
          })}
        </div>

        {save.error ? <ErrorPanel error={save.error} context="the answers typed" /> : null}

        {editable ? (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              id="office-save-draft"
              onClick={saveDraft}
              disabled={!patch || Object.keys(draftErrors).length > 0 || save.isPending}
              className="rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {save.isPending ? 'Saving...' : 'Save for later'}
            </button>
            {Object.keys(draftErrors).length > 0 && patch !== null ? (
              <p className="text-xs text-warning">
                The school refuses a value that is not one of the choices offered, a valid phone
                number or a length it accepts - fix the boxes before saving.
              </p>
            ) : null}
            {note ? (
              <p role="status" className="text-sm text-ink-muted">
                {note}
              </p>
            ) : null}
          </div>
        ) : null}
      </section>

      <section
        aria-labelledby="office-contact"
        className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
      >
        <div>
          <h2 id="office-contact" className="text-base font-semibold text-ink">
            Emergency contact
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            Whom the school rings if the student cannot be reached. Ask them at the desk and type
            what they give you: this is saved to the student record rather than to the request, so a
            student who registers online later finds it already on their account.
          </p>
          {savedContactText.length === 0 ? (
            <p className="mt-2 text-sm text-warning">
              The school has no emergency contact for this student, so there is nobody on file to
              ring.
            </p>
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          {EMERGENCY_CONTACT_FIELDS.map((spec) => {
            const value = contactValues[spec.field];
            const error = visibleContactErrors[spec.field];

            return (
              <div key={spec.field} className="flex flex-col gap-1">
                <label htmlFor={`office-${spec.field}`} className="text-sm font-medium text-ink">
                  {spec.label}
                </label>
                <input
                  id={`office-${spec.field}`}
                  type={spec.type}
                  autoComplete="off"
                  value={value}
                  placeholder={spec.placeholder}
                  onChange={(event) => editContact(spec.field, event.target.value)}
                  aria-invalid={error ? true : undefined}
                  className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
                    error ? 'border-red-300' : 'border-hairline'
                  }`}
                />
                <p className="text-xs text-ink-muted">
                  {error ? (
                    <span role="alert" className="text-danger">
                      {error}
                    </span>
                  ) : (
                    spec.hint
                  )}
                </p>
              </div>
            );
          })}
        </div>

        {saveContact.error ? (
          <ErrorPanel error={saveContact.error} context="the emergency contact" />
        ) : null}

        {editable ? (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              id="office-save-contact"
              onClick={saveContactDetails}
              disabled={
                !contactPatch || Object.keys(contactErrors).length > 0 || saveContact.isPending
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
        ) : null}
      </section>

      <section
        aria-labelledby="office-uploads"
        className="flex flex-col gap-5 rounded-lg border border-hairline bg-surface p-5"
      >
        <div>
          <h2 id="office-uploads" className="text-base font-semibold text-ink">
            Photograph and signature
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            Both come off this computer. The photograph is framed in the same square the student is
            given at home - the desk can reframe it as a portrait when the card is cut - and the
            signature is drawn on the same pad the student signs at home, here with the walk-in
            standing at the counter. The bytes are judged by the server, not by this screen.
          </p>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <PhotoCropper
            applicationId={application.id}
            officeStudentId={studentId}
            document={application.documents.photo}
            aspect={SQUARE_CROP_ASPECT}
          />
          <SignaturePad
            applicationId={application.id}
            officeStudentId={studentId}
            document={application.documents.signature}
          />
        </div>
      </section>

      {editable ? (
        <section
          aria-labelledby="office-submit"
          className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface p-5"
        >
          <div>
            <h2 id="office-submit" className="text-base font-semibold text-ink">
              Submit it for printing
            </h2>
            <p className="mt-1 text-sm text-ink-muted">
              This is the step the student would press themselves, and it is also the verdict: the
              request goes to Print ID rather than into the review queue. What is sent is what the
              office saved - not what is still on the screen.
            </p>
          </div>

          {submit.error ? <ErrorPanel error={submit.error} context="this submission" /> : null}

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              id="office-submit-application"
              onClick={send}
              disabled={!gate.allowed}
              className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submit.isPending ? 'Submitting...' : 'Submit application'}
            </button>
            {gate.blocked ? <p className="text-xs text-ink-muted">{gate.blocked}</p> : null}
          </div>

          <p className="text-xs text-ink-muted">
            No account is asked for, and none is created: the office typed this with the student
            standing at the desk, which is the guarantee the verification verdict would otherwise
            have carried.
          </p>
        </section>
      ) : null}
    </div>
  );
}
