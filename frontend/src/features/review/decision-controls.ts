import {
  REVIEW_ITEM_LABELS,
  REVIEW_ITEM_KEYS,
  decisionPath,
  decisionRequiresReason,
  type ApplicationStatus,
  type ReviewDecision,
  type ReviewItemKey,
  type ReviewStatus,
} from '@rh-sti/shared';

import { formatStatusLabel } from '../../lib/status-presentation';

/**
 * The review controls, described once.
 *
 * A decision is a verb, never a target status, and the path the application will take is read
 * from the same shared state machine the API obeys. That is what keeps the button and the
 * history table from telling different stories: an approval made from `submitted` is labelled
 * as the two transitions it will actually record.
 */

export type DecisionControl = {
  readonly decision: ReviewDecision;
  readonly label: string;
  readonly tone: 'success' | 'danger' | 'warning';
  readonly needsReason: boolean;
  /**
   * Whether the request schema also insists that a part is marked rejected. Only a
   * correction: a refusal can be about something none of the three parts is.
   */
  readonly needsRejectedPart: boolean;
};

export const DECISION_CONTROLS: readonly DecisionControl[] = [
  {
    decision: 'approve',
    label: 'Approve',
    tone: 'success',
    needsReason: false,
    needsRejectedPart: false,
  },
  {
    decision: 'request_correction',
    label: 'Send back for corrections',
    tone: 'warning',
    needsReason: true,
    needsRejectedPart: true,
  },
  {
    decision: 'reject',
    label: 'Reject',
    tone: 'danger',
    needsReason: true,
    needsRejectedPart: false,
  },
];

export function decisionNeedsReason(decision: ReviewDecision): boolean {
  return decisionRequiresReason(decision);
}

/**
 * Where this decision will take the application, one status per recorded transition, or null
 * when the state machine does not allow it from where the application stands.
 */
export function describePath(decision: ReviewDecision, from: ApplicationStatus): string | null {
  const path = decisionPath(decision, from);
  if (!path) return null;
  return [from, ...path].map((status) => formatStatusLabel(status)).join(' -> ');
}

export type ReviewItemLabel = { readonly key: ReviewItemKey; readonly label: string };

export const REVIEW_ITEMS: readonly ReviewItemLabel[] = REVIEW_ITEM_KEYS.map((key) => ({
  key,
  label: REVIEW_ITEM_LABELS[key],
}));

export const REVIEW_STATUS_OPTIONS: readonly ReviewStatus[] = ['pending', 'approved', 'rejected'];
