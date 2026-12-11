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
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Link
            to="/login"
            className="inline-flex rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700"
          >
            Sign in
          </Link>
          <Link
            to="/register"
            className="inline-flex rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50"
          >
            Create a student account
          </Link>
        </div>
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
            <p className="font-semibold text-ink">Available in this build</p>
            <p className="mt-1 text-ink-muted">
              Student and administrator sign-in, ID applications with photograph and signature
              uploads, application review, card printing, RFID management, visitor registration and
              campus gate monitoring.
            </p>
          </li>
          <li className="rounded-md bg-surface-muted p-3">
            <p className="font-semibold text-ink">Needs setup</p>
            <p className="mt-1 text-ink-muted">
              PostgreSQL 16, then <code className="text-ink">npm run db:migrate</code> and{' '}
              <code className="text-ink">npm run db:provision-admin</code>, which creates the first
              administrator at a prompted, masked password.
            </p>
          </li>
          <li className="rounded-md bg-surface-muted p-3">
            <p className="font-semibold text-ink">Verification still in progress</p>
            <p className="mt-1 text-ink-muted">
              Some workflows still require end-to-end verification, including physical card
              printing, campus reader reliability and production deployment. This build is currently
              running in a development environment.
            </p>
          </li>
        </ul>
      </section>
    </div>
  );
}
