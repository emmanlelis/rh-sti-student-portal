import type { ApplicationStatus, ReviewDecision, ReviewStatus } from './statuses.js';
import { canTransition, requiresReason } from './transitions.js';

/**
 * The administrator's side of the workflow (requirements section 6).
 *
 * The review screen offers three verbs; the state machine offers twelve statuses. This
 * file is the only place that maps one onto the other, so the API, the admin UI and the
 * tests cannot each invent their own idea of what "reject" means.
 */

/** What the queue shows: a student has submitted, and no decision has been recorded yet. */
export const REVIEW_QUEUE_STATUSES = [
  'submitted',
  'under_review',
] as const satisfies readonly ApplicationStatus[];
export type ReviewQueueStatus = (typeof REVIEW_QUEUE_STATUSES)[number];

export function isReviewQueueStatus(status: ApplicationStatus): boolean {
  return (REVIEW_QUEUE_STATUSES as readonly ApplicationStatus[]).includes(status);
}

/** Where each decision verb takes the application. */
export const REVIEW_DECISION_TARGETS: Record<ReviewDecision, ApplicationStatus> = {
  approve: 'approved',
  reject: 'rejected',
  request_correction: 'needs_correction',
};

export function decisionTarget(decision: ReviewDecision): ApplicationStatus {
  return REVIEW_DECISION_TARGETS[decision];
}

/**
 * The statuses a decision passes through, in order, from where the application is now.
 *
 * Section 3 allows no direct edge from `submitted` to `approved` or to
 * `needs_correction`: an application has to be *under review* before it can be judged. A
 * single click on the review screen therefore walks through `under_review`, and the
 * history table records both steps. Nothing is special-cased here - the path is derived
 * from the same transition table the rest of the system obeys, so relaxing section 3
 * later simplifies this automatically.
 *
 * Returns null when the decision cannot be made from that status at all.
 */
export function decisionPath(
  decision: ReviewDecision,
  from: ApplicationStatus,
): readonly ApplicationStatus[] | null {
  if (!isReviewQueueStatus(from)) return null;

  const target = decisionTarget(decision);
  if (canTransition(from, target)) return [target];

  if (from === 'submitted' && canTransition('submitted', 'under_review')) {
    const rest = decisionPath(decision, 'under_review');
    if (rest) return ['under_review', ...rest];
  }

  return null;
}

/** True when the transition the decision asks for is legal from where the application is. */
export function isDecisionApplicable(decision: ReviewDecision, from: ApplicationStatus): boolean {
  return decisionPath(decision, from) !== null;
}

/**
 * An explanation is mandatory whenever the application leaves the queue without being
 * approved, because the student has to be able to act on it (requirements section 6).
 */
export function decisionRequiresReason(decision: ReviewDecision): boolean {
  return requiresReason(decisionTarget(decision));
}

/** The three things an administrator can judge separately on one application. */
export const REVIEW_ITEM_KEYS = ['photo', 'signature', 'info'] as const;
export type ReviewItemKey = (typeof REVIEW_ITEM_KEYS)[number];

/**
 * How much an administrator can say about a decision.
 *
 * It lives here rather than in the request schema because both ends enforce it: the API
 * refuses a longer remark, and the review screen stops the reviewer at the same number instead
 * of letting them write a paragraph that comes back as a validation failure.
 */
export const MAX_DECISION_REASON_CHARACTERS = 2_000;

export const REVIEW_ITEM_LABELS: Record<ReviewItemKey, string> = {
  photo: 'Photograph',
  signature: 'Signature',
  info: 'Student information',
};

export function isReviewItemKey(value: string): value is ReviewItemKey {
  return (REVIEW_ITEM_KEYS as readonly string[]).includes(value);
}

/** The items a correction request is telling the student to redo. */
export function rejectedItems(
  items: Partial<Record<ReviewItemKey, ReviewStatus>>,
): ReviewItemKey[] {
  return REVIEW_ITEM_KEYS.filter((key) => items[key] === 'rejected');
}
