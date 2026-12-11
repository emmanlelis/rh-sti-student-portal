import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { type ApplicationSource } from '@rh-sti/shared';

import { RequestDeleteAction } from '../../components/applications/RequestDeleteAction';
import { useDocumentObjectUrl } from '../../components/applications/DocumentImage';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { VerifiedMark } from '../../components/ui/VerifiedMark';
import { initialsFromFullName } from '../../features/review/queue-display';
import { useReviewQueue } from '../../features/review/use-review';
import {
  applicationTone,
  formatDateTime,
  formatStatusLabel,
  isVerifiedAccount,
  reviewTone,
} from '../../lib/status-presentation';

/**
 * The two doors a request can come through, in the words the office uses for them.
 *
 * The values are the server's `id_applications.source` vocabulary, and nothing else: this list chooses
 * a query parameter, it does not decide what either answer excuses.
 */
const SOURCE_CHOICES: ReadonlyArray<{ readonly value: ApplicationSource; readonly label: string }> =
  [
    { value: 'student', label: 'Filed in the student portal' },
    { value: 'office', label: 'Filed at the counter' },
  ];

/**
 * The administrator's worklist.
 *
 * Only what the backend already restricts is shown: the queue endpoint returns submitted and
 * under-review applications, oldest first, and nothing else - so there is no row a reviewer is not
 * allowed to open, and no status filter either. The owner's ruling, 2026-11-23: everything on this
 * screen is waiting for the same thing, a decision, and an approved request leaves for Print ID rather
 * than staying here in another state. What the office separates the list by is the door it came through.
 *
 * The Delete on each row is the office putting paperwork away, not deciding it: the request leaves
 * this queue for Recently Deleted, where it can be brought back, and the verdict buttons stay on the
 * detail screen where a decision has to be explained.
 *
 * Each row wears the student's own picture, added on 2026-12-01 for the same reason Account Management
 * rows got it the day before: a name is a word and a face is a person, and a reviewer working thirty
 * requests a morning triages people. It is the avatar from their profile, not the photograph this
 * screen exists to judge.
 */
