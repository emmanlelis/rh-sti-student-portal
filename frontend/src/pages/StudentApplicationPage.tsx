import { useState } from 'react';
import type { ReactNode } from 'react';

import type { MissingItemCode, StudentAccountStatus } from '@rh-sti/shared';

import { ApplicationSubmission } from '../components/applications/ApplicationSubmission';
import { DocumentImage } from '../components/applications/DocumentImage';
import { ReviewVerdicts } from '../components/applications/ReviewVerdicts';
import { StatusTimeline } from '../components/applications/StatusTimeline';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../components/ui/feedback';
import { StatusBadge } from '../components/ui/StatusBadge';
import { VerifiedMark } from '../components/ui/VerifiedMark';
import { useSession } from '../features/auth/session';
import { useAccountStatus } from '../features/auth/use-account-status';
import { accountStartNotice } from '../features/applications/application-form-model';
import { formatEmergencyContact } from '../features/applications/emergency-contact-form';
import { useStartDraft } from '../features/applications/use-application-form';
import { useMyApplication } from '../features/applications/use-application';
import {
  accountTone,
  applicationTone,
  formatDateTime,
  formatStatusLabel,
  isVerifiedAccount,
} from '../lib/status-presentation';

/**
 * What a student is allowed to see and do: their own application, and nothing else.
 *
 * There is no application number in the URL and no id to guess. The page asks the API for the
 * applications belonging to the signed-in account and follows the backend's ownership rule for
 * the timeline and the images. An administrator's remark appears here because requirement 6
 * says the student has to be able to read it - never the administrator's identity.
 *
 * Two faces, one page. While the application is a draft or has been sent back, the form and the
 * uploads are the screen; once it is submitted, the same sections become read-only and the
 * timeline is the interesting part. Which face to show is taken from the API's `isEditable`,
 * never worked out locally - the rule about who may still change what belongs to the server.
 *
 * Opening this page never creates a record. A student who only wants to check their status gets
 * no empty draft, and the button that does make one is the same idempotent request a reload
 * would answer with the draft it already has.
 */

const MISSING_ITEM_COPY: Record<MissingItemCode, string> = {
  student_information: 'Grade, section, tracks, cluster, address and contact number.',
  photograph: 'An ID photograph.',
  signature: 'A signature drawn on the pad.',
};

