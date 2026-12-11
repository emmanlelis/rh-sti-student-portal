import type { ReactNode } from 'react';

import { ErrorPanel } from '../../../components/ui/feedback';
import type { RfidAssignmentAction, RfidCardAction } from '../../../features/rfid/rfid-actions';

/**
 * The three shapes every RFID panel draws with.
 *
 * The section bar splits the register into four screens, but a screen still needs a page control, a
 * confirmation panel that says what the click does before it does it, and one button skin so that a
 * `Void` row and a `Replace` row of a different screen cannot disagree about what danger looks like.
 * Those three are shared; everything that decides *which* moves a row offers stays with the panel that
 * reads it.
 */

/** The five writes a card row can arm, and the two an assignment row can. */
export type RfidAction = RfidCardAction | RfidAssignmentAction;

/**
 * The panel that arms a write.
 *
 * Each of the card buttons opens this before anything is sent, because the status on the list is a
 * read that may already be stale and the office should read the consequence in its own words before
 * agreeing to it. The mutation's pending flag and error are passed in rather than looked up: the same
 * panel stands under a card row and under an assignment row.
 */
export function ConfirmPanel({
  title,
  action,
  pending,
  error,
  onConfirm,
  onCancel,
}: {
  readonly title: string;
  readonly action: RfidAction;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  return (
    <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3">
      <p className="text-sm text-ink">
        <span className="font-semibold">{title}</span> {action.consequence}
      </p>

      {error ? (
        <div className="mt-2">
          <ErrorPanel error={error} context="this write" />
        </div>
      ) : null}

      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={onConfirm}
          className={actionButton(action.tone)}
        >
          {pending ? 'Working…' : `Confirm ${action.label.toLowerCase()}`}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * A list that runs out of room, page by page.
 *
 * The register is nearly two thousand rows of plastic, so every panel that lists one of its shelves
 * carries this under its own bounded frame. The total is the server's, not the rows on the page.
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

/** One button skin for the four tones the lifecycle vocabulary uses. */
export function actionButton(tone: RfidAction['tone']): string {
  const colours =
    tone === 'success'
      ? 'border-emerald-300 text-success hover:bg-emerald-50'
      : tone === 'danger'
        ? 'border-red-300 text-danger hover:bg-red-50'
        : tone === 'warning'
          ? 'border-amber-300 text-warning hover:bg-amber-50'
          : 'border-hairline text-ink hover:bg-brand-50';

  return `rounded-md border bg-surface px-3 py-1.5 text-sm font-semibold transition-colors disabled:opacity-50 ${colours}`;
}
