import type { ReactNode } from 'react';

import type { WireHistoryEntry } from '../../features/applications/types';
import { formatDateTime, formatStatusLabel } from '../../lib/status-presentation';

/**
 * Every recorded transition of one application, oldest first.
 *
 * This is the audit trail made readable (requirements sections 6 and 17). Each row is a step
 * the backend actually wrote, so an approval that passed through `under_review` shows both
 * entries rather than one convenient jump - which is also why the timestamps differ by a
 * millisecond instead of colliding.
 *
 * There is no administrator identity in these rows and none is reconstructed here.
 */
export function StatusTimeline({ history }: { history: readonly WireHistoryEntry[] }): ReactNode {
  if (history.length === 0) {
    return (
      <p className="text-sm text-ink-muted">
        This application has not changed status yet, so there is nothing to show.
      </p>
    );
  }

  return (
    <ol className="flex flex-col gap-3">
      {history.map((entry, index) => (
        <li key={entry.id} className="relative flex gap-3 ps-1">
          <span aria-hidden className="mt-1.5 flex flex-col items-center">
            <span className="size-2.5 rounded-full bg-brand-500" />
            {index < history.length - 1 ? <span className="w-px flex-1 bg-hairline" /> : null}
          </span>

          <div className="flex-1 pb-1">
            <p className="text-sm font-medium text-ink">
              {formatStatusLabel(entry.toStatus)}
              {entry.fromStatus !== entry.toStatus ? (
                <span className="text-ink-muted">
                  {' '}
                  &larr; {formatStatusLabel(entry.fromStatus)}
                </span>
              ) : null}
            </p>
            <p className="mt-0.5 text-xs text-ink-muted">
              {formatDateTime(entry.occurredAt)} &middot; by{' '}
              {formatStatusLabel(entry.changedByRole)}
            </p>
            {entry.reason ? (
              <p className="mt-1 rounded-md bg-surface-muted p-2 text-sm text-ink">
                {entry.reason}
              </p>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
