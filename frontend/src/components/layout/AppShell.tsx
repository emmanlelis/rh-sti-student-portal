import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';

/**
 * Application chrome: institutional header, navigation and page container.
 *
 * The layout is deliberately mobile-first (requirements section 24): the nav collapses
 * to a single row that scrolls horizontally instead of needing a hamburger menu, which
 * the student screens in Phase 3 will not need either.
 */
export function AppShell({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-hairline bg-brand-700 text-white">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex items-center gap-3">
            <span
              aria-hidden
              className="grid size-11 shrink-0 place-items-center rounded-md bg-white/10 text-sm font-bold tracking-widest"
            >
              ID
            </span>
            <div>
              <p className="text-base leading-tight font-semibold sm:text-lg">RH-STI</p>
              <p className="text-xs leading-tight text-brand-100 sm:text-sm">
                Student ID Processing System
              </p>
            </div>
          </div>

          <nav aria-label="Primary" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 sm:pb-0">
            <NavLink to="/" end className={navLinkClass}>
              Overview
            </NavLink>
          </nav>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">{children}</main>

      <footer className="border-t border-hairline bg-surface">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-1 px-4 py-4 text-xs text-ink-muted sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <p>RH-STI Student ID Processing System &mdash; Software Engineering project.</p>
          <p>Phase 0 scaffold: authentication and student records arrive in Phase 1.</p>
        </div>
      </footer>
    </div>
  );
}

function navLinkClass({ isActive }: { isActive: boolean }): string {
  const base =
    'rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2';
  return isActive
    ? `${base} bg-white text-brand-700`
    : `${base} text-brand-100 hover:bg-white/10 hover:text-white`;
}
