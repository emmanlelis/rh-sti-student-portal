import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The two halves of the notification surface, checked where they are actually wired.
 *
 * There is no browser runner in this project, so these are source contracts: they pin the facts a
 * reviewer would otherwise have to re-read the files for - which section wears which number, that a
 * student is never charged for the office's read, and that nothing anywhere stores the fact that a
 * notice was seen. The behaviour behind the numbers belongs to the backend suites.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const SHELL = sourceOf('../../components/layout/AppShell.tsx');
const BELL = sourceOf('../../components/student/NotificationBell.tsx');
const HOOK = sourceOf('./use-card-notices.ts');
const BADGE_HOOK = sourceOf('../dashboard/use-dashboard.ts');

/** The office's five work queues, as the menu names them and as the read answers them. */
const WEARED = [
  ['/admin/accounts', 'accounts'],
  ['/admin/review', 'applications'],
  ['/admin/print-id', 'printing'],
  ['/admin/rfid', 'tagging'],
  ['/admin/for-release', 'release'],
] as const;

describe('the administrator’s menu wears its counters', () => {
  for (const [path, key] of WEARED) {
    it(`binds ${key} to ${path}`, () => {
      expect(SHELL).toContain(`to: '${path}'`);
      expect(SHELL).toContain(`badge: '${key}'`);
    });
  }

  it('gives the counter to five sections and to no others', () => {
    // Ruled by the owner: Dashboard, Released IDs, Recently Deleted applications and Admin accounts
    // wear nothing.
    const nav = SHELL.slice(
      SHELL.indexOf('admin: ['),
      SHELL.indexOf('],', SHELL.indexOf('admin: [')),
    );
    expect(nav.split('badge:').length - 1).toBe(WEARED.length);
    for (const path of ['/admin', '/admin/released', '/admin/recently-deleted', '/admin/admins']) {
      const line = nav.split('\n').find((row) => row.includes(`to: '${path}',`));
      expect(line ?? '', `${path} was given a counter`).not.toContain('badge:');
    }
  });

  it('asks for the counts only while the menu is standing, on the office’s beat', () => {
    expect(SHELL).toContain('useBadgeCounts(rail)');
    expect(BADGE_HOOK).toContain('queryKey: dashboardKeys.badges');
    expect(BADGE_HOOK).toContain("'/api/v1/dashboard/badges'");
    expect(BADGE_HOOK).toContain('enabled,');
    expect(BADGE_HOOK).toContain('refetchInterval: 20_000');
  });

  it('renders nothing for an empty queue, so a quiet menu stays quiet', () => {
    // The counter is a number rather than a dot, and zero is not a number worth wearing.
    expect(SHELL).toContain('if (!count || count < 1) return null');
  });
});

describe('the student’s bell', () => {
  it('is offered to a student and not to the office', () => {
    expect(SHELL).toContain("const isStudent = status === 'signedIn' && user?.role === 'student'");
    expect(SHELL).toContain('{isStudent ? <NotificationBell /> : null}');
  });

  it('re-reads the student’s own cards on the same beat as their pages', () => {
    // `/api/v1/me` is the only source, and the key is the one the student's screens already use, so
    // a page that is open on the cards asks once rather than twice.
    expect(HOOK).toContain('queryKey: myCardKeys.me');
    expect(HOOK).toContain("apiGet<WireStudentMe>('/api/v1/me')");
    expect(HOOK).toContain('enabled,');
    expect(HOOK).toContain('refetchInterval: 20_000');
  });

  it('stores nothing, because the news is cleared by the desk and not by the student', () => {
    // Ruled by the owner: no seen-state anywhere. A card still on the shelf keeps reminding them.
    expect(HOOK).not.toMatch(/apiPost|apiPatch|apiDelete|localStorage|sessionStorage/u);
    expect(BELL).not.toMatch(/apiPost|apiPatch|apiDelete|localStorage|sessionStorage/u);
  });

  it('says the card number out loud, which is what the student takes to the office', () => {
    expect(BELL).toContain('notices.map');
    expect(BELL).toContain('{notice.text}');
    expect(BELL).toContain('to="/requests"');
  });
});
