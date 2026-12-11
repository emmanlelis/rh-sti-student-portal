import { describe, expect, it } from 'vitest';

import {
  APPLICATION_STATUSES,
  GRADES,
  ID_RECORD_STATUSES,
  STUDENT_ACCOUNT_STATUSES,
  TRACKS,
  type ApplicationStatus,
  type IdRecordStatus,
  type StudentAccountStatus,
} from '@rh-sti/shared';

import { headlineOf } from './dashboard-summary';
import type { WireDashboardStatistics, WireProgrammeBreakdown, WireStatusBreakdown } from './types';

/**
 * The headline numbers are reads of the breakdowns, not a second counting - so the tests are
 * about which keys each tile reads, and about the one tile that reads two.
 */

function zeroed<TStatus extends string>(
  vocabulary: readonly TStatus[],
): WireStatusBreakdown<TStatus> {
  return {
    total: 0,
    byStatus: Object.fromEntries(vocabulary.map((status) => [status, 0])) as Record<
      TStatus,
      number
    >,
  };
}

function zeroedProgramme<TValue extends string>(
  vocabulary: readonly TValue[],
): WireProgrammeBreakdown<TValue> {
  return {
    byValue: Object.fromEntries(vocabulary.map((value) => [value, 0])) as Record<TValue, number>,
    unrecorded: 0,
  };
}

function statisticsWith(overrides: {
  accounts?: Partial<Record<StudentAccountStatus, number>>;
  applications?: Partial<Record<ApplicationStatus, number>>;
  idRecords?: Partial<Record<IdRecordStatus, number>>;
  studentsTotal?: number;
}): WireDashboardStatistics {
  const accounts = zeroed(STUDENT_ACCOUNT_STATUSES);
  const applications = zeroed(APPLICATION_STATUSES);
  const idRecords = zeroed(ID_RECORD_STATUSES);
  for (const [status, count] of Object.entries(overrides.accounts ?? {})) {
    accounts.byStatus[status as StudentAccountStatus] = count ?? 0;
  }
  for (const [status, count] of Object.entries(overrides.applications ?? {})) {
    applications.byStatus[status as ApplicationStatus] = count ?? 0;
  }
  for (const [status, count] of Object.entries(overrides.idRecords ?? {})) {
    idRecords.byStatus[status as IdRecordStatus] = count ?? 0;
  }
  return {
    accounts,
    applications,
    idRecords,
    programme: { grades: zeroedProgramme(GRADES), tracks: zeroedProgramme(TRACKS) },
    students: { total: overrides.studentsTotal ?? 0 },
  };
}

describe('headlineOf', () => {
  it('is all zeros for an empty system', () => {
    expect(headlineOf(statisticsWith({}))).toEqual({
      accountsPending: 0,
      applicationsAwaitingReview: 0,
      cardsPendingPrint: 0,
      cardsReadyForRelease: 0,
      cardsReleased: 0,
      studentsTotal: 0,
    });
  });

  it('reads each tile from its own status', () => {
    const headline = headlineOf(
      statisticsWith({
        accounts: { pending: 4, verified: 9 },
        idRecords: { pending_print: 2, ready_for_release: 3, released: 7, printed: 5 },
        studentsTotal: 13,
      }),
    );

    expect(headline.accountsPending).toBe(4);
    expect(headline.cardsPendingPrint).toBe(2);
    expect(headline.cardsReadyForRelease).toBe(3);
    expect(headline.cardsReleased).toBe(7);
    expect(headline.studentsTotal).toBe(13);
  });

  it('counts both halves of the review queue as awaiting review', () => {
    // The queue holds submitted and under_review together; a tile reading only one of them
    // would understate the work by exactly the applications a colleague has already opened.
    const headline = headlineOf(
      statisticsWith({ applications: { submitted: 2, under_review: 3, approved: 8 } }),
    );

    expect(headline.applicationsAwaitingReview).toBe(5);
  });
});
