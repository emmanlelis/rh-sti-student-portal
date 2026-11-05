import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { REVIEW_QUEUE_STATUSES } from '@rh-sti/shared';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { useReviewQueue } from '../../features/review/use-review';
import {
  applicationTone,
  formatDateTime,
  formatStatusLabel,
  reviewTone,
} from '../../lib/status-presentation';

/**
 * The administrator's worklist.
 *
 * Only what the backend already restricts is shown: the queue endpoint returns submitted and
 * under-review applications, oldest first, and nothing else - so there is no filter here for
 * statuses the API would refuse anyway, and no row a reviewer is not allowed to open.
 */
export function ReviewQueuePage(): ReactNode {
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState('');

  const queue = useReviewQueue({ page, ...(statusFilter ? { status: statusFilter } : {}) });

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            Review queue
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            Submitted applications waiting for a decision, oldest first.
          </p>
        </div>

        <label className="flex items-center gap-2 text-sm text-ink">
          Status
          <select
            value={statusFilter}
            onChange={(event) => {
              setStatusFilter(event.target.value);
              setPage(1);
            }}
            className="rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          >
            <option value="">Any in the queue</option>
            {REVIEW_QUEUE_STATUSES.map((status) => (
              <option key={status} value={status}>
                {formatStatusLabel(status)}
              </option>
            ))}
          </select>
        </label>
      </header>

      {queue.isLoading ? <LoadingPanel label="Loading the queue." /> : null}
      {queue.isError ? <ErrorPanel error={queue.error} context="the review queue" /> : null}

      {queue.data && queue.data.items.length === 0 ? (
        <EmptyPanel>
          {statusFilter
            ? `Nothing is waiting with the status "${formatStatusLabel(statusFilter)}".`
            : 'The queue is empty. Every submitted application has been decided.'}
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
                <div className="min-w-0">
                  <Link
                    to={`/admin/review/${item.applicationId}`}
                    className="text-base font-semibold text-brand-700 hover:underline"
                  >
                    {item.fullName}
                  </Link>
                  <p className="mt-0.5 text-sm text-ink-muted">
                    {item.applicationNumber} &middot; {item.studentNumber}
                    {item.course ? ` · ${item.course}` : ''}
                    {item.yearLevel ? ` · ${item.yearLevel}` : ''}
                  </p>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    Submitted {formatDateTime(item.submittedAt)}
                  </p>
                </div>

                <div className="flex flex-col items-end gap-2">
                  <StatusBadge
                    tone={applicationTone(item.status)}
                    label={formatStatusLabel(item.status)}
                    srPrefix="Status"
                  />
                  <Link
                    to={`/admin/review/${item.applicationId}`}
                    className="rounded-md border border-brand-500 px-3 py-1.5 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50"
                  >
                    Review
                  </Link>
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
        <nav aria-label="Queue pages" className="flex items-center justify-between gap-3 text-sm">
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
