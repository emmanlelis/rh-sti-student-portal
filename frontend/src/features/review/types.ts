import type {
  ApplicationSource,
  ApplicationStatus,
  ApplicationType,
  ReviewDecision,
  ReviewItemKey,
  ReviewStatus,
} from '@rh-sti/shared';

import type { WireProfilePhoto } from '../accounts/types';
import type { WireReviewSummary } from '../applications/types';

/** The review queue and the decision request, as the API returns and accepts them. */

export type WireQueueItem = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  readonly studentId: string;
  readonly studentNumber: string;
  /** Null when the student row is gone; the queue still has to show the application. */
  readonly accountStatus: string | null;
  /**
   * Which door the request came through, and the reason a row can be in this queue with
   * `accountStatus` null.
   *
   * `office` is the counter's own filing for a walk-in, so the verified-account rule that governs a
   * portal request has no account to read. The reviewer sees it as a tag and the queue offers it as a
   * filter; the server's gates, not this row, decide what it excuses.
   */
  readonly source: ApplicationSource;
  readonly fullName: string;
  readonly grade: string | null;
  readonly track: string | null;
  /**
   * The picture the student set on their own profile, or null - the same avatar the roster row wears.
   *
   * Not the photograph the card is printed from, which is an application document and a different read.
   * A walk-in typed in at the counter has never signed in, let alone chosen a picture, so null is a
   * normal answer here and the row has to render it as one.
   */
  readonly profilePhoto: WireProfilePhoto | null;
  readonly type: ApplicationType;
  readonly status: ApplicationStatus;
  readonly submittedAt: string | null;
  readonly updatedAt: string;
  readonly review: WireReviewSummary;
};

export type WireQueue = {
  readonly items: readonly WireQueueItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/**
 * The decision body.
 *
 * A verb, never a target status: the state machine is the backend's, and a review screen
 * that could name a status could talk an application into one it has not earned.
 */
export type DecisionRequest = {
  readonly decision: ReviewDecision;
  readonly reason?: string;
  readonly items?: Partial<Record<ReviewItemKey, ReviewStatus>>;
};
