import { Link } from 'react-router-dom';
import type { ReactNode } from 'react';

import type { WireApplication } from '../features/applications/types';
import { useApplicationDetail } from '../features/applications/use-application';
import { ReviewVerdicts } from '../components/applications/ReviewVerdicts';
import { StatusTimeline } from '../components/applications/StatusTimeline';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../components/ui/feedback';
import { StatusBadge } from '../components/ui/StatusBadge';
import {
  partitionRequests,
  requestDateLabel,
  requestOverviewRows,
  requestTypeLabel,
} from '../features/student-account/requests-view';
import { useMyRequests } from '../features/student-account/use-my-requests';
import { applicationTone, formatStatusLabel } from '../lib/status-presentation';

/**
 * Every ID request the signed-in student has made, with where each one stands.
 *
 * The application page follows one request - the newest - because that is the one a student is
 * filling in. This page answers the other question, the one that has no screen of its own until
 * now: what have I asked the school for, and what happened to each of those. The rows come from the
 * same scoped list the form reads, so a status here is the same word the office wrote, not a second
 * opinion computed in the browser.
 *
 * Drafts are kept apart from the sent ones rather than mixed in. A student comparing an unsent form
 * with an approved one should not have to learn that `draft` means nobody has seen it yet.
 */
export function StudentRequestsPage(): ReactNode {
  const { isLoading, error, items } = useMyRequests();

  if (isLoading) return <LoadingPanel label="Loading your requests." />;
  if (error) return <ErrorPanel error={error} context="your requests" />;

  const { submitted, drafts } = partitionRequests(items);

  if (submitted.length === 0 && drafts.length === 0) {
    return (
      <div className="flex flex-col gap-5">
        <RequestsHeader />
        <EmptyPanel>
          You have not asked for an ID yet.{' '}
          <Link to="/id-application" className="font-medium text-brand-700 underline">
            Open the application form
          </Link>{' '}
          to start one.
        </EmptyPanel>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <RequestsHeader />

      <section aria-labelledby="sent-requests-heading" className="flex flex-col gap-4">
        <h2 id="sent-requests-heading" className="text-base font-semibold text-ink">
          {submitted.length > 0
            ? `Sent to the school (${submitted.length})`
            : 'Nothing has been sent yet'}
        </h2>

        {submitted.length === 0 ? (
          <EmptyPanel>
            A request appears here once you press Submit on the application form.
          </EmptyPanel>
        ) : null}

        {submitted.map((application) => (
          <RequestCard key={application.id} application={application} />
        ))}
      </section>

      {drafts.length > 0 ? (
        <section
          aria-labelledby="draft-requests-heading"
          className="rounded-lg border border-hairline bg-surface p-5"
        >
          <h2 id="draft-requests-heading" className="text-base font-semibold text-ink">
            Not submitted
          </h2>
          <ul className="mt-3 flex flex-col gap-2 text-sm">
            {drafts.map((application) => (
              <li key={application.id} className="flex flex-wrap items-center gap-3">
                <span className="font-medium text-ink">{application.applicationNumber}</span>
                <span className="text-ink-muted">{requestTypeLabel(application.type)}</span>
                <span className="text-ink-muted">{requestDateLabel(application)}</span>
                <Link to="/id-application" className="font-medium text-brand-700 underline">
                  Continue on the form
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function RequestsHeader(): ReactNode {
  return (
    <header>
      <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">My requests</h1>
      <p className="mt-1 text-sm text-ink-muted">
        Each ID you have asked for, and what the school has said about it so far.
      </p>
    </header>
  );
}

function RequestCard({ application }: { application: WireApplication }): ReactNode {
  return (
    <article className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-ink">{application.applicationNumber}</h3>
          <p className="mt-1 text-sm text-ink-muted">
            {requestTypeLabel(application.type)} &middot; {requestDateLabel(application)}
          </p>
        </div>
        <StatusBadge
          tone={applicationTone(application.status)}
          label={formatStatusLabel(application.status)}
          srPrefix="Status"
        />
      </div>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {requestOverviewRows(application).map((row) => (
          <div key={row.label}>
            <dt className="text-xs text-ink-muted">{row.label}</dt>
            <dd className="mt-0.5 text-ink">{row.value}</dd>
          </div>
        ))}
      </dl>

      {application.review.reason ? (
        <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-warning">
          <span className="font-semibold">Remark from the review:</span> {application.review.reason}
        </p>
      ) : null}

      <div className="flex flex-col gap-4 border-t border-hairline pt-4">
        <ReviewVerdicts review={application.review} heading="How each part was judged" />
      </div>

      <div className="flex flex-col gap-3 border-t border-hairline pt-4">
        <h3 className="text-sm font-semibold text-ink">Status history</h3>
        <RequestHistory applicationId={application.id} />
      </div>
    </article>
  );
}

/**
 * The audit trail of one request, read the way the application page reads it.
 *
 * The list this page is built from carries the verdicts but not the transitions - only
 * `/applications/:id` returns those - so each card asks for its own detail. That is one small read
 * per request rather than a second list shape on the backend, and the endpoint already decides by
 * ownership what this student may name.
 */
function RequestHistory({ applicationId }: { applicationId: string }): ReactNode {
  const { isLoading, error, data } = useApplicationDetail(applicationId);

  if (isLoading) return <p className="text-sm text-ink-muted">Loading its status history.</p>;
  if (error) return <ErrorPanel error={error} context="the status history" />;

  return <StatusTimeline history={data?.application.history ?? []} />;
}
