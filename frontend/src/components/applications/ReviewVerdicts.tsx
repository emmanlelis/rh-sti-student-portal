import type { ReactNode } from 'react';

import { REVIEW_ITEM_KEYS, REVIEW_ITEM_LABELS } from '@rh-sti/shared';
import type { ReviewItemKey, ReviewStatus } from '@rh-sti/shared';

import { formatStatusLabel, reviewTone } from '../../lib/status-presentation';
import { StatusBadge } from '../ui/StatusBadge';

/**
 * The three verdicts as the API recorded them.
 *
 * Both the student's page and the administrator's page show this, because the verdicts live on
 * the application - not on the stored document, whose own review column is never touched by a
 * decision. Reading it instead would show a photograph as both rejected and pending.
 */
export function ReviewVerdicts({
  review,
  heading = 'Review of each part',
}: {
  review: Record<ReviewItemKey, ReviewStatus>;
  heading?: string;
}): ReactNode {
  return (
    <div>
      <h3 className="text-sm font-semibold text-ink">{heading}</h3>
      <ul className="mt-1">
        {REVIEW_ITEM_KEYS.map((key) => (
          <li
            key={key}
            className="flex items-center justify-between gap-3 border-b border-hairline py-2 last:border-b-0"
          >
            <span className="text-sm text-ink">{REVIEW_ITEM_LABELS[key]}</span>
            <StatusBadge
              tone={reviewTone(review[key])}
              label={formatStatusLabel(review[key])}
              srPrefix="Review"
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
