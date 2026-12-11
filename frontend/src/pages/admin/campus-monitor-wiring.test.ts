import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The wall screen's contract with the API, read off the source it is written in.
 *
 * The monitor is the one surface in this system that runs unattended all day, so the properties worth
 * pinning are the ones nobody is standing at the keyboard to notice: that it asks the admin-only
 * question and no other, that it keeps asking on a timer, that the photograph it draws arrives through
 * the authorised bytes path rather than a public URL, and - the one that would be a security finding
 * rather than a bug - that the door's credential appears nowhere in what the browser is given.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const APP = sourceOf('../../App.tsx');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');
const PAGE = sourceOf('./CampusMonitorPage.tsx').replace(/\s+/g, ' ');
const HOOK = sourceOf('../../features/campus/use-campus.ts');
const TYPES = sourceOf('../../features/campus/types.ts');
const DISPLAY = sourceOf('../../features/campus/feed-display.ts');

const CAMPUS_SOURCE = [PAGE, HOOK, TYPES, DISPLAY].join('\n');

describe('the monitor reaches the office the way a section should', () => {
  it('routes /admin/campus-monitor to its page behind the admin guard', () => {
    expect(APP).toMatch(
      new RegExp(
        `path="/admin/campus-monitor"[\\s\\S]{0,120}<ProtectedRoute role="admin">\\s*<CampusMonitorPage`,
        'u',
      ),
    );
  });

  it('stands in the administrator’s rail as the eighth section', () => {
    const start = SHELL.indexOf('admin: [');
    const nav = SHELL.slice(start, SHELL.indexOf('],', start));

    expect(nav).toContain("{ to: '/admin/campus-monitor', label: 'Campus monitoring'");
    expect(sectionsBefore(nav, '/admin/campus-monitor')).toBe(7);
    // The rail grew an eleventh section on 2026-11-27, the visitor book below the monitor. On
    // 2026-11-30 the office moved both above the credential and deletion screens, so the monitor sits
    // eighth while it and the book stay adjacent in that order.
    expect(nav.split("to: '/admin").length - 1).toBe(11);
  });

  function sectionsBefore(nav: string, path: string): number {
    return nav.slice(0, nav.indexOf(`to: '${path}'`)).split("to: '/admin").length - 1;
  }

  it('offers the gates to no student', () => {
    // The rule is about the office's surfaces, not the word "campus": on 2026-12-01 the student rail grew a
    // `Campus log` of their own, so a substring test on the section's name would have failed for a link that
    // is the feature. What must stay absent is the desk's wall and the desk's search - the reads that answer
    // for anybody other than the person holding the token.
    const start = SHELL.indexOf('student: [');
    const studentNav = SHELL.slice(start, SHELL.indexOf('],', start));

    expect(studentNav).not.toContain('/admin/campus-monitor');
    expect(studentNav).not.toContain('Campus monitoring');
    expect(studentNav).toContain("{ to: '/campus-log', label: 'Campus log'");
  });
});

describe('the read it makes', () => {
  it('asks the feed one question, bounded', () => {
    expect(HOOK).toContain(
      'apiGet<WireCampusFeed>(`/api/v1/campus/events?limit=${CAMPUS_FEED_LIMIT}`)',
    );
    expect(HOOK).toContain('export const CAMPUS_FEED_LIMIT = 60;');
  });

  it('keeps asking while nobody touches it, and while the window is not focused', () => {
    // A wall display loses focus to a screensaver or a projector switch, and a feed that paused then
    // would show a morning's last tap to an empty corridor.
    expect(HOOK).toContain('refetchInterval: CAMPUS_POLL_INTERVAL_MS');
    expect(HOOK).toContain('refetchIntervalInBackground: true');
    expect(HOOK).toContain('export const CAMPUS_POLL_INTERVAL_MS = 4_000;');
  });

  /**
   * The door speaks to the backend with a header pair the provisioning CLI prints once. Nothing the
   * browser is given may carry it: not the header names, not the scan route they unlock, not a digest.
   */
  it('never carries the door’s credential, and never posts a tap', () => {
    for (const forbidden of [
      'X-Device-Key',
      'X-Device-Id',
      'secretDigest',
      'campus/scans',
      'apiPost',
    ]) {
      expect(CAMPUS_SOURCE, `the monitor reached for ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describe('what the screen shows about a tap', () => {
  it('draws the newest passage at reading size, with its door and its time', () => {
    expect(PAGE).toContain('Latest tap');
    expect(PAGE).toContain('{item.directionLabel}');
    expect(PAGE).toContain('formatDateTime(item.occurredAt)');
    expect(PAGE).toContain('formatTapAge(item.occurredAt, nowMs)');
    expect(PAGE).toContain('tapHeadline(item)');
  });

  it('lists the taps behind it, newest first, and says how many it holds', () => {
    expect(PAGE).toContain('Recent activity');
    expect(PAGE).toContain('items.slice(1).map((item) =>');
    expect(PAGE).toContain('{items.length} of {CAMPUS_FEED_LIMIT} most recent');
  });

  it('answers a quiet gate, a slow one and a dead one', () => {
    expect(PAGE).toContain('<LoadingPanel label="Loading the gates."');
    expect(PAGE).toContain('<ErrorPanel error={feed.error}');
    expect(PAGE).toContain('No card has been read at a gate yet.');
  });

  it('gives the two doors different colours, and a refusal a third', () => {
    const frames = PAGE.match(/const TONE_FRAME[\s\S]*?\};/u)?.[0] ?? '';
    const stripes = PAGE.match(/const TONE_STRIPE[\s\S]*?\};/u)?.[0] ?? '';

    expect(frames).toContain("info: 'border-sky-300'");
    expect(frames).toContain("success: 'border-emerald-300'");
    expect(stripes).toContain("info: 'border-l-sky-300'");
    expect(stripes).not.toBe(frames);
  });

  it('refuses to invent a second wording of the gate’s answer', () => {
    // The server already chose the sentence, both for the reader's speaker and for this panel.
    expect(DISPLAY).not.toContain('unknown_card');
    expect(PAGE).toContain('{item.refusalMessage}');
    expect(TYPES).toContain('readonly refusalMessage: string | null;');
  });
});

describe('the photograph', () => {
  it('comes through the authorised bytes path the rest of the system uses', () => {
    expect(PAGE).toContain('useDocumentObjectUrl(path)');
    expect(PAGE).toContain('profilePhotoContentPath(item.photoStudentId)');
  });

  it('is fetched for the newest tap and for nothing else', () => {
    // Sixty avatars on a four-second timer is a wall screen hammering the storage layer to redraw
    // pictures nobody is looking at; the brief asks for the photo of the student at the door.
    expect(PAGE.split('useDocumentObjectUrl(').length - 1).toBe(1);
    expect(PAGE).toContain('function TapPhotograph');
    expect(PAGE).toContain('<TapPhotograph item={item} />');
    expect(PAGE).toContain('<RecentTap key={item.id} item={item} nowMs={nowMs} />');
  });

  it('says there is no photo instead of drawing an empty frame', () => {
    expect(PAGE).toContain('>No photo<');
  });
});
