import type {
  ApplicationStatus,
  ApplicationType,
  ReviewDecision,
  ReviewItemKey,
  ReviewStatus,
} from '@rh-sti/shared';

import type { WireReviewSummary } from '../applications/types';

/** The review queue and the decision request, as the API returns and accepts them. */

export type WireQueueItem = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  readonly studentId: string;
  readonly studentNumber: string;
  /** Null when the student row is gone; the queue still has to show the application. */
  readonly accountStatus: string | null;
  readonly fullName: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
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
