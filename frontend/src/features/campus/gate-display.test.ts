import { describeCampusRefusal } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import { eventTone } from './feed-display';
import {
  GATES,
  gateFromPathname,
  gateLinkState,
  isGateReader,
  selectGateEvents,
  tapResultLabel,
} from './gate-display';
import type { WireCampusEventItem } from './types';

/**
 * The gate screen's three judgements, tested as data.
 *
 * A kiosk runs unattended at a door, and the three things it has to get right without anybody there are
 * which rows are its own, what word stands for the outcome, and whether it is allowed to call itself
 * live. Each test below is written so the opposite choice fails it: a screen that filtered only by
 * direction shows the fixture reader, a screen that matched names as substrings shows `the-entranceway`,
 * and a screen that trusted its own last successful read calls a dead feed live.
 */

const { entrance, exit } = GATES;

function event(overrides: Partial<WireCampusEventItem> = {}): WireCampusEventItem {
  return {
    id: 'e-1',
    occurredAt: new Date('2026-11-28T03:20:00.000Z').toISOString(),
    direction: 'in',
    directionLabel: 'IN',
    outcome: 'accepted',
    refusal: null,
    refusalMessage: null,
    uidDisplay: '04-A2-1F-33',
    deviceName: 'Entrance',
    deviceLocation: 'Main door',
    holderKind: 'student',
    holderLabel: 'Student',
    holderName: 'Juan Dela Cruz',
    studentNumber: '2024-0142',
    host: null,
    purpose: null,
    hasPhotograph: true,
    photoStudentId: 's-1',
    ...overrides,
  };
}

describe('which address is a gate screen', () => {
  it('knows its two doors and nothing else', () => {
    expect(gateFromPathname('/gate-display/entrance')).toBe(entrance);
    expect(gateFromPathname('/gate-display/exit')).toBe(exit);
    // The office may leave a trailing slash in a bookmark; a kiosk address is still that kiosk.
    expect(gateFromPathname('/gate-display/exit/')).toBe(exit);
  });

  it('leaves every other address to the office', () => {
    for (const path of [
      '/',
      '/login',
      '/admin/campus-monitor',
      '/gate-display',
      '/gate-display/',
    ]) {
      expect(gateFromPathname(path)).toBeNull();
    }
  });

  it('pairs each door with exactly one direction', () => {
    expect(entrance.direction).toBe('in');
    expect(exit.direction).toBe('out');
    expect(entrance.readerWord).toBe('entrance');
    expect(exit.readerWord).toBe('exit');
  });
});

describe('which reader belongs to a door', () => {
  it('reads the word the office gave the hardware', () => {
    expect(isGateReader('Entrance', entrance)).toBe(true);
    expect(isGateReader('Main Exit', exit)).toBe(true);
    expect(isGateReader('ENTRANCE reader', entrance)).toBe(true);
    expect(isGateReader('Gate 1 (entrance)', entrance)).toBe(true);
  });

  it('keeps the other door out of the sentence', () => {
    expect(isGateReader('Entrance', exit)).toBe(false);
    expect(isGateReader('Main Exit', entrance)).toBe(false);
  });

  /**
   * The whole word, or this screen shows a stranger's taps.
   *
   * A testing rig names its readers `gate-4f8a1c2b` and a corridor has a doorway, so a substring test
   * would happily put either on a wall that is supposed to be about one door.
   */
  it('will not match a word that merely contains it', () => {
    expect(isGateReader('gate-4f8a1c2b', entrance)).toBe(false);
    expect(isGateReader('the-entranceway', entrance)).toBe(false);
    expect(isGateReader('unexit', exit)).toBe(false);
    expect(isGateReader('', entrance)).toBe(false);
  });
});

