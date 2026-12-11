import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  GATE_LOG_CONTEXT_CLASS,
  GATE_LOG_PAGE_BREAK_CLASS,
  GATE_LOG_PAGE_CLASS,
  GATE_LOG_PAGE_NAME,
  GATE_LOG_SHEET_CLASS,
  GATE_LOG_TABLE_CLASS,
  buildLogPages,
  logWindowLine,
  searchLine,
  summaryFacts,
  type GateLogPage,
} from './gate-log';
import type { WireCampusLogItem } from './types';

/**
 * The printed sheet's model, tested as data.
 *
 * A page handed to a parent is the part of this feature that leaves the building, and the three mistakes
 * it can carry are not visual ones: a sheet about two students at once, a summary that says a child
 * entered the campus at a time the gate refused them, or a row ordering that reads as a day when it is the
 * reverse of one. None of them are catchable by looking at the screen, because the screen shows the same
 * rows in the order the office asked for them - so the grouping, the ordering and the arithmetic live here
 * and are checked here, without a browser.
 *
 * The last block is the other half of the contract: the class names this file exports are what the print
 * rules in `src/index.css` are written against, and a rename on one side prints the whole dashboard onto
 * A4 rather than the log. That is asserted against the stylesheet, the way the card's geometry is.
 */

/** Local instants, because the sheet prints the office's clock and the test reads it back the same way. */
function moment(day: number, hour: number, minute: number): string {
  return new Date(2026, 0, day, hour, minute, 20, 0).toISOString();
}

const FIRST = moment(15, 7, 41);
const SECOND = moment(15, 16, 5);
const THIRD = moment(16, 8, 2);

function logItem(overrides: Partial<WireCampusLogItem> = {}): WireCampusLogItem {
  return {
    id: 'p-1',
    occurredAt: FIRST,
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
    studentNumber: '2026-0142',
    host: null,
    purpose: null,
    hasPhotograph: true,
    photoStudentId: 's-1',
    holderId: 's-1',
    course: 'BSIT',
    yearLevel: null,
    ...overrides,
  };
}

/** The same passage the sheet would print, at the width of the column it lands in. */
function rowOf(page: GateLogPage, index: number) {
  return page.rows[index];
}

describe('buildLogPages', () => {
  it('makes one page per holder, not one page per name', () => {
    // Two accounts can be spelled the same way, and a sheet that folded them together would tell a parent
    // their child left the campus at a time another learner's card was read.
    const pages = buildLogPages([
      logItem({ id: 'a', holderId: 's-1', occurredAt: FIRST }),
      logItem({ id: 'b', holderId: 's-2', occurredAt: SECOND }),
    ]);

    expect(pages.map((page) => page.key)).toEqual(['holder:s-2', 'holder:s-1']);
    expect(pages.every((page) => page.name === 'Juan Dela Cruz')).toBe(true);
    expect(pages.map((page) => page.rows.map((row) => row.id))).toEqual([['b'], ['a']]);
  });

  it('gives a card nobody holds its own page, headed by the plastic', () => {
    const pages = buildLogPages([
      logItem({
        id: 'refused',
        outcome: 'rejected',
        refusal: 'unknown_card',
        refusalMessage: 'This card is not in the register.',
        holderKind: null,
        holderLabel: null,
        holderName: null,
        studentNumber: null,
        holderId: null,
        hasPhotograph: false,
        photoStudentId: null,
        course: null,
        yearLevel: null,
        uidDisplay: '99-00-11-22',
        occurredAt: THIRD,
      }),
      logItem({ id: 'mine', holderId: 's-1', occurredAt: FIRST }),
    ]);

    expect(pages.map((page) => page.key)).toEqual(['card:99-00-11-22', 'holder:s-1']);
    expect(pages[0]).toMatchObject({
      unnamed: true,
      name: 'Card 99-00-11-22',
      holderLines: [],
      cards: ['99-00-11-22'],
    });
    expect(rowOf(pages[0]!, 0)?.refusal).toBe('This card is not in the register.');
    expect(pages[1]?.unnamed).toBe(false);
  });

  it('orders the sheets by the newest passage and the rows inside one from the oldest', () => {
    const pages = buildLogPages([
      logItem({ id: 'late', holderId: 's-2', occurredAt: THIRD }),
      logItem({ id: 'old', holderId: 's-1', occurredAt: FIRST }),
      logItem({ id: 'mid', holderId: 's-1', occurredAt: SECOND }),
    ]);

    expect(pages.map((page) => page.key)).toEqual(['holder:s-2', 'holder:s-1']);
    expect(pages[1]?.rows.map((row) => row.id)).toEqual(['old', 'mid']);
  });

  it('lists every piece of plastic one subject wore, oldest passage first', () => {
    // A card reported lost and replaced leaves two numbers on one person's sheet, and the office needs to
    // see both: the row it explains is a tap on plastic that is no longer theirs.
    const pages = buildLogPages([
      logItem({ id: 'new', holderId: 's-1', uidDisplay: '04-AA-BB-CC', occurredAt: SECOND }),
      logItem({ id: 'lost', holderId: 's-1', uidDisplay: '04-11-22-33', occurredAt: FIRST }),
      logItem({ id: 'again', holderId: 's-1', uidDisplay: '04-11-22-33', occurredAt: THIRD }),
    ]);

    expect(pages).toHaveLength(1);
    expect(pages[0]?.cards).toEqual(['04-11-22-33', '04-AA-BB-CC']);
  });

  it('gives a student the class line the identity block prints', () => {
    const pages = buildLogPages([
      logItem({ holderId: 's-9', studentNumber: '2026-0007', course: 'BSIT', yearLevel: '2' }),
    ]);

    expect(pages[0]?.holderLines).toEqual(['2026-0007', 'BSIT', 'Year 2']);
  });

  it('gives a visitor the two facts the desk wrote with the pass', () => {
    const pages = buildLogPages([
      logItem({
        holderKind: 'visitor',
        holderLabel: 'Visitor',
        holderName: 'Tres Ocampo',
        holderId: 'v-1',
        studentNumber: null,
        course: null,
        yearLevel: null,
        host: 'Registrar',
        purpose: 'Transcript request',
        hasPhotograph: false,
        photoStudentId: null,
      }),
    ]);

    expect(pages[0]).toMatchObject({
      name: 'Tres Ocampo',
      holderLines: ['Visitor', 'Host: Registrar', 'Purpose: Transcript request'],
    });
  });

  it('prints the date and the time as the two columns the office scans', () => {
    const pages = buildLogPages([logItem({ occurredAt: FIRST })]);
    const row = rowOf(pages[0]!, 0);

    expect(row).toMatchObject({
      id: 'p-1',
      date: new Date(FIRST).toLocaleDateString(),
      time: new Date(FIRST).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      directionLabel: 'IN',
      door: 'Entrance · Main door',
      refusal: null,
    });
  });

  it('names a door that has no location by its name alone', () => {
    const pages = buildLogPages([logItem({ deviceName: 'Exit', deviceLocation: null })]);

    expect(rowOf(pages[0]!, 0)?.door).toBe('Exit');
  });

  it('prints a moment it cannot read rather than the words "Invalid Date"', () => {
    const pages = buildLogPages([logItem({ occurredAt: 'not a moment' })]);
    const row = rowOf(pages[0]!, 0);

    expect(row).toMatchObject({ date: '-', time: '-' });
  });

  it('makes no sheet out of a search that answered with nothing', () => {
    expect(buildLogPages([])).toEqual([]);
  });
});

