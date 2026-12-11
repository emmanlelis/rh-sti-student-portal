import type { ReactNode } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';

import type { UserRole } from '@rh-sti/shared';

import { useSession } from '../../features/auth/session';
import { useBadgeCounts } from '../../features/dashboard/use-dashboard';
import type { WireBadgeCounts, WireBadgeKey } from '../../features/dashboard/types';
import { NotificationBell } from '../student/NotificationBell';
import { NAV_ICONS } from './nav-icons';
import schoolLogoUrl from '../../assets/rh-sti-seal.png';

/**
 * Application chrome: institutional header, role-aware navigation and page container.
 *
 * The layout is deliberately mobile-first (requirements section 24): a nav that will not fit its
 * space scrolls instead of needing a hamburger menu.
 *
 * The administrator's menu is ordered as the office works - approve the account, review the request,
 * print the card, bind the RFID card, hand both over, and only then file the request away - and there
 * are now more sections than a header row can hold. So the admin menu stands as a column at the left
 * of the page and the row gives way to it below the breakpoint, where a phone has no left to spare.
 * A student's four links stay in the header, where they have always been.
 *
 * Five of those sections wear a counter, and a counter is a promise about the list below it: the
 * number comes from `/dashboard/badges`, which asks each section's own read for its `total`. A
 * section with nothing waiting wears nothing, so a quiet menu stays quiet. The student gets no
 * counters - their one piece of news is a card on the shelf, and that arrives as a bell.
 *
 * Since 2026-12-01 each section also wears a glyph, taken from `nav-icons.tsx` by its path: eleven lines of
 * near-identical words asked for something the eye can catch before the reading starts. The signed-out pair
 * has none, because that menu is a door and not a workspace.
 *
 * The links offered here are only a courtesy - every one of them is also enforced by the API.
 * A student who types an administrator's URL is sent back to their own application, and the
 * request they would have made was going to be refused anyway.
 */

type NavItem = {
  readonly to: string;
  readonly label: string;
  readonly end?: boolean;
  /** The count this section wears, when it wears one. */
  readonly badge?: WireBadgeKey;
};

const NAV_BY_ROLE: Record<UserRole, readonly NavItem[]> = {
  student: [
    { to: '/id-application', label: 'ID Application', end: true },
    { to: '/profile', label: 'Profile', end: true },
    { to: '/requests', label: 'My Requests', end: true },
    { to: '/campus-log', label: 'Campus log', end: true },
  ],
  admin: [
    { to: '/admin', label: 'Dashboard', end: true },
    { to: '/admin/accounts', label: 'Account management', badge: 'accounts' },
    { to: '/admin/review', label: 'ID applications', badge: 'applications' },
    { to: '/admin/print-id', label: 'Print ID', badge: 'printing' },
    { to: '/admin/rfid', label: 'RFID cards', badge: 'tagging' },
    { to: '/admin/for-release', label: 'ID for release', badge: 'release' },
    { to: '/admin/released', label: 'Released IDs' },
    { to: '/admin/campus-monitor', label: 'Campus monitoring', end: true },
    { to: '/admin/visitors', label: 'Visitor book', end: true },
    { to: '/admin/admins', label: 'Admin accounts', end: true },
    { to: '/admin/recently-deleted', label: 'Recently Deleted' },
  ],
};

const SIGNED_OUT_NAV: readonly NavItem[] = [
  { to: '/login', label: 'Sign in' },
  { to: '/register', label: 'Sign up' },
];