export function StudentApplicationPage(): ReactNode {
  const { student } = useSession();
  const { isLoading, error, application } = useMyApplication();
  const [justSubmitted, setJustSubmitted] = useState(false);

  // The session's status is the one read at sign-in; this is the one the office has since
  // changed. Whichever has arrived is the screen's answer, and the session's copy is the
  // fallback for the seconds before the first ask comes back.
  const { data: account } = useAccountStatus(student !== null);
  const accountStatus = account?.accountStatus ?? student?.accountStatus ?? null;

  if (isLoading) return <LoadingPanel label="Loading your application." />;
  if (error) return <ErrorPanel error={error} context="your application" />;

  if (!application) return <StartDraftPanel accountStatus={accountStatus} />;

  const { review, readiness, information } = application;
  const outstanding = readiness.missing;

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            Your ID application
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            Application{' '}
            <span className="font-medium text-ink">{application.applicationNumber}</span>
            {' - '}
            {application.submittedAt
              ? `submitted ${formatDateTime(application.submittedAt)}`
              : 'not submitted yet'}
          </p>
        </div>
        <StatusBadge
          tone={applicationTone(application.status)}
          label={formatStatusLabel(application.status)}
          srPrefix="Status"
        />
      </header>

      {justSubmitted && !application.isEditable ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-success"
        >
          <p className="font-semibold">Your application is submitted.</p>
          <p>
            It is now in the review queue
            {application.submittedAt ? ` as of ${formatDateTime(application.submittedAt)}` : ''}. An
            administrator will decide, and you will see the result here.
          </p>
        </div>
      ) : null}

      {/* The same rule as the admin lists: the check mark says "verified", so the word does not
            have to. The other statuses keep their badge - a check would be a guess about what is
            missing. */}
      {student && accountStatus ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-hairline bg-surface p-4 text-sm">
          <span className="text-ink-muted">Student number</span>
          <span className="flex items-center gap-1.5 font-medium text-ink">
            {student.studentNumber}
            {isVerifiedAccount(accountStatus) ? <VerifiedMark label="Account verified" /> : null}
          </span>
          {!isVerifiedAccount(accountStatus) ? (
            <StatusBadge
              tone={accountTone(accountStatus)}
              label={formatStatusLabel(accountStatus)}
              srPrefix="Account"
            />
          ) : null}
        </div>
      ) : null}

      {review.reason ? (
        <section
          aria-labelledby="remark-heading"
          className="rounded-lg border border-amber-200 bg-amber-50 p-4"
        >
          <h2 id="remark-heading" className="text-sm font-semibold text-warning">
            {application.status === 'needs_correction'
              ? 'What to correct'
              : 'Remark from the review'}
          </h2>
          <p className="mt-1 whitespace-pre-line text-sm text-ink">{review.reason}</p>
        </section>
      ) : null}

      {application.isEditable ? (
        <ApplicationSubmission
          key={application.id}
          application={application}
          studentId={student?.id ?? null}
          accountStatus={accountStatus}
          onSubmitted={() => setJustSubmitted(true)}
        />
      ) : (
        <>
          {outstanding.length > 0 ? (
            <section
              aria-labelledby="outstanding-heading"
              className="rounded-lg border border-hairline bg-surface p-4"
            >
              <h2 id="outstanding-heading" className="text-sm font-semibold text-ink">
                Still outstanding
              </h2>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-muted">
                {outstanding.map((code) => (
                  <li key={code}>{MISSING_ITEM_COPY[code]}</li>
                ))}
              </ul>
            </section>
          ) : null}

          <div className="grid gap-5 lg:grid-cols-2">
            <section
              aria-labelledby="documents-heading"
              className="flex flex-col gap-5 rounded-lg border border-hairline bg-surface p-5"
            >
              <h2 id="documents-heading" className="text-base font-semibold text-ink">
                Your uploads
              </h2>
              <DocumentImage document={application.documents.photo} kind="photo" />
              <DocumentImage document={application.documents.signature} kind="signature" />
            </section>

            <section
              aria-labelledby="information-heading"
              className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
            >
              <h2 id="information-heading" className="text-base font-semibold text-ink">
                Information on file
              </h2>
              <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                <Field label="Full name" value={information.fullName} />
                <Field label="Grade" value={information.grade} />
                <Field label="Section" value={information.section} />
                <Field label="Tracks" value={information.track} />
                <Field label="Cluster" value={information.cluster} />
                <Field label="Address" value={information.address} />
                <Field label="Contact number" value={information.contactNumber} />
                {/*
                  The account's live value, shown among the snapshot answers because there is nowhere
                  else for it once the form is gone. The label is what separates it from the six
                  above: the request wrote those down and froze them, this one is what the school holds
                  today and what the student could have corrected back when the page still had boxes.
                */}
                <Field
                  label="Emergency contact (on your record)"
                  value={formatEmergencyContact(application.emergencyContact) || null}
                />
              </dl>
            </section>
          </div>
        </>
      )}

      <section
        aria-labelledby="verdicts-heading"
        className="rounded-lg border border-hairline bg-surface p-5"
      >
        <h2 id="verdicts-heading" className="text-base font-semibold text-ink">
          How each part was judged
        </h2>
        <div className="mt-4">
          <ReviewVerdicts review={review} />
        </div>
      </section>

      <section
        aria-labelledby="timeline-heading"
        className="rounded-lg border border-hairline bg-surface p-5"
      >
        <h2 id="timeline-heading" className="text-base font-semibold text-ink">
          Status history
        </h2>
        <div className="mt-4">
          <StatusTimeline history={application.history} />
        </div>
      </section>
    </div>
  );
}

/**
 * The only way a record comes into existence from the browser.
 *
 * One button, one request, and the request is the one the backend already makes idempotent:
 * press it twice, or press it after a reload, and the same draft comes back with the same
 * application number.
 *
 * The button waits for the account. A freshly created student is `pending`, and the school's rule
 * is that an application does not exist until an administrator has accepted the account that would
 * own it, so the control is disabled and says why. The status it reads is the polled one, so the
 * moment the verdict lands the button comes alive without a reload or a sign-out.
 */
function StartDraftPanel({
  accountStatus,
}: {
  accountStatus: StudentAccountStatus | null;
}): ReactNode {
  const start = useStartDraft();
  const notice = accountStartNotice(accountStatus);
  const isWaiting = accountStatus !== 'verified';

  return (
    <EmptyPanel>
      <div className="flex flex-col gap-3">
        <p className="font-semibold text-ink">There is no application on this account yet.</p>
        <p>
          An application is a draft until you submit it: your name and student number are taken from
          the school records, you fill in the rest, attach a photograph and a signature, and only
          the Submit step tells the school anything.
        </p>

        {isWaiting ? (
          <section
            aria-labelledby="account-verification-heading"
            className="rounded-lg border border-amber-200 bg-amber-50 p-4"
          >
            <h2 id="account-verification-heading" className="text-sm font-semibold text-warning">
              {accountStatus === 'rejected' ? 'Account not accepted' : 'Waiting for verification'}
            </h2>
            <p className="mt-1 text-sm text-ink">{notice}</p>
            <p className="mt-1 text-sm text-ink-muted">
              This page checks on its own, so the button opens as soon as the decision is made.
            </p>
          </section>
        ) : null}

        {start.error ? <ErrorPanel error={start.error} context="your new application" /> : null}

        <button
          type="button"
          id="start-application"
          onClick={() => start.mutate()}
          disabled={start.isPending || isWaiting}
          className="w-fit rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {start.isPending ? 'Opening your application...' : 'Start my application'}
        </button>
      </div>
    </EmptyPanel>
  );
}

function Field({ label, value }: { label: string; value: string | null }): ReactNode {
  return (
    <div>
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="mt-0.5 text-ink">{value && value.length > 0 ? value : '-'}</dd>
    </div>
  );
}
