import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { useCardNotices } from '../../features/notifications/use-card-notices';

/**
 * The student's bell, in the corner of every page they can reach.
 *
 * It is a restatement of one fact - a card of theirs is on the office's shelf - and it holds nothing
 * of its own: no list to work through, no "mark as read". The count is the number of waiting cards
 * and it falls to zero on its own when the last card is handed over, which is why a student who
 * ignores it is reminded rather than silenced.
 *
 * The panel is deliberately short. Every line is the same sentence about a different card, and the
 * one thing a student does next is walk to the office with their ID number in hand, so the number is
 * in the text and the panel links to the screen that carries the card's history.
 */
export function NotificationBell(): ReactNode {
  const { notices } = useCardNotices(true);
  const [open, setOpen] = useState(false);
  const waiting = notices.length;

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((shown) => !shown)}
        aria-expanded={open}
        aria-label={waiting > 0 ? `Notifications: ${waiting} card waiting` : 'Notifications'}
        className="relative inline-flex size-8 items-center justify-center rounded-md border border-white/30 text-white transition-colors hover:bg-white/10"
      >
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          className="size-4"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {waiting > 0 ? (
          <span
            aria-hidden
            className="absolute -right-1.5 -top-1.5 inline-flex min-w-4.5 justify-center rounded-full bg-red-600 px-1 text-[10px] font-bold tabular-nums text-white"
          >
            {waiting}
          </span>
        ) : null}
      </button>

      {open ? (
        <div className="absolute right-0 top-10 z-20 w-72 rounded-lg border border-hairline bg-surface p-3 text-ink shadow-lg">
          {waiting === 0 ? (
            <p className="text-sm text-ink-muted">Nothing is waiting for you right now.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {notices.map((notice) => (
                <li key={notice.recordId} className="text-sm">
                  <p>{notice.text}</p>
                  <Link
                    to="/requests"
                    onClick={() => setOpen(false)}
                    className="mt-0.5 inline-block text-xs font-semibold text-brand-600 underline-offset-2 hover:underline"
                  >
                    View my requests
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
