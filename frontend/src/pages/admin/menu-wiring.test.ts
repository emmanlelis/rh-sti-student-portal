import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The administrator's menu, section by section, in the order the office works.
 *
 * Every one of these sections used to be scaffolding: a path, a guard and a screen that said the work was
 * not done. That was the risk this file was written for - an empty page in a finished-looking shell reads
 * as a feature the office can rely on - and the risk has not gone away now that the last section is
 * built, it has just changed shape. So each section is still checked for the same three things: it is
 * reachable from the menu, it is reachable only for an administrator, and what it prints about itself is
 * true.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const APP = sourceOf('../../App.tsx');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');

/** The office's flow, as the user of the system wrote it out. */
const SECTIONS = [
  '/admin',
  '/admin/accounts',
  '/admin/review',
  '/admin/print-id',
  '/admin/rfid',
  '/admin/for-release',
  '/admin/released',
  '/admin/campus-monitor',
  '/admin/visitors',
  '/admin/admins',
  '/admin/recently-deleted',
] as const;

/**
 * Sections built as routes + apologies, so an unbuilt one is never invisible.
 *
 * `/admin/admins` was the last entry here and opened on 2026-11-24 as the office's credential screen, so
 * the list is empty for the first time. It stays rather than being deleted: a future section scaffolded
 * the same way belongs here, and the cases below only bite if there is something to point at.
 */
const PLACEHOLDERS: readonly (readonly [string, string, string])[] = [];

function adminNav(): string {
  const start = SHELL.indexOf('admin: [');
  return SHELL.slice(start, SHELL.indexOf('],', start));
}

describe('the administrator menu follows the process flow', () => {
  it('offers every section, in order', () => {
    const nav = adminNav();
    let previous = -1;

    for (const path of SECTIONS) {
      const at = nav.indexOf(`to: '${path}'`);
      expect(at, `${path} is missing from the menu`).toBeGreaterThan(-1);
      expect(at, `${path} is out of order`).toBeGreaterThan(previous);
      previous = at;
    }
  });

  it('offers the card worklist nowhere, because the desk absorbed it on 2026-11-24', () => {
    // Ruled by the owner: with Released IDs holding the closed cards, the section had nothing left that
    // the print desk does not do better. The name is gone from the menu; the route below still answers.
    expect(adminNav()).not.toContain('/admin/id-requests');
    expect(SHELL).not.toContain('ID requests');
  });

  it('still answers the old path, sent on to the desk', () => {
    // The office bookmarks what it uses, and a demo that lands on a blank page reads as a broken app.
    // The guard stays in front of the redirect, so a student typing the old URL is refused exactly
    // as they were before, rather than being walked up to an administrator's screen.
    expect(APP).toMatch(
      new RegExp(
        `path="/admin/id-requests"[\\s\\S]{0,120}<ProtectedRoute role="admin">\\s*<Navigate to="/admin/print-id" replace`,
        'u',
      ),
    );
  });

  it('offers no admin path to a student', () => {
    const start = SHELL.indexOf('student: [');
    const studentNav = SHELL.slice(start, SHELL.indexOf('],', start));

    for (const path of SECTIONS) {
      expect(studentNav).not.toContain(path);
    }
  });
});

describe('the menu where it fits', () => {
  it('stands as a left column for an administrator, beside the work', () => {
    // The column is offered to exactly one role, and the guard is the whole claim: a student whose
    // links fit the header keep the header.
    expect(SHELL).toContain("const rail = status === 'signedIn' && user?.role === 'admin'");
    expect(SHELL).toContain('<aside');
    expect(SHELL).toContain('variant="rail"');
    expect(SHELL.indexOf('<aside')).toBeLessThan(SHELL.indexOf('<main'));
  });

  it('shows one menu, never both', () => {
    // The header row and the column are two renderings of the same list, each behind the same flag
    // read the other way. Anything else would give the office two menus to disagree with each other.
    expect(SHELL).toContain('{rail ? null : (');
    expect(SHELL).toContain('{rail ? (');
    expect(SHELL.split('aria-label="Primary"').length - 1).toBe(2);
  });

  it('still scrolls rather than needing a hamburger, and still gives the page its width', () => {
    const aside = SHELL.slice(SHELL.indexOf('<aside'), SHELL.indexOf('</aside>'));

    // Below the breakpoint the column lies back down into a row that scrolls; at it, the page beside
    // a fixed column has to be allowed to shrink, or the print desk pushes the menu off the screen.
    expect(aside).toContain('overflow-x-auto');
    expect(aside).toContain('md:flex-col');
    expect(SHELL).toContain('w-full min-w-0 flex-1');
  });

  it('draws the links once, whatever shape the menu takes', () => {
    expect(SHELL.split('<NavLinks').length - 1).toBe(2);
    expect(SHELL).toContain('NAV_BY_ROLE[user.role]');
  });
});

