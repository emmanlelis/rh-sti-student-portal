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

/**
 * Why the Approve button may not be pressed yet, or null when it may.
 *
 * An approval is one statement about three parts, and the dropdowns start on `pending` - so the
 * button used to be clickable the moment the page opened, and one fast click stamped a judgement on
 * the photograph, the signature and the information that nobody had made yet. Requiring all three to
 * say Approved is what turns the click into a deliberate act instead of a reflex.
 *
 * A part marked Rejected blocks it too, which is the same rule the reviewer would otherwise learn
 * from a refused request: an approval cannot coexist with a part sent back. Note that this is a
 * guard on the click, not a restatement of the API - the route refuses a rejected part and accepts a
 * silent pending one, and this is the half it does not do.
 */
export function approvalBlocker(
  items: Partial<Record<ReviewItemKey, ReviewStatus>>,
): string | null {
  const waiting = REVIEW_ITEMS.filter((item) => items[item.key] !== 'approved').map(
    (item) => item.label,
  );
  if (waiting.length === 0) return null;
  return `Set ${andList(waiting)} to Approved first.`;
}

function andList(labels: readonly string[]): string {
  if (labels.length < 2) return labels.join('');
  return `${labels.slice(0, -1).join(', ')} and ${labels.slice(-1).join('')}`;
}
