import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../ui/feedback';
import { StatusBadge } from '../ui/StatusBadge';
import { useMyApplication } from '../../features/applications/use-application';
import { DocumentImage } from './DocumentImage';
import { DocumentUpload } from './DocumentUpload';
import {
  EMPTY_REPLACEMENT_FORM,
  REASON_DETAIL_LIMIT_CHARACTERS,
  REASON_OPTIONS,
  canFileReplacement,
  replacementBlocker,
  replacementIssues,
  replacementRequestBody,
  replacementTargetCard,
  type ReplacementForm,
} from '../../features/student-account/id-application-forms';
import type { WireOpenReplacementResult } from '../../features/student-account/types';
import { useMyCard, useOpenReplacement } from '../../features/student-account/use-replacement';
import { formatStatusLabel, idRecordTone } from '../../lib/status-presentation';

/**
 * The replacement half of the student's ID application section.
 *
 * A replacement is not a second copy of the ID application form. The student's details, photograph
 * and signature are already approved and on file, so this screen asks two things - what happened to
 * the card, and the signed statement that says so. Which card that is comes from `GET /me`, never from
 * a box the student types into, and the office decides what happens next.
 *
 * Filing the request opens a draft replacement application, and the affidavit is attached to that
 * application rather than to the request: the request is a ledger entry about the old card, while the
 * document belongs with the new one the reviewer will judge. That is why the affidavit box appears
 * once the draft exists and not before, and why the application form under it is the same form a
 * first-time applicant fills in - the draft it shows is the one this request opened.
 */
