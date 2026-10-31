import { APPLICATION_PROGRESS_STEPS } from '@rh-sti/shared';
import type { ReactNode } from 'react';

import { SystemStatusCard } from '../features/system-status/SystemStatusCard';

/**
 * Landing page for the scaffold.
 *
 * The progress strip renders APPLICATION_PROGRESS_STEPS straight from
 * @rh-sti/shared, so it doubles as proof that the shared workflow contract resolves
 * in the browser. The statuses become real data in Phase 3.
 */
export function WelcomePage(): ReactNode {
  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="intro-heading" className="max-w-2xl">
        <h1
          id="intro-heading"
          className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
        >
          Student ID Processing System
        </h1>
        <p className="mt-2 text-sm text-ink-muted sm:text-base">
          Online ID applications, administrator verification, printing and RFID card management for
          RH-STI students.
        </p>
      </section>

      <SystemStatusCard />

      <section
        aria-labelledby="workflow-heading"
        className="rounded-lg border border-hairline bg-surface p-5 shadow-xs"
      >
        <h2 id="workflow-heading" className="text-base font-semibold text-ink">
          Application workflow
        </h2>
        <p className="mt-1 text-sm text-ink-muted">
          The status track a submitted application moves through, in order.
        </p>
        <ol className="mt-4 flex flex-wrap items-center gap-2">
          {APPLICATION_PROGRESS_STEPS.map((status, index) => (
            <li key={status} className="flex items-center gap-2">
              <span className="rounded-full border border-brand-100 bg-brand-50 px-3 py-1 text-xs font-medium text-brand-700">
                {formatStatusLabel(status)}
              </span>
              {index < APPLICATION_PROGRESS_STEPS.length - 1 ? (
                <span aria-hidden className="text-ink-muted">
                  &rarr;
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      </section>

      <section
        aria-labelledby="next-heading"
        className="rounded-lg border border-hairline bg-surface p-5 shadow-xs"
      >
        <h2 id="next-heading" className="text-base font-semibold text-ink">
          Current state
        </h2>
        <ul className="mt-3 grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          <li className="rounded-md bg-surface-muted p-3">
            <p className="font-semibold text-ink">Working</p>
            <p className="mt-1 text-ink-muted">
              Monorepo, shared contracts, API probes, responsive shell.
            </p>
          </li>
          <li className="rounded-md bg-surface-muted p-3">
            <p className="font-semibold text-ink">Needs setup</p>
            <p className="mt-1 text-ink-muted">
              PostgreSQL 16 local install, then <code className="text-ink">npm run db:migrate</code>
              .
            </p>
          </li>
          <li className="rounded-md bg-surface-muted p-3">
            <p className="font-semibold text-ink">Phase 1 next</p>
            <p className="mt-1 text-ink-muted">
              Accounts, password hashing, roles, student verification.
            </p>
          </li>
        </ul>
      </section>
    </div>
  );
}

function formatStatusLabel(status: string): string {
  return status
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
