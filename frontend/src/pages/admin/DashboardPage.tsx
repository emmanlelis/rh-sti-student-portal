import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { GRADES, ID_RECORD_STATUSES, STUDENT_ACCOUNT_STATUSES, TRACKS } from '@rh-sti/shared';

import { ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { PieChart } from '../../components/ui/PieChart';
import { headlineOf } from '../../features/dashboard/dashboard-summary';
import { totalOf, type PieDatum } from '../../features/dashboard/pie-slices';
import type { WireDashboardStatistics } from '../../features/dashboard/types';
import { useDashboardStatistics } from '../../features/dashboard/use-dashboard';
import { formatStatusLabel } from '../../lib/status-presentation';

/**
 * The administrator's home: where every account, application and card stands right now.
 *
 * The numbers are the server's - one statistics read, zero-filled across each status vocabulary -
 * and this screen only arranges them. The headline tiles link to the desk that does the work, and the
 * menu beside the page is where a section is opened from: the two shortcut tiles this screen used to
 * carry (account management and the print desk) were removed on the owner's order of 2026-11-24,
 * because they said twice what the menu next to them already says. Nothing here writes anything.
 */
export function DashboardPage(): ReactNode {
  const statistics = useDashboardStatistics();

  return (
    <div className="flex flex-col gap-5">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">Dashboard</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Where every account, application and ID card stands right now.
        </p>
      </header>

      {statistics.isLoading ? <LoadingPanel label="Loading the statistics." /> : null}
      {statistics.isError ? (
        <ErrorPanel error={statistics.error} context="the dashboard statistics" />
      ) : null}

      {statistics.data ? <DashboardBody statistics={statistics.data} /> : null}
    </div>
  );
}

function DashboardBody({
  statistics,
}: {
  readonly statistics: WireDashboardStatistics;
}): ReactNode {
  const headline = headlineOf(statistics);

  return (
    <>
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <StatCard
          label="Accounts pending verification"
          value={headline.accountsPending}
          to="/admin/accounts"
        />
        <StatCard
          label="Applications awaiting review"
          value={headline.applicationsAwaitingReview}
          to="/admin/review"
        />
        <StatCard
          label="Cards pending print"
          value={headline.cardsPendingPrint}
          to="/admin/print-id"
        />
        <StatCard
          label="Cards ready for release"
          value={headline.cardsReadyForRelease}
          to="/admin/for-release"
        />
        <StatCard label="Cards released" value={headline.cardsReleased} />
        <StatCard label="Students on the roster" value={headline.studentsTotal} />
      </ul>

      <div className="grid gap-3 sm:grid-cols-2">
        <PiePanel
          title="Accounts by status"
          data={STUDENT_ACCOUNT_STATUSES.map((status) => ({
            label: formatStatusLabel(status),
            value: statistics.accounts.byStatus[status],
          }))}
          caption="Accounts, split by the verdict each one holds."
          empty="No account has been registered yet."
          footnote={`${statistics.accounts.total} in total`}
        />
        <PiePanel
          title="ID cards by status"
          data={ID_RECORD_STATUSES.map((status) => ({
            label: formatStatusLabel(status),
            value: statistics.idRecords.byStatus[status],
          }))}
          caption="Printed cards, split by how far each one has travelled."
          empty="No card has been cut yet."
          footnote={`${statistics.idRecords.total} in total`}
        />
        <PiePanel
          title="Enrolment by grade"
          data={GRADES.map((grade) => ({
            label: `Grade ${grade}`,
            value: statistics.programme.grades.byValue[grade],
          }))}
          caption="Students, split by the grade their newest request records."
          footnote={programmeFootnote(statistics.programme.grades, 'grade')}
        />
        <PiePanel
          title="Enrolment by track"
          data={TRACKS.map((track) => ({
            label: track,
            value: statistics.programme.tracks.byValue[track],
          }))}
          caption="Students, split by the track their newest request records."
          footnote={programmeFootnote(statistics.programme.tracks, 'track')}
        />
      </div>
    </>
  );
}

function StatCard({
  label,
  value,
  to,
}: {
  readonly label: string;
  readonly value: number;
  readonly to?: string;
}): ReactNode {
  const body = (
    <>
      <span className="block text-2xl font-semibold text-ink">{value}</span>
      <span className="mt-1 block text-xs text-ink-muted">{label}</span>
    </>
  );

  const className = 'rounded-lg border border-hairline bg-surface p-4 shadow-xs';
  return (
    <li>
      {to ? (
        <Link to={to} className={`${className} block transition-colors hover:bg-brand-50`}>
          {body}
        </Link>
      ) : (
        <div className={className}>{body}</div>
      )}
    </li>
  );
}

function PiePanel({
  title,
  data,
  caption,
  empty,
  footnote,
}: {
  readonly title: string;
  readonly data: readonly PieDatum[];
  readonly caption: string;
  readonly empty?: string;
  readonly footnote?: string;
}): ReactNode {
  return (
    <section className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      <div className="mt-2">
        <PieChart
          data={data}
          caption={caption}
          footnote={totalOf(data) === 0 ? (empty ?? footnote) : footnote}
        />
      </div>
    </section>
  );
}

/**
 * How many students the grade (or track) circle actually saw.
 *
 * A slice is a student whose newest request recorded the value, so the ring silently omits everyone
 * whose paperwork does not say. The footnote is where that omission becomes visible instead of
 * simply being a smaller circle.
 */
function programmeFootnote(
  breakdown: { readonly byValue: Record<string, number>; readonly unrecorded: number },
  noun: string,
): string {
  const counted = Object.values(breakdown.byValue).reduce((sum, value) => sum + value, 0);
  return `${counted} student${counted === 1 ? '' : 's'} counted · ${breakdown.unrecorded} with no ${noun} recorded`;
}
