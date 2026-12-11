import type { ComponentType, ReactNode } from 'react';

/**
 * The glyphs the navigation lists wear.
 *
 * One rule holds the set together: every glyph is a 16px square drawn with a 1.5px stroke, no fill, and
 * round caps - which is the weight the rest of the chrome already uses for its borders, so a menu does not
 * arrive heavier than the panels beside it. Because they are authored here rather than installed, the stroke
 * is a number somebody chose and not a default somebody inherited, and a fresh clone needs no package to
 * render the office's menu.
 *
 * `stroke` is `currentColor`, so a glyph takes the colour of the link it stands in front of: white on the
 * brand-dark header and on the active section, muted grey on everything idle. Nothing about the two states
 * needs a rule of its own. Each glyph is `aria-hidden`, because the label that follows it is what a screen
 * reader reads - a second name for the same link would only make the menu longer.
 */

const GLYPH = {
  width: 16,
  height: 16,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  className: 'shrink-0',
} as const;

function Glyph({ children }: { children: ReactNode }): ReactNode {
  return <svg {...GLYPH}>{children}</svg>;
}

export function NavDashboard(): ReactNode {
  return (
    <Glyph>
      <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1" />
      <rect x="9" y="2.2" width="4.8" height="4.8" rx="1" />
      <rect x="2.2" y="9" width="4.8" height="4.8" rx="1" />
      <rect x="9" y="9" width="4.8" height="4.8" rx="1" />
    </Glyph>
  );
}

/** The person, and the verdict their account carries. */
export function NavAccountVerified(): ReactNode {
  return (
    <Glyph>
      <circle cx="5.9" cy="5.2" r="2.7" />
      <path d="M2.3 13.5c0-2.3 1.6-3.8 3.6-3.8s3.6 1.5 3.6 3.8" />
      <path d="m10.6 5.4 1.5 1.5 2.6-2.8" />
    </Glyph>
  );
}

/** A filed page, corner folded, with the two lines of what it says. */
export function NavApplications(): ReactNode {
  return (
    <Glyph>
      <path d="M11.4 12.4V4a1.6 1.6 0 0 0-1.6-1.6H4.4A1.6 1.6 0 0 0 2.8 4v8a1.6 1.6 0 0 0 1.6 1.6h5.4" />
      <path d="M8.4 2.4v3.2h3.2" />
      <path d="M5.2 9h4M5.2 11.4h3" />
    </Glyph>
  );
}

export function NavPrinter(): ReactNode {
  return (
    <Glyph>
      <path d="M4.8 8.2V3.5h6.4v4.7" />
      <path d="M2.4 8.2h11.2a1.4 1.4 0 0 1 1.4 1.4v3.2H1v-3.2a1.4 1.4 0 0 1 1.4-1.4Z" />
      <path d="M4.4 10.6h2" />
    </Glyph>
  );
}

/** Plastic, and the two arcs that mean it is read without touching anything. */
export function NavRfidCard(): ReactNode {
  return (
    <Glyph>
      <rect x="1.8" y="5" width="9.4" height="7" rx="1.4" />
      <path d="M12.8 6.4a4.2 4.2 0 0 1 0 4.2" />
      <path d="M14.3 4.8a6.6 6.6 0 0 1 0 7.4" />
    </Glyph>
  );
}

/** The card lifting out of the tray, which is what a hand-over is. */
export function NavHandover(): ReactNode {
  return (
    <Glyph>
      <path d="M2.4 10.4v1.8a1.4 1.4 0 0 0 1.4 1.4h8.4a1.4 1.4 0 0 0 1.4-1.4v-1.8" />
      <path d="M8 2.4v7.2" />
      <path d="m5.3 6.1 2.7-2.7 2.7 2.7" />
    </Glyph>
  );
}

export function NavReleased(): ReactNode {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="5.7" />
      <path d="m5.5 8.2 1.7 1.7 3.3-3.7" />
    </Glyph>
  );
}

export function NavGate(): ReactNode {
  return (
    <Glyph>
      <path d="M3.2 13.4V8.6a4.8 4.8 0 0 1 9.6 0v4.8" />
      <path d="M1.7 13.4h12.6" />
      <path d="M8 13.4V9.6" />
    </Glyph>
  );
}