export function AppShell({ children }: { children: ReactNode }): ReactNode {
  const { status, user, student, signOut } = useSession();
  const navigate = useNavigate();

  const items = status === 'signedIn' && user ? NAV_BY_ROLE[user.role] : SIGNED_OUT_NAV;
  const rail = status === 'signedIn' && user?.role === 'admin';
  const isStudent = status === 'signedIn' && user?.role === 'student';
  const { data: counts } = useBadgeCounts(rail);

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-hairline bg-brand-700 text-white">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex items-center gap-3">
            <img
              src={schoolLogoUrl}
              alt="RH-STI logo"
              className="size-11 shrink-0 object-contain"
            />
            <div>
              <p className="text-base leading-tight font-semibold sm:text-lg">RH-STI</p>
              <p className="text-xs leading-tight text-brand-100 sm:text-sm">
                Student ID Processing System
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-3 sm:items-end">
            {rail ? null : (
              <nav
                aria-label="Primary"
                className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 sm:pb-0"
              >
                <NavLinks items={items} variant="row" counts={counts} />
              </nav>
            )}

            {user ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-brand-100">
                {isStudent ? <NotificationBell /> : null}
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

      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-5 px-4 py-6 sm:px-6 sm:py-8 md:flex-row md:gap-8">
        {rail ? (
          <aside className="md:sticky md:top-8 md:w-52 md:shrink-0 md:self-start">
            <nav
              aria-label="Primary"
              className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 md:mx-0 md:flex-col md:items-stretch md:gap-0.5 md:overflow-x-visible md:px-0 md:pb-0"
            >
              <NavLinks items={items} variant="rail" counts={counts} />
            </nav>
          </aside>
        ) : null}

        <main className="w-full min-w-0 flex-1">{children}</main>
      </div>

      <footer className="border-t border-hairline bg-surface">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-1 px-4 py-4 text-xs text-ink-muted sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <p>RH-STI Student ID Processing System &mdash; Software Engineering project.</p>
          <p>
            ID applications and review, card printing and release, the RFID register, the visitor
            book and campus monitoring.
          </p>
        </div>
      </footer>
    </div>
  );
}

/**
 * The same links, drawn either as a header row or as the administrator's left-hand column.
 *
 * Each section that has a glyph in `nav-icons.tsx` wears it ahead of its words, in both shapes, on the
 * existing `gap-2` - so a row grows by 24px a link and the column's label starts 24px further in.
 */
function NavLinks({
  items,
  variant,
  counts,
}: {
  items: readonly NavItem[];
  variant: 'row' | 'rail';
  counts?: WireBadgeCounts;
}): ReactNode {
  const style = LINK_STYLES[variant];

  return (
    <>
      {items.map((item) => {
        const Glyph = NAV_ICONS[item.to];

        return (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            className={({ isActive }) => `${style.base} ${isActive ? style.active : style.idle}`}
          >
            {Glyph ? <Glyph /> : null}
            <span>{item.label}</span>
            {item.badge ? <WaitingCount count={counts?.[item.badge]} /> : null}
          </NavLink>
        );
      })}
    </>
  );
}

/**
 * One section's queue, as a number rather than a dot, because "3" tells the office whether to sit
 * down now or finish the card in hand.
 *
 * Zero renders nothing: an empty menu is the calm state, not a screen of zeroes. Nothing here is a
 * claim of precision - the read is polled, and a card released while the page sat open is reflected
 * on the next tick, the same way every other list in the office behaves.
 */
function WaitingCount({ count }: { count?: number }): ReactNode {
  if (!count || count < 1) return null;

  return (
    <span
      className="ml-auto inline-flex min-w-5 justify-center rounded-full bg-red-600 px-1.5 py-0.5 text-xs font-bold tabular-nums text-white"
      aria-hidden
    >
      {count}
    </span>
  );
}

const LINK_STYLES = {
  // On the brand-dark header.
  row: {
    base: 'flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2',
    active: 'bg-white text-brand-700',
    idle: 'text-brand-100 hover:bg-white/10 hover:text-white',
  },
  // On the page background, where a whole section list stands instead of a single row.
  rail: {
    base: 'flex items-center gap-2 rounded-md border border-transparent px-3 py-2 text-left text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2 md:whitespace-normal',
    active: 'bg-brand-700 text-white',
    idle: 'text-ink-muted hover:bg-white hover:text-brand-700',
  },
} as const;