export function ReviewQueuePage(): ReactNode {
  const [page, setPage] = useState(1);
  const [sourceFilter, setSourceFilter] = useState('');

  const queue = useReviewQueue({
    page,
    ...(sourceFilter ? { source: sourceFilter } : {}),
  });

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            ID applications
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            Submitted applications waiting for a decision, oldest first.
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <label className="flex items-center gap-2 text-sm text-ink">
            Filed by
            <select
              value={sourceFilter}
              onChange={(event) => {
                setSourceFilter(event.target.value);
                setPage(1);
              }}
              className="rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
            >
              <option value="">Either door</option>
              {SOURCE_CHOICES.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>

          {/* The counter's own way of filing one, and the reason this list can hold a row with no
              account behind it. A link, not a mutation: this screen stays a worklist. */}
          <Link
            to="/admin/manual-application"
            className="rounded-md bg-brand-700 px-3.5 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-600"
          >
            Manual ID application
          </Link>
        </div>
      </header>

      {queue.isLoading ? <LoadingPanel label="Loading the applications." /> : null}
      {queue.isError ? <ErrorPanel error={queue.error} context="ID applications" /> : null}

      {queue.data && queue.data.items.length === 0 ? (
        <EmptyPanel>
          {sourceFilter === 'office'
            ? 'Nothing has been filed at the counter. Manual applications appear here once submitted.'
            : sourceFilter === 'student'
              ? 'No application has come through the student portal and is still waiting.'
              : 'No applications are waiting. Every submitted application has been decided.'}
        </EmptyPanel>
      ) : null}

      {queue.data && queue.data.items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {queue.data.items.map((item) => (
            <li
              key={item.applicationId}
              className="rounded-lg border border-hairline bg-surface p-4 shadow-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <RowAvatar path={item.profilePhoto?.contentPath ?? null} name={item.fullName} />
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5">
                      <Link
                        to={`/admin/review/${item.applicationId}`}
                        className="text-base font-semibold text-brand-700 hover:underline"
                      >
                        {item.fullName}
                      </Link>
                      {isVerifiedAccount(item.accountStatus) ? <VerifiedMark /> : null}
                    </p>
                    <p className="mt-0.5 text-sm text-ink-muted">
                      {item.applicationNumber} &middot; {item.studentNumber}
                      {item.grade ? ` · ${item.grade}` : ''}
                      {item.track ? ` · ${item.track}` : ''}
                    </p>
                    <p className="mt-0.5 text-xs text-ink-muted">
                      Submitted {formatDateTime(item.submittedAt)}
                    </p>
                  </div>
                </div>

                <div className="flex flex-col items-end gap-2">
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <StatusBadge
                      tone={applicationTone(item.status)}
                      label={formatStatusLabel(item.status)}
                      srPrefix="Status"
                    />
                    {/* The counter's own filing, said out loud: it is the one row in this queue whose
                        student has no login, and the check mark beside a name is not the only thing
                        a reviewer would otherwise wonder about. */}
                    {item.source === 'office' ? (
                      <StatusBadge tone="info" label="Filed by office" srPrefix="Filed by" />
                    ) : null}
                  </div>
                  <Link
                    to={`/admin/review/${item.applicationId}`}
                    className="rounded-md border border-brand-500 px-3 py-1.5 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50"
                  >
                    Review
                  </Link>
                  <RequestDeleteAction
                    applicationId={item.applicationId}
                    fullName={item.fullName}
                    applicationNumber={item.applicationNumber}
                  />
                </div>
              </div>

              <ul className="mt-3 flex flex-wrap items-center gap-2">
                <li>
                  <StatusBadge
                    tone={reviewTone(item.review.info)}
                    label={`Info: ${formatStatusLabel(item.review.info)}`}
                    srPrefix="Student information review"
                  />
                </li>
                <li>
                  <StatusBadge
                    tone={reviewTone(item.review.photo)}
                    label={`Photo: ${formatStatusLabel(item.review.photo)}`}
                    srPrefix="Photograph review"
                  />
                </li>
                <li>
                  <StatusBadge
                    tone={reviewTone(item.review.signature)}
                    label={`Signature: ${formatStatusLabel(item.review.signature)}`}
                    srPrefix="Signature review"
                  />
                </li>
                {item.accountStatus && item.accountStatus !== 'verified' ? (
                  <li className="text-xs text-warning">
                    Account {formatStatusLabel(item.accountStatus)}
                  </li>
                ) : null}
              </ul>
            </li>
          ))}
        </ul>
      ) : null}

      {queue.data && queue.data.totalPages > 1 ? (
        <nav
          aria-label="Application pages"
          className="flex items-center justify-between gap-3 text-sm"
        >
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
          >
            Previous
          </button>
          <p className="text-ink-muted">
            Page {queue.data.page} of {queue.data.totalPages} &middot; {queue.data.total} waiting
          </p>
          <button
            type="button"
            disabled={page >= queue.data.totalPages}
            onClick={() => setPage((current) => current + 1)}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
          >
            Next
          </button>
        </nav>
      ) : null}
    </div>
  );
}

/**
 * The face of the student the request belongs to, at the size a worklist can carry.
 *
 * The picture the student chose on their own profile - not the photograph in the paperwork below it,
 * which is what the reviewer opens the row to judge. The queue already joins `students` for the student
 * number, so the row's `profilePhoto.contentPath` arrives with it and a page of twenty needs no second
 * read per row.
 *
 * The bytes come through the authorized read like every other picture in the app, because `contentPath`
 * is an API path that wants a bearer header and cannot go in an `<img src>`. One query per path, fresh
 * for an hour, is what lets a queue that re-reads itself every twenty seconds stay quiet on a school
 * network.
 *
 * A walk-in typed in at the counter has no account and never chose a picture, so the two initials of
 * the name the row prints stand in - the same answer Account Management gives for the same student, and
 * never an empty box that reads as a photograph the office lost.
 */
function RowAvatar({
  path,
  name,
}: {
  readonly path: string | null;
  readonly name: string;
}): ReactNode {
  const { url } = useDocumentObjectUrl(path);

  return (
    <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-full border border-hairline bg-surface-muted">
      {url ? (
        <img src={url} alt={`Photograph of ${name}`} className="size-full object-cover" />
      ) : (
        <span aria-hidden="true" className="text-xs font-semibold text-ink-muted">
          {initialsFromFullName(name)}
        </span>
      )}
    </span>
  );
}
