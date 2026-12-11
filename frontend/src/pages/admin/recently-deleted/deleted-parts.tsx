import type { ReactNode } from 'react';

/**
 * The one shape the three Recently Deleted lists share.
 *
 * The section is three ledgers, not one: a request the office can bring back, an account it can bring
 * back until it erases them, and a piece of plastic that left service. What each row says, and what it
 * may be asked to do, belongs to the panel that reads that table. What is identical is the way a bounded
 * list is stepped through, so that lives here once - the same skin the RFID panels use, so a page
 * control does not change appearance between two tabs of one section.
 */

/**
 * A list that runs out of room, page by page.
 *
 * The total is the server's count of the whole ledger, not the rows on this page - which is the
 * difference between "3 stored" and "3 on this screen" when the office is asked how much was destroyed.
 */
export function Pager({
  label,
  page,
  totalPages,
  total,
  noun,
  onPage,
}: {
  readonly label: string;
  readonly page: number;
  readonly totalPages: number;
  readonly total: number;
  readonly noun: string;
  readonly onPage: (page: number) => void;
}): ReactNode {
  return (
    <nav aria-label={label} className="flex items-center justify-between gap-3 text-sm">
      <button
        type="button"
        disabled={page <= 1}
        onClick={() => onPage(page - 1)}
        className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
      >
        Previous
      </button>
      <p className="text-ink-muted">
        Page {page} of {totalPages} &middot; {total} {noun}
      </p>
      <button
        type="button"
        disabled={page >= totalPages}
        onClick={() => onPage(page + 1)}
        className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
      >
        Next
      </button>
    </nav>
  );
}

/**
 * Who ordered the act, said once.
 *
 * All three lists record an administrator behind a timestamp, and all three can lose that name: the
 * ledger columns point at a login that may since have been deleted, and the reads join them with a
 * LEFT join so the row survives its author. An empty name is not a row to hide - it is a deletion
 * nobody is claimed for, which is the sentence the office needs to see rather than a blank.
 */
export function OrderedBy({
  verb,
  at,
  by,
}: {
  readonly verb: string;
  readonly at: string;
  readonly by: string | null;
}): ReactNode {
  return (
    <p className="mt-0.5 text-xs text-ink-muted">
      {verb} {at}
      {by ? ` by ${by}` : ' · the office account behind it is no longer on file'}
    </p>
  );
}
