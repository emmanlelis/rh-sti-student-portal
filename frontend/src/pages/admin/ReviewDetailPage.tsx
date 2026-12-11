import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';

import {
  MAX_DECISION_REASON_CHARACTERS,
  REVIEW_STATUSES,
  rejectedItems,
  type ReviewItemKey,
  type ReviewStatus,
} from '@rh-sti/shared';

import { DocumentImage } from '../../components/applications/DocumentImage';
import { ReviewVerdicts } from '../../components/applications/ReviewVerdicts';
import { StatusTimeline } from '../../components/applications/StatusTimeline';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { VerifiedMark } from '../../components/ui/VerifiedMark';
import { formatEmergencyContact } from '../../features/applications/emergency-contact-form';
import { useApplicationDetail } from '../../features/applications/use-application';
import {
  DECISION_CONTROLS,
  REVIEW_ITEMS,
  approvalBlocker,
  describePath,
  type DecisionControl,
} from '../../features/review/decision-controls';
import { useDecision } from '../../features/review/use-review';
import {
  applicationTone,
  formatDateTime,
  formatStatusLabel,
  isVerifiedAccount,
} from '../../lib/status-presentation';

/**
 * One application, judged.
 *
 * The three verdicts on the parts (information, photograph, signature) are chosen separately
 * and sent with the decision that acts on them, which is what requirement 6 asks for: an
 * approval is a judgement about every part, and a send-back has to say which part is wrong and
 * what to do about it.
 *
 * A decision is offered only while the application is in the queue. Once it is approved or
 * rejected the panel disappears, because the only honest action left is to read the history.
 */
