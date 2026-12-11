import { useState } from 'react';
import type { ReactNode } from 'react';

import { ErrorPanel } from './feedback';

/**
 * A button the office has to press twice.
 *
 * The first press is a question that names the subject, because the row it sits beside is one of
 * twenty and a click on the wrong one is not discovered until somebody else cannot find their
 * request. The second press is the only one that sends anything.
 *
 * A refusal stays inside the open panel and leaves it armed: the server's sentence is usually the
 * reason to change one's mind, and a panel that snapped shut would hide it.
 */
export function TwoStepButton({
  question,
  actionLabel,
  confirmLabel,
  pendingLabel,
  isPending,
  error,
  danger = false,
  onConfirm,
  onCancel,
}: {
  readonly question: string;
  readonly actionLabel: string;
  readonly confirmLabel: string;
  readonly pendingLabel: string;
  readonly isPending: boolean;
  readonly error: unknown;
  readonly danger?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel?: () => void;
}): ReactNode {
  const [armed, setArmed] = useState(false);

  function close(): void {
    setArmed(false);
    onCancel?.();
  }

  if (!armed) {
    return (
      <button
        type="button"
        onClick={() => setArmed(true)}
        className={`rounded-md border px-3 py-1.5 text-sm font-semibold transition-colors ${
          danger
            ? 'border-danger/40 text-danger hover:bg-red-50'
            : 'border-hairline text-ink hover:bg-brand-50'
        }`}
      >
        {actionLabel}
      </button>
    );
  }

  return (
    <div className="flex w-full max-w-sm flex-col items-start gap-2">
      <p className="text-xs text-ink">{question}</p>

      {error ? <ErrorPanel error={error} context="the request" /> : null}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={isPending}
          onClick={onConfirm}
          className={`rounded-md border px-3 py-1.5 text-sm font-semibold text-white transition-colors disabled:opacity-50 ${
            danger
              ? 'border-danger bg-danger hover:bg-red-700'
              : 'border-brand-600 bg-brand-600 hover:bg-brand-700'
          }`}
        >
          {isPending ? pendingLabel : confirmLabel}
        </button>
        <button
          type="button"
          onClick={close}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