describe('the name the office is given', () => {
  /** Whitespace folded, so the claim is about the words and not about how they are wrapped. */
  const QUEUE = sourceOf('./ReviewQueuePage.tsx').replace(/\s+/g, ' ');
  const DETAIL = sourceOf('./ReviewDetailPage.tsx').replace(/\s+/g, ' ');

  it('calls the section ID applications, in the menu and on the screen itself', () => {
    expect(SHELL).toContain("{ to: '/admin/review', label: 'ID applications'");
    expect(QUEUE).toContain('> ID applications </h1>');
    expect(DETAIL).toContain('&larr; ID applications');
  });

  it('leaves no other word for it in the menu', () => {
    expect(SHELL).not.toContain('Review queue');
  });
});

describe('the placeholder screens the menu once carried', () => {
  for (const [path, page, file] of PLACEHOLDERS) {
    it(`routes ${path} to its page behind the admin guard`, () => {
      expect(APP).toMatch(
        new RegExp(`path="${path}"[\\s\\S]{0,120}<ProtectedRoute role="admin">\\s*${page}`, 'u'),
      );
    });

    it(`says on ${path} that the work is not done`, () => {
      const source = sourceOf(file);

      expect(source).toContain('<EmptyPanel>');
      expect(source).toContain('not built yet');
    });
  }

  /** Every screen the administrator's menu reaches, in the order the office works. */
  const BUILT_SCREENS = [
    'DashboardPage.tsx',
    'AccountManagementPage.tsx',
    'ReviewQueuePage.tsx',
    'PrintIdPage.tsx',
    'RfidPage.tsx',
    'ForReleasePage.tsx',
    'ReleasedIdsPage.tsx',
    'RecentlyDeletedPage.tsx',
    'AdminAccountsPage.tsx',
    'CampusMonitorPage.tsx',
    'VisitorBookPage.tsx',
  ];

  it('leaves no section of the menu still apologising', () => {
    // The last placeholder was `/admin/admins`, built on 2026-11-24. The sentence is worth more as a
    // prohibition now than as an expectation: a screen that says the work is not done has to be a
    // deliberate entry in the list above, not something somebody left behind.
    for (const file of BUILT_SCREENS) {
      expect(sourceOf(`./${file}`), `${file} still says it is not built`).not.toContain(
        'not built yet',
      );
    }
  });
});

describe('the shelves that have been built since the menu was drawn', () => {
  it('routes /admin/for-release to its page behind the admin guard', () => {
    expect(APP).toMatch(
      new RegExp(
        `path="/admin/for-release"[\\s\\S]{0,120}<ProtectedRoute role="admin">\\s*<ForReleasePage`,
        'u',
      ),
    );
  });

  it('says what it does instead of saying it is unbuilt', () => {
    const source = sourceOf('./ForReleasePage.tsx');

    expect(source).not.toContain('not built yet');
    expect(source).toContain('ID for release');
  });

  it('routes /admin/released to its page behind the admin guard', () => {
    expect(APP).toMatch(
      new RegExp(
        `path="/admin/released"[\\s\\S]{0,120}<ProtectedRoute role="admin">\\s*<ReleasedIdsPage`,
        'u',
      ),
    );
  });

  it('reads as the register it became on 2026-11-24', () => {
    // The owner's ruling: the section houses the records of all the released IDs and gets a search.
    // Before that it was a page apologising for itself, so the sentence it used to print is the thing
    // this case forbids - and the register it promised "one student at a time on ID requests" is now
    // false, since this screen is where a handed-over card is found.
    const source = sourceOf('./ReleasedIdsPage.tsx');

    expect(source).not.toContain('not built yet');
    expect(source).toContain('Released IDs');
    expect(source).toContain('Every card handed to a student');
  });

  it('routes /admin/admins to its page behind the admin guard', () => {
    expect(APP).toMatch(
      new RegExp(
        `path="/admin/admins"[\\s\\S]{0,120}<ProtectedRoute role="admin">\\s*<AdminAccountsPage`,
        'u',
      ),
    );
  });

  it('says whose credential the last section settles, and whose it cannot reach', () => {
    // Built on 2026-11-24 as the office's own login, for one administrator: no list, no search. The
    // sentence about the script is not decoration - it is where an administrator that cannot sign in
    // still has to go, because the screen writes the caller's own credential and a locked-out office is
    // not a caller.
    const source = sourceOf('./AdminAccountsPage.tsx').replace(/\s+/g, ' ');

    expect(source).toContain('Reset password');
    expect(source).toContain('the account you are signed in as, and for nobody else');
    expect(source).toContain('db:provision-admin');
  });
});