export function ReviewDetailPage(): ReactNode {
  const { applicationId } = useParams<{ applicationId: string }>();
  const detail = useApplicationDetail(applicationId);
  const application = detail.data?.application;

  const [verdicts, setVerdicts] = useState<Record<ReviewItemKey, ReviewStatus> | null>(null);
  const [reason, setReason] = useState('');

  const decision = useDecision(applicationId ?? '');

  if (detail.isLoading) return <LoadingPanel label="Loading the application." />;
  if (detail.isError) {
    return (
      <div className="flex flex-col gap-4">
        <ErrorPanel error={detail.error} context="this application" />
        <BackToQueue />
      </div>
    );
  }
  if (!application) return <EmptyPanel>That application id returned nothing.</EmptyPanel>;

  const inQueue = application.status === 'submitted' || application.status === 'under_review';
  // Read from the account on every fetch of this row, so a number the student corrected after
  // submitting is the number an administrator sees - and the empty string it gives back for an
  // account that never named anybody is printed as a warning, not as a dash.
  const savedContactText = formatEmergencyContact(application.emergencyContact);
  const current: Record<ReviewItemKey, ReviewStatus> = verdicts ?? {
    info: application.review.info,
    photo: application.review.photo,
    signature: application.review.signature,
  };
  // Null only when the three verdicts above all say Approved, which is the one state an approval is
  // allowed to be sent from. It is read from `current`, so it moves with every dropdown on the page.
  const approveBlocker = approvalBlocker(current);

  function choose(key: ReviewItemKey, status: ReviewStatus): void {
    setVerdicts({ ...current, [key]: status });
    decision.reset();
  }

  function act(control: DecisionControl): void {
    // The form is cleared only once the API has taken the decision. A remark typed out in
    // full is the reviewer's work; losing it because a colleague pressed the same button a
    // second earlier would mean retyping it from memory, so the failure leaves it on screen.
    decision.mutate(
      {
        decision: control.decision,
        ...(control.decision === 'approve' ? {} : { reason: reason.trim(), items: current }),
      },
      {
        onSuccess: () => {
          setVerdicts(null);
          setReason('');
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to="/admin/review" className="text-sm text-brand-700 hover:underline">
            &larr; ID applications
          </Link>
          <h1 className="mt-1 flex items-center gap-2 text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            {application.information.fullName}
            {isVerifiedAccount(application.accountStatus) ? <VerifiedMark /> : null}
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            {application.applicationNumber} &middot; {application.type} application
            {application.submittedAt
              ? ` · submitted ${formatDateTime(application.submittedAt)}`
              : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <StatusBadge
            tone={applicationTone(application.status)}
            label={formatStatusLabel(application.status)}
            srPrefix="Status"
          />
          {/* The same stamp the queue row carries, so a reviewer who arrived from a bookmark, or from
              the print desk, learns here that the absence of a check mark beside this name is by
              design: the walk-in at the counter has no login to have been verified. */}
          {application.source === 'office' ? (
            <StatusBadge tone="info" label="Filed by office" srPrefix="Filed by" />
          ) : null}
        </div>
      </header>

      <div className="grid gap-5 lg:grid-cols-2">
        <section
          aria-labelledby="uploads-heading"
          className="flex flex-col gap-5 rounded-lg border border-hairline bg-surface p-5"
        >
          <h2 id="uploads-heading" className="text-base font-semibold text-ink">
            Uploads
          </h2>
          <DocumentImage document={application.documents.photo} kind="photo" />
          <DocumentImage document={application.documents.signature} kind="signature" />
          {/* The evidence a replacement is decided on, shown on the replacement requests only -
              the empty case is an answer for the reviewer, not a gap in the screen. */}
          {application.type === 'replacement' ? (
            <DocumentImage document={application.documents.affidavit} kind="affidavit" />
          ) : null}
        </section>

        <section
          aria-labelledby="record-heading"
          className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
        >
          <h2 id="record-heading" className="text-base font-semibold text-ink">
            Student record as filed
          </h2>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <Field label="Full name" value={application.information.fullName} />
            <Field label="Student number" value={application.information.studentNumber} />
            <Field label="Grade" value={application.information.grade} />
            <Field label="Section" value={application.information.section} />
            <Field label="Tracks" value={application.information.track} />
            <Field label="Cluster" value={application.information.cluster} />
            <Field label="Address" value={application.information.address} />
            <Field label="Contact number" value={application.information.contactNumber} />
          </dl>

          {/*
            Outside the list above on purpose. "As filed" is what this request wrote down and froze;
            this is the account's live value - whom the office rings - which a student may have
            corrected after submitting and may correct again tomorrow. Read inside the snapshot it
            would be mistaken for an answer given on this form.
          */}
          <div className="flex flex-col gap-1">
            <p className="text-xs text-ink-muted">Emergency contact on the account now</p>
            <p className={`text-sm ${savedContactText.length > 0 ? 'text-ink' : 'text-warning'}`}>
              {savedContactText.length > 0 ? savedContactText : 'Nothing on file'}
            </p>
          </div>

          {!application.readiness.canSubmit ? (
            <p className="rounded-md bg-amber-50 p-2 text-xs text-warning">
              Incomplete:{' '}
              {application.readiness.missing.map((code) => formatStatusLabel(code)).join(', ')}.
            </p>
          ) : null}

          {/* Once the decision panel is gone, the verdicts it recorded have to be readable somewhere. */}
          {!inQueue ? <ReviewVerdicts review={application.review} /> : null}
        </section>
      </div>

      {inQueue ? (
        <section
          aria-labelledby="decision-heading"
          className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
        >
          <h2 id="decision-heading" className="text-base font-semibold text-ink">
            Record a decision
          </h2>

          <fieldset className="flex flex-col gap-3">
            <legend className="text-sm font-medium text-ink">Verdict on each part</legend>
            {REVIEW_ITEMS.map((item) => (
              <div key={item.key} className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={`verdict-${item.key}`} className="text-sm text-ink">
                  {item.label}
                </label>
                <select
                  id={`verdict-${item.key}`}
                  value={current[item.key]}
                  onChange={(event) =>
                    choose(item.key, event.target.value as (typeof REVIEW_STATUSES)[number])
                  }
                  className="rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
                >
                  {REVIEW_STATUSES.map((status) => (
                    <option key={status} value={status}>
                      {formatStatusLabel(status)}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </fieldset>

          <div className="flex flex-col gap-1">
            <label htmlFor="decision-reason" className="text-sm font-medium text-ink">
              Remark for the student
            </label>
            <textarea
              id="decision-reason"
              rows={3}
              maxLength={MAX_DECISION_REASON_CHARACTERS}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Required when sending back or rejecting. Say what is wrong and what to change."
              className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted"
            />
            {/* The same number the request schema enforces, so the reviewer is stopped where the
                API would stop them rather than after a round trip. */}
            {reason.length >= MAX_DECISION_REASON_CHARACTERS ? (
              <p className="text-xs text-warning">
                {MAX_DECISION_REASON_CHARACTERS} characters is the limit - the rest of what you
                write is cut off here and refused by the API.
              </p>
            ) : null}
          </div>

          {decision.isError ? <ErrorPanel error={decision.error} context="this decision" /> : null}

          <div className="flex flex-wrap gap-2">
            {DECISION_CONTROLS.map((control) => {
              const missingReason = control.needsReason && reason.trim().length === 0;
              // The request schema refuses a send-back that names no rejected part, and for the
              // same reason the reset needs it: a correction with all three parts pending tells
              // the student nothing was approved without saying which part to redo.
              const missingRejectedPart =
                control.needsRejectedPart && rejectedItems(current).length === 0;
              // Approve alone is gated on the verdicts. A refusal and a send-back are legitimate
              // answers to a request whose parts the reviewer has not finished judging; an approval
              // is a statement that all three passed, so it waits until that is what the page says.
              const waitingOnParts = control.decision === 'approve' ? approveBlocker : null;
              const preview = describePath(control.decision, application.status);

              return (
                <div key={control.decision} className="flex flex-col gap-1">
                  <button
                    type="button"
                    disabled={
                      decision.isPending ||
                      missingReason ||
                      missingRejectedPart ||
                      waitingOnParts !== null ||
                      preview === null
                    }
                    onClick={() => act(control)}
                    className={`rounded-md px-4 py-2 text-sm font-semibold text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      control.tone === 'success'
                        ? 'bg-success hover:bg-emerald-800'
                        : control.tone === 'warning'
                          ? 'bg-warning hover:bg-amber-700'
                          : 'bg-danger hover:bg-red-800'
                    }`}
                  >
                    {control.label}
                  </button>
                  <p className="text-xs text-ink-muted">
                    {missingReason
                      ? 'Write the remark first.'
                      : missingRejectedPart
                        ? 'Mark at least one part rejected.'
                        : (waitingOnParts ?? preview ?? 'Not possible from this status.')}
                  </p>
                </div>
              );
            })}
          </div>

          <p className="text-xs text-ink-muted">
            Approving judges every part approved, so the button stays greyed out until the three
            verdicts above all say Approved. A part marked rejected belongs in a request for
            corrections, and the API refuses the contradiction.
          </p>
        </section>
      ) : (
        <EmptyPanel>
          This application is {formatStatusLabel(application.status)}, so there is nothing left to
          decide here. The verdicts above and the history below are what the student sees.
        </EmptyPanel>
      )}

      <section
        aria-labelledby="history-heading"
        className="rounded-lg border border-hairline bg-surface p-5"
      >
        <h2 id="history-heading" className="text-base font-semibold text-ink">
          Status history
        </h2>
        <div className="mt-4">
          <StatusTimeline history={application.history} />
        </div>
      </section>
    </div>
  );
}

function BackToQueue(): ReactNode {
  return (
    <Link to="/admin/review" className="text-sm font-medium text-brand-700 hover:underline">
      &larr; Back to ID applications
    </Link>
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