describe('which rows a gate screen may show', () => {
  const atEntrance = event({ id: 'a', deviceName: 'Entrance' });
  const atMainEntrance = event({ id: 'b', deviceName: 'Main Entrance' });
  const atFixture = event({ id: 'c', deviceName: 'gate-4f8a1c2b' });
  const atExit = event({
    id: 'd',
    direction: 'out',
    directionLabel: 'OUT',
    deviceName: 'Exit',
  });

  it('shows one door and never the other', () => {
    // The feed is asked with `direction`, and the screen checks it again rather than trusting the trip.
    const rows = [atEntrance, atExit, atFixture];

    expect(selectGateEvents(rows, entrance).map((row) => row.id)).toEqual(['a']);
    expect(selectGateEvents(rows, exit).map((row) => row.id)).toEqual(['d']);
  });

  it('prefers the reader the office named over one it did not', () => {
    expect(selectGateEvents([atEntrance, atFixture], entrance).map((row) => row.id)).toEqual(['a']);
    // Both of these are the entrance, spelled two ways by two registrars: the door is the answer, not
    // the name, so a reader does not crowd another reader out.
    expect(selectGateEvents([atEntrance, atMainEntrance], entrance).map((row) => row.id)).toEqual([
      'a',
      'b',
    ]);
  });

  /**
   * The fallback a building needs before its doors are registered.
   *
   * A freshly migrated database has readers with no naming convention at all. Showing that feed - narrow
   * as it is to one direction - beats an empty wall that says nothing about the taps nobody named.
   */
  it('falls back to the whole direction when no reader is named for the door', () => {
    expect(selectGateEvents([atFixture], entrance).map((row) => row.id)).toEqual(['c']);
    expect(selectGateEvents([], entrance)).toEqual([]);
  });

  it('keeps the newest tap first', () => {
    const older = event({
      id: 'old',
      occurredAt: '2026-11-28T03:00:00.000Z',
      deviceName: 'Entrance',
    });

    expect(selectGateEvents([atEntrance, older], entrance).map((row) => row.id)).toEqual([
      'a',
      'old',
    ]);
    expect(selectGateEvents([older, atEntrance], entrance).map((row) => row.id)).toEqual([
      'old',
      'a',
    ]);
  });
});

describe('the word under a passage', () => {
  it('says a card that came through was accepted', () => {
    expect(tapResultLabel(event())).toBe('Accepted');
  });

  it('says a card it turned away was not', () => {
    const refused = event({
      outcome: 'rejected',
      refusal: 'unknown_card',
      refusalMessage: describeCampusRefusal('unknown_card'),
      holderKind: null,
      holderLabel: null,
      holderName: null,
      studentNumber: null,
      hasPhotograph: false,
      photoStudentId: null,
    });

    expect(tapResultLabel(refused)).toBe('Refused');
    expect(eventTone(refused)).toBe('danger');
  });

  /**
   * The one answer the gate gives without keeping a row.
   *
   * A repeat tap inside the debounce window is answered `duplicate` and thrown away, so this screen
   * never sees it - and if such a row ever reached a feed, the word here is *Not recorded* in a refusal's
   * colours rather than the accepted frame. The requirement is stated as a rule the code can be made to
   * repeat: an unrecorded scan cannot be shown as a passage.
   */
  it('never calls a swallowed repeat tap a passage', () => {
    const swallowed = event({
      outcome: 'rejected',
      refusal: 'duplicate',
      refusalMessage: describeCampusRefusal('duplicate'),
      holderKind: null,
      holderLabel: null,
      holderName: null,
      studentNumber: null,
      hasPhotograph: false,
      photoStudentId: null,
    });

    expect(tapResultLabel(swallowed)).toBe('Not recorded');
    expect(eventTone(swallowed)).toBe('danger');
  });
});

describe('what the screen may claim about its own connection', () => {
  it('calls a working feed live and its rows current', () => {
    expect(gateLinkState({ isError: false, offline: true, hasData: false })).toEqual({
      tone: 'success',
      label: 'Live',
      stale: false,
    });
  });

  it('says there is no feed at all when the first read failed', () => {
    expect(gateLinkState({ isError: true, offline: true, hasData: false })).toEqual({
      tone: 'danger',
      label: 'No feed',
      stale: false,
    });
  });

  /**
   * A wall that keeps its rows after the link drops is not blank, and it is not live either.
   *
   * The two failures look nothing alike from the corridor: a server that is unreachable is the switch,
   * a 403 is somebody signing the kiosk's session out. Both leave the last taps on screen, and both have
   * to be labelled as the history they now are.
   */
  it('names the last-known rows as stale, and separates the two reasons', () => {
    expect(gateLinkState({ isError: true, offline: true, hasData: true })).toEqual({
      tone: 'warning',
      label: 'Cannot reach the server',
      stale: true,
    });
    expect(gateLinkState({ isError: true, offline: false, hasData: true })).toEqual({
      tone: 'warning',
      label: 'Feed refused',
      stale: true,
    });
  });
});