export function ReplacementRequestForm(): ReactNode {
  const { isLoading, error, idRecords } = useMyCard();
  const { application } = useMyApplication();
  const [form, setForm] = useState<ReplacementForm>(EMPTY_REPLACEMENT_FORM);
  const [wasAttempted, setWasAttempted] = useState(false);
  const open = useOpenReplacement();

  const card = replacementTargetCard(idRecords);
  const issues = replacementIssues(form);
  const reason = REASON_OPTIONS.find((option) => option.value === form.reasonType);
  const detailError = wasAttempted ? issues.detail : undefined;

  // The draft this request opened, if the newest application is one. `useMyApplication` follows the
  // backend's newest-first read, so a replacement that has just been opened is already here.
  const draft = application?.type === 'replacement' ? application : undefined;

  return (
    <div className="flex flex-col gap-5">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
          Replacement of ID
        </h1>
        <p className="mt-1 text-sm text-ink-muted">
          Say that the card is lost and attach a signed affidavit of loss. Your details, photograph
          and signature are copied from the application that produced the card - nothing but the
          affidavit has to be uploaded.
        </p>
      </header>

      {isLoading ? <LoadingPanel label="Checking which card you hold." /> : null}
      {!isLoading && error ? <ErrorPanel error={error} context="your cards" /> : null}

      {!isLoading && !error && !card ? (
        <EmptyPanel>
          <div className="flex flex-col gap-3">
            <p className="font-semibold text-ink">There is no card to replace yet.</p>
            <p>{replacementBlocker(idRecords)}</p>
            <div>
              <Link to="/id-application" className="font-medium text-brand-700 underline">
                Open the student ID application form
              </Link>
            </div>
          </div>
        </EmptyPanel>
      ) : null}

      {card && open.data ? <FiledPanel card={card.idNumber} result={open.data} /> : null}

      {card && !open.data ? (
        <form
          className="flex flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            setWasAttempted(true);
            if (!canFileReplacement(form)) return;
            open.mutate(replacementRequestBody(form, card.id));
          }}
        >
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-hairline bg-surface p-4 text-sm">
            <span className="text-ink-muted">Card being replaced</span>
            <span className="font-medium text-ink">{card.idNumber}</span>
            <StatusBadge
              tone={idRecordTone(card.status)}
              label={formatStatusLabel(card.status)}
              srPrefix="Card"
            />
          </div>

          <fieldset className="rounded-lg border border-hairline bg-surface p-5">
            <legend className="px-1 text-base font-semibold text-ink">What happened to it?</legend>
            <div className="mt-3 flex flex-col gap-3">
              {REASON_OPTIONS.map((option) => (
                <label key={option.value} className="flex items-start gap-3 text-sm">
                  <input
                    type="radio"
                    name="replacement-reason"
                    value={option.value}
                    checked={form.reasonType === option.value}
                    onChange={() => setForm({ ...form, reasonType: option.value })}
                    className="mt-1 size-4 accent-brand-700"
                  />
                  <span>
                    <span className="font-medium text-ink">{option.label}</span>
                    <span className="block text-ink-muted">{option.hint}</span>
                  </span>
                </label>
              ))}
            </div>
            {wasAttempted && issues.reasonType ? (
              <p role="alert" className="mt-3 text-sm text-danger">
                {issues.reasonType}
              </p>
            ) : null}
          </fieldset>

          <label className="flex flex-col gap-1.5 text-sm" htmlFor="replacement-detail">
            <span className="font-medium text-ink">
              Explanation{' '}
              <span className="font-normal text-ink-muted">
                {reason?.needsDetail ? '(needed for this answer)' : '(optional)'}
              </span>
            </span>
            <textarea
              id="replacement-detail"
              rows={4}
              value={form.detail}
              onChange={(event) => setForm({ ...form, detail: event.target.value })}
              placeholder="What the office needs to know to act on this."
              aria-invalid={detailError ? true : undefined}
              className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
                detailError ? 'border-red-300' : 'border-hairline'
              }`}
            />
            <span className="text-xs text-ink-muted">
              {detailError ? (
                <span role="alert" className="text-danger">
                  {issues.detail}
                </span>
              ) : (
                <>
                  Up to {REASON_DETAIL_LIMIT_CHARACTERS} characters. Anything the affidavit does not
                  say for you.
                </>
              )}
            </span>
          </label>

          {open.error ? <ErrorPanel error={open.error} context="your replacement request" /> : null}

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              id="file-replacement"
              disabled={open.isPending}
              className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {open.isPending ? 'Filing your request...' : 'File replacement request'}
            </button>
            {wasAttempted && !canFileReplacement(form) ? (
              <p role="status" className="text-sm text-ink-muted">
                The request is not sent yet - the box above says what is missing.
              </p>
            ) : null}
          </div>
        </form>
      ) : null}

      {draft ? (
        <section
          aria-labelledby="affidavit-heading"
          className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
        >
          <div>
            <h2 id="affidavit-heading" className="text-base font-semibold text-ink">
              Affidavit of loss
            </h2>
            <p className="mt-1 text-sm text-ink-muted">
              The signed statement that the card is lost, as a PDF or a scan of the signed page. It
              is attached to {draft.applicationNumber}, the application this request opened.
            </p>
          </div>

          {draft.isEditable ? (
            <DocumentUpload
              applicationId={draft.id}
              kind="affidavit"
              document={draft.documents.affidavit}
            />
          ) : (
            <DocumentImage document={draft.documents.affidavit} kind="affidavit" />
          )}
        </section>
      ) : card ? (
        <p className="text-sm text-ink-muted">
          The affidavit is attached to the replacement application this request opens, so its box
          appears as soon as the request is filed.
        </p>
      ) : null}
    </div>
  );
}

/**
 * What the office now holds, and the two steps still outstanding.
 *
 * The number of the application the request opened is shown because it is the row the student will
 * find in their requests, and the submission warning is shown because a replacement that never
 * leaves draft never reaches the review queue.
 */
function FiledPanel({
  card,
  result,
}: {
  card: string;
  result: WireOpenReplacementResult;
}): ReactNode {
  const { request, application } = result;

  return (
    <div className="flex flex-col gap-4">
      <section
        role="status"
        aria-labelledby="filed-heading"
        className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm"
      >
        <h2 id="filed-heading" className="font-semibold text-success">
          Your replacement request is filed.
        </h2>
        <p className="mt-1 text-ink">
          The request against card <span className="font-medium">{card}</span> stands as{' '}
          <span className="font-medium">{formatStatusLabel(request.status)}</span>, and application{' '}
          <span className="font-medium">{application.applicationNumber}</span> has been opened for
          you with your photograph and signature copied in.
        </p>
        {request.reasonDetail ? (
          <p className="mt-1 text-ink-muted">Your explanation: {request.reasonDetail}</p>
        ) : null}
      </section>

      <section className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm">
        <h2 className="font-semibold text-warning">Two steps are still yours.</h2>
        <p className="mt-1 text-ink">
          {application.applicationNumber} is a draft until you submit it, and the office decides on
          a replacement only once it is on their queue. Attach the affidavit of loss below, then
          submit the application form under this one.
        </p>
        <div className="mt-3 flex flex-wrap gap-4 text-sm">
          <Link to="/requests" className="font-medium text-brand-700 underline">
            See it in my requests
          </Link>
        </div>
      </section>
    </div>
  );
}