describe('summaryFacts', () => {
  it('counts a refused tap as neither an entry nor an exit', () => {
    // The most consequential error a gate sheet can make is to state that somebody was in the building
    // because a piece of plastic was read at the door.
    const facts = summaryFacts([
      logItem({ direction: 'in', outcome: 'rejected', occurredAt: moment(15, 6, 0) }),
      logItem({ direction: 'in', outcome: 'accepted', occurredAt: moment(15, 7, 45) }),
      logItem({ direction: 'out', outcome: 'rejected', occurredAt: moment(15, 18, 0) }),
      logItem({ direction: 'out', outcome: 'accepted', occurredAt: moment(15, 16, 30) }),
    ]);

    expect(facts).toEqual([
      { label: 'First in', value: expect.any(String) },
      { label: 'Last out', value: expect.any(String) },
      { label: 'Passages', value: '4 taps' },
      { label: 'Refused', value: '2 taps' },
    ]);
    expect(facts[0]?.value).toContain(
      new Date(moment(15, 7, 45)).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      }),
    );
    expect(facts[1]?.value).toContain(
      new Date(moment(15, 16, 30)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    );
  });

  it('says there is no record rather than leaving the line blank', () => {
    const facts = summaryFacts([
      logItem({ direction: 'in', outcome: 'accepted', occurredAt: FIRST }),
    ]);

    expect(facts.find((fact) => fact.label === 'Last out')?.value).toBe('no record');
    expect(facts.find((fact) => fact.label === 'Refused')?.value).toBe('none');
    expect(facts.find((fact) => fact.label === 'Passages')?.value).toBe('1 tap');
  });

  it('is the four lines a sheet needs, in the order the office reads them', () => {
    expect(summaryFacts([]).map((fact) => fact.label)).toEqual([
      'First in',
      'Last out',
      'Passages',
      'Refused',
    ]);
    expect(summaryFacts([]).map((fact) => fact.value)).toEqual([
      'no record',
      'no record',
      '0 taps',
      'none',
    ]);
  });
});