export function NavVisitorBook(): ReactNode {
  return (
    <Glyph>
      <path d="M8 5.9C6.9 4.8 5.2 4.2 3.4 4.2H2.6v8.2h.8c1.8 0 3.5.6 4.6 1.7Z" />
      <path d="M8 5.9c1.1-1.1 2.8-1.7 4.6-1.7h.8v8.2h-.8c-1.8 0-3.5.6-4.6 1.7Z" />
    </Glyph>
  );
}

/** The shield is the office's own credential; the keyhole is what it unlocks. */
export function NavAdminShield(): ReactNode {
  return (
    <Glyph>
      <path d="M8 2.3 12.6 4v4.2c0 2.9-1.8 4.8-4.6 5.7-2.8-.9-4.6-2.8-4.6-5.7V4Z" />
      <circle cx="8" cy="7.3" r="1.1" />
      <path d="M8 8.4v2.1" />
    </Glyph>
  );
}

export function NavTrash(): ReactNode {
  return (
    <Glyph>
      <path d="M2.8 4.9h10.4" />
      <path d="M6.3 4.9V3.3h3.4v1.6" />
      <path d="m4.3 4.9.6 8a1.5 1.5 0 0 0 1.5 1.4h3.2a1.5 1.5 0 0 0 1.5-1.4l.6-8" />
    </Glyph>
  );
}

/** A page with a plus: the thing a student opens to ask for a card they do not have. */
export function NavNewApplication(): ReactNode {
  return (
    <Glyph>
      <path d="M8.6 2.6H4.7a1.8 1.8 0 0 0-1.8 1.8v7.2a1.8 1.8 0 0 0 1.8 1.8h3.9a1.8 1.8 0 0 0 1.8-1.8V9.4" />
      <path d="M13.2 5.6v4.4M11 7.8h4.4" />
    </Glyph>
  );
}

export function NavProfile(): ReactNode {
  return (
    <Glyph>
      <circle cx="8" cy="5.3" r="2.7" />
      <path d="M3.4 13.6c0-2.6 2-4.3 4.6-4.3s4.6 1.7 4.6 4.3" />
    </Glyph>
  );
}

export function NavRequests(): ReactNode {
  return (
    <Glyph>
      <circle cx="3.5" cy="4.3" r="1.1" />
      <circle cx="3.5" cy="8" r="1.1" />
      <circle cx="3.5" cy="11.7" r="1.1" />
      <path d="M6.7 4.3h6.8M6.7 8h6.8M6.7 11.7h6.8" />
    </Glyph>
  );
}

/** The clock, read as history rather than as the time. */
export function NavCampusLog(): ReactNode {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="5.7" />
      <path d="M8 4.6v3.7l2.5 1.5" />
    </Glyph>
  );
}

/**
 * Which glyph each section wears, keyed by the path it goes to.
 *
 * A key beside each menu entry would have been the obvious shape, and it is the wrong one here: the eleven
 * lines the administrator's menu is made of are quoted verbatim by ten test files, one of them down to its
 * closing brace, so giving a section a glyph would mean rewriting every one of them to say the same thing.
 * Keyed on the path, the entry stays exactly as it was and the pair lives with the drawings.
 *
 * The list is complete by test rather than by habit - `nav-icons.test.ts` asks every section the shell offers
 * whether it has a glyph, and asks the signed-out pair for none, since the owner's ruling was the two menus
 * a person signs in to, not the door they sign in through.
 */
export const NAV_ICONS: Record<string, ComponentType> = {
  '/admin': NavDashboard,
  '/admin/accounts': NavAccountVerified,
  '/admin/review': NavApplications,
  '/admin/print-id': NavPrinter,
  '/admin/rfid': NavRfidCard,
  '/admin/for-release': NavHandover,
  '/admin/released': NavReleased,
  '/admin/campus-monitor': NavGate,
  '/admin/visitors': NavVisitorBook,
  '/admin/admins': NavAdminShield,
  '/admin/recently-deleted': NavTrash,
  '/id-application': NavNewApplication,
  '/profile': NavProfile,
  '/requests': NavRequests,
  '/campus-log': NavCampusLog,
};
