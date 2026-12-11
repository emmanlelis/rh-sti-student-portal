import type {
  ApplicationStatus,
  Grade,
  IdRecordStatus,
  StudentAccountStatus,
  Track,
} from '@rh-sti/shared';

/** The dashboard statistics, as `GET /dashboard/statistics` returns them. */

export type WireStatusBreakdown<TStatus extends string> = {
  readonly total: number;
  /** Every status in the vocabulary is present, zero included - the service zero-fills. */
  readonly byStatus: Record<TStatus, number>;
};

/**
 * A programme count over students, not over requests.
 *
 * Each student is placed by the newest request they hold, so a replacement moves the student rather
 * than adding one. `unrecorded` is the part the school's lists cannot place - a blank, or wording
 * from before the vocabulary was fixed - and the panel says it instead of drawing it.
 */
export type WireProgrammeBreakdown<TValue extends string> = {
  readonly byValue: Record<TValue, number>;
  readonly unrecorded: number;
};

export type WireDashboardStatistics = {
  readonly accounts: WireStatusBreakdown<StudentAccountStatus>;
  readonly applications: WireStatusBreakdown<ApplicationStatus>;
  readonly idRecords: WireStatusBreakdown<IdRecordStatus>;
  readonly programme: {
    readonly grades: WireProgrammeBreakdown<Grade>;
    readonly tracks: WireProgrammeBreakdown<Track>;
  };
  readonly students: {
    /** Live roster rows, including students who never filed a request. */
    readonly total: number;
  };
};

/**
 * The five counters the menu wears, as `GET /dashboard/badges` returns them.
 *
 * The keys name the work, not the table: `accounts` is verification waiting on the office, and
 * `applications` is the requests waiting for a verdict - both are queues the section below the
 * badge already renders, so a number that disagrees with its list is a defect in this read and not
 * in the screen.
 */
export type WireBadgeCounts = {
  readonly accounts: number;
  readonly applications: number;
  readonly printing: number;
  readonly tagging: number;
  readonly release: number;
};

export type WireBadgeKey = keyof WireBadgeCounts;
