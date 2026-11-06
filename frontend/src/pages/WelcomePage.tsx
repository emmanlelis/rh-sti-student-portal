import { APPLICATION_PROGRESS_STEPS } from '@rh-sti/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { SystemStatusCard } from '../features/system-status/SystemStatusCard';
import { formatStatusLabel } from '../lib/status-presentation';

/**
 * Landing page for a signed-out visitor.
 *
 * The progress strip renders APPLICATION_PROGRESS_STEPS straight from
 * @rh-sti/shared, so it doubles as proof that the shared workflow contract resolves in the
 * browser. Once there is a session the root path stops coming here at all and goes to the
 * screen the signed-in role works from.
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
        <Link
          to="/login"
          className="mt-4 inline-flex rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700"
        >
          Sign in
        </Link>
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
        aria-labelledby="state-heading"
        className="rounded-lg border border-hairline bg-surface p-5 shadow-xs"
      >
        <h2 id="state-heading" className="text-base font-semibold text-ink">
          What this build does
        </h2>
        <ul className="mt-3 grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          <li className="rounded-md bg-surface-muted p-3">
            <p className="font-semibold text-ink">Working</p>
            <p className="mt-1 text-ink-muted">
              Sign-in for students and administrators, the application form with photograph and
              signature uploads, the review queue with a verdict per part of an application, and the
              status history behind every decision.
            </p>
          </li>
          <li className="rounded-md bg-surface-muted p-3">
            <p className="font-semibold text-ink">Needs setup</p>
            <p className="mt-1 text-ink-muted">
              PostgreSQL 16, then <code className="text-ink">npm run db:migrate</code> and{' '}
              <code className="text-ink">npm run db:create-admin</code>.
            </p>
          </li>
          <li className="rounded-md bg-surface-muted p-3">
            <p className="font-semibold text-ink">Not built yet</p>
            <p className="mt-1 text-ink-muted">
              RFID assignment, card printing and replacement requests - so no physical ID exists at
              the end of this build.
            </p>
          </li>
        </ul>
      </section>
    </div>
  );
}
