import type { WireDashboardStatistics } from './types';

/**
 * The headline numbers, derived from the breakdowns rather than counted again.
 *
 * "Awaiting review" is the one sum that is not a single status: the review queue holds both
 * `submitted` and `under_review`, so a tile that showed only one of them would understate the
 * work by exactly the applications a colleague has already opened.
 */

export type DashboardHeadline = {
  readonly accountsPending: number;
  readonly applicationsAwaitingReview: number;
  readonly cardsPendingPrint: number;
  readonly cardsReadyForRelease: number;
  readonly cardsReleased: number;
  readonly studentsTotal: number;
};

export function headlineOf(statistics: WireDashboardStatistics): DashboardHeadline {
  return {
    accountsPending: statistics.accounts.byStatus.pending,
    applicationsAwaitingReview:
      statistics.applications.byStatus.submitted + statistics.applications.byStatus.under_review,
    cardsPendingPrint: statistics.idRecords.byStatus.pending_print,
    cardsReadyForRelease: statistics.idRecords.byStatus.ready_for_release,
    cardsReleased: statistics.idRecords.byStatus.released,
    studentsTotal: statistics.students.total,
  };
}
