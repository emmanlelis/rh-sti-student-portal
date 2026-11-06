import type { ReactNode } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';

import type { UserRole } from '@rh-sti/shared';

import { useSession } from '../../features/auth/session';

/**
 * Application chrome: institutional header, role-aware navigation and page container.
 *
 * The layout is deliberately mobile-first (requirements section 24): the nav collapses to a
 * single row that scrolls horizontally instead of needing a hamburger menu.
 *
 * The links offered here are only a courtesy - every one of them is also enforced by the API.
 * A student who types an administrator's URL is sent back to their own application, and the
 * request they would have made was going to be refused anyway.
 */

type NavItem = { readonly to: string; readonly label: string; readonly end?: boolean };

const NAV_BY_ROLE: Record<UserRole, readonly NavItem[]> = {
  student: [{ to: '/application', label: 'My application', end: true }],
  admin: [{ to: '/admin/review', label: 'Review queue' }],
};

export function AppShell({ children }: { children: ReactNode }): ReactNode {
  const { status, user, student, signOut } = useSession();
  const navigate = useNavigate();

  const items =
    status === 'signedIn' && user ? NAV_BY_ROLE[user.role] : [{ to: '/login', label: 'Sign in' }];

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

          <div className="flex flex-col gap-3 sm:items-end">
            <nav
              aria-label="Primary"
              className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 sm:pb-0"
            >
              {items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  className={({ isActive }) =>
                    `${navLinkClass} ${isActive ? navLinkActive : navLinkIdle}`
                  }
                >
                  {item.label}
                </NavLink>
              ))}
            </nav>

            {user ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-brand-100">
                <span className="font-medium text-white">{user.fullName}</span>
                <span>{user.role === 'admin' ? 'Administrator' : 'Student'}</span>
                {student ? <span>{student.studentNumber}</span> : null}
                <button
                  type="button"
                  onClick={() => {
                    void signOut();
                    navigate('/login');
                  }}
                  className="rounded-md border border-white/30 px-2.5 py-1 font-semibold text-white transition-colors hover:bg-white/10"
                >
                  Sign out
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">{children}</main>

      <footer className="border-t border-hairline bg-surface">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-1 px-4 py-4 text-xs text-ink-muted sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <p>RH-STI Student ID Processing System &mdash; Software Engineering project.</p>
          <p>
            Phase 4: sign-in, the student&rsquo;s application form and uploads, and the
            administrator&rsquo;s review queue.
          </p>
        </div>
      </footer>
    </div>
  );
}

const navLinkClass =
  'rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2';
const navLinkActive = 'bg-white text-brand-700';
const navLinkIdle = 'text-brand-100 hover:bg-white/10 hover:text-white';
