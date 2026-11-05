import type { ReactNode } from 'react';

import { ApiRequestError, isOfflineError } from '../../lib/api';

/**
 * The three states every data-driven screen has to answer: still loading, the API said no,
 * and the API could not be reached at all.
 */

export function LoadingPanel({ label }: { label: string }): ReactNode {
  return (
    <div
      role="status"
      className="flex items-center gap-3 rounded-lg border border-hairline bg-surface p-5 text-sm text-ink-muted"
    >
      <span
        aria-hidden
        className="size-4 animate-spin rounded-full border-2 border-brand-100 border-t-brand-700"
      />
      {label}
    </div>
  );
}

export function EmptyPanel({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="rounded-lg border border-dashed border-hairline bg-surface p-6 text-sm text-ink-muted">
      {children}
    </div>
  );
}

/**
 * A failure, in the words the server used.
 *
 * The API's own message is the copy: it is written where the rule is enforced, so the screen
 * cannot promise a remedy the backend does not offer. A validation failure adds the field
 * paths for the same reason - "the photograph is required" is more useful than "invalid".
 */
export function ErrorPanel({ error, context }: { error: unknown; context?: string }): ReactNode {
  if (isOfflineError(error)) {
    return (
      <div
        role="alert"
        className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-warning"
      >
        <p className="font-semibold">Cannot reach the server.</p>
        <p className="mt-1">
          Check that the API is running{context ? ` for ${context}` : ''}, then try again.
        </p>
      </div>
    );
  }

  const requestError = error as ApiRequestError;

  return (
    <div
      role="alert"
      className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-danger"
    >
      <p className="font-semibold">{requestError.message}</p>
      {requestError.details.length > 0 ? (
        <ul className="mt-2 list-disc space-y-0.5 pl-5">
          {requestError.details.map((issue) => (
            <li key={`${issue.path}-${issue.message}`}>
              <span className="font-medium">{issue.path}</span>: {issue.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