describe('searchLine', () => {
  it('says what was asked, including when the office asked for every day', () => {
    expect(searchLine({ term: '2026-0142', from: '', to: '' })).toBe(
      'Search "2026-0142" - all recorded days',
    );
    expect(searchLine({ term: 'dela cruz', from: '2026-01-15', to: '2026-01-16' })).toBe(
      'Search "dela cruz" 2026-01-15 to 2026-01-16',
    );
    expect(searchLine({ term: '04:A2:1F:33', from: '2026-01-15', to: '' })).toBe(
      'Search "04:A2:1F:33" from 2026-01-15',
    );
    expect(searchLine({ term: 'Dela Cruz', from: '', to: '2026-01-15' })).toBe(
      'Search "Dela Cruz" up to 2026-01-15',
    );
  });

  it('prints the term the search actually ran, not the space the office left in the box', () => {
    expect(searchLine({ term: '   Juan   ', from: '', to: '' })).toBe(
      'Search "Juan" - all recorded days',
    );
  });
});

describe('logWindowLine', () => {
  it('prints the days a learner set, and the open end when they set one', () => {
    expect(logWindowLine({ from: '2026-01-15', to: '2026-01-16' })).toBe(
      'Days 2026-01-15 to 2026-01-16',
    );
    expect(logWindowLine({ from: '2026-01-15', to: '' })).toBe('From 2026-01-15 - all later days');
    expect(logWindowLine({ from: '', to: '2026-01-15' })).toBe(
      'Up to 2026-01-15 - all earlier days',
    );
  });

  it('names the whole ledger when both boxes were left alone, and never an empty search', () => {
    // A student's sheet has no search line because nobody searched: the person the log is about is the
    // one holding it. Handing this window to `searchLine` instead would print `Search ""` on the paper,
    // which reads as a mistake rather than as an absence.
    expect(logWindowLine({ from: '', to: '' })).toBe('All recorded days');
    expect(logWindowLine({ from: '', to: '' })).not.toContain('Search');
  });
});

describe('the stylesheet contract', () => {
  const css = readFileSync(new URL('../../index.css', import.meta.url), 'utf8');

  it('is written against the class tokens the sheet applies', () => {
    expect(css).toContain(`.${GATE_LOG_SHEET_CLASS}`);
    expect(css).toContain(`.${GATE_LOG_PAGE_CLASS}`);
    expect(css).toContain(`.${GATE_LOG_PAGE_BREAK_CLASS}`);
    expect(css).toContain(`.${GATE_LOG_TABLE_CLASS}`);
    expect(css).toContain(`body.${GATE_LOG_CONTEXT_CLASS}`);
  });

  it('declares A4 paper under the log’s own page name', () => {
    // Bare `@page { size: ... }` would resize every print this app makes, the ID card included.
    expect(css).toContain(`@page ${GATE_LOG_PAGE_NAME}`);
    expect(css).toContain('size: A4 portrait');
    expect(css).toContain(`page: ${GATE_LOG_PAGE_NAME};`);
    expect(css).not.toMatch(/@page\s*\{/u);
  });

  it('lets a long log run onto a second sheet with its headings above it', () => {
    // `break-inside: avoid` on the page is the card's rule; on a document a clipped row is a passage the
    // sheet says never happened, and a second page with no column headings is a page of bare numbers.
    expect(css).toMatch(
      new RegExp(`\\.${GATE_LOG_PAGE_CLASS}\\s*\\{[^}]*break-inside:\\s*auto`, 'u'),
    );
    expect(css).toMatch(
      new RegExp(
        `\\.${GATE_LOG_TABLE_CLASS}\\s+thead\\s*\\{[^}]*display:\\s*table-header-group`,
        'u',
      ),
    );
    expect(css).toMatch(
      new RegExp(`\\.${GATE_LOG_PAGE_BREAK_CLASS}\\s*\\{[^}]*break-after:\\s*page`, 'u'),
    );
    expect(css).toMatch(
      new RegExp(`\\.${GATE_LOG_PAGE_CLASS}:last-child\\s*\\{[^}]*break-after:\\s*auto`, 'u'),
    );
  });

  it('hides the application while printing a log, and the sheet while reading one', () => {
    expect(css).toMatch(
      new RegExp(
        `body\\.${GATE_LOG_CONTEXT_CLASS}\\s*>\\s*#root\\s*\\{[^}]*display:\\s*none\\s*!important`,
        'u',
      ),
    );
    expect(css).toMatch(
      new RegExp(
        `@media\\s+screen\\s*\\{[^}]*\\.${GATE_LOG_SHEET_CLASS}\\s*\\{[^}]*display:\\s*none`,
        'u',
      ),
    );
  });

  it('keeps the ink that carries meaning through the printer default', () => {
    const block = css.match(new RegExp(`\\.${GATE_LOG_PAGE_CLASS}\\s*\\{[^}]*\\}`, 'u'))?.[0] ?? '';

    // Both spellings, and the unprefixed one in particular: `-webkit-print-color-adjust` alone is
    // invisible to a Gecko printer, where dropping backgrounds would take the heading rule with it.
    expect(block).toMatch(/(?<!-webkit-)print-color-adjust:\s*exact/u);
    expect(block).toContain('-webkit-print-color-adjust: exact');
  });
});
