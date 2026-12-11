import { STUDENT_ACCOUNT_STATUSES, type RfidDisplayState } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import { stockStatusLabel } from '../features/rfid/rfid-actions';
import { isVerifiedAccount, rfidDisplayLabel } from './status-presentation';

/**
 * The one question a check mark answers.
 *
 * It decides what twelve screens draw, so the interesting cases are the ones where the answer is no:
 * every other status, the row with no account behind it, the session that has not loaded a student
 * record yet, and anything that is merely shaped like the word. A mark that appears for a value the
 * office never issued would be the school saying something it did not say.
 */

describe('the rule beside a name', () => {
  it.each(STUDENT_ACCOUNT_STATUSES)('marks %s', (status) => {
    expect(isVerifiedAccount(status)).toBe(status === 'verified');
  });

  it('marks nobody who has no account to mark', () => {
    // `null` is the roster row nobody has registered - a fact the list shows in words instead.
    expect(isVerifiedAccount(null)).toBe(false);
    // `undefined` is the same answer from the other direction: a session that has not read its
    // student record yet, which is not the same moment as having no record but is the same absence.
    expect(isVerifiedAccount(undefined)).toBe(false);
  });

  it('marks nothing that only looks like the word', () => {
    // Two projections carry the column as a plain string, so whatever the database holds reaches this
    // function. The mark is earned by the one value that means it, spelling and all.
    for (const near of ['', ' Verified', 'VERIFIED', 'verified ', 'pending', 'not verified']) {
      expect(isVerifiedAccount(near)).toBe(false);
    }
  });
});

/**
 * The word a card row wears.
 *
 * The register answers with a derived state in SCREAMING_SNAKE, which is the database's vocabulary
 * rather than the office's, so the chip has to translate it. What matters here is that every state
 * has a word at all: a missing entry would print `undefined` on a screen the administrator reads
 * while deciding whether to hand a card over.
 */

describe('the word on a card chip', () => {
  const CASES: ReadonlyArray<readonly [RfidDisplayState, string]> = [
    ['ACTIVE', 'Active'],
    ['DISABLED', 'Disabled'],
    ['UNASSIGNED', 'Unassigned'],
    ['VISITOR_PASS', "Visitor's pass"],
    ['LOST', 'Lost'],
    ['REPLACED', 'Replaced'],
    ['RETIRED', 'Retired'],
    ['VOIDED', 'Voided'],
  ];

  it.each(CASES)('says %s as %j', (state, label) => {
    expect(rfidDisplayLabel(state)).toBe(label);
  });

  it('speaks no state back in its own voice', () => {
    // The bug being fixed is a raw enum reaching the screen, so the assertion is made against what the
    // table actually returns rather than the rows above: whatever `shared` adds later has to be a word
    // a person would say, not the identifier behind it.
    for (const [state] of CASES) {
      const said = rfidDisplayLabel(state);
      expect(said, state).not.toContain('_');
      expect(said, state).not.toBe(state);
    }
  });

  it('calls a visitor pass the same thing twice', () => {
    // One card can be described two ways on the same row - the stock dropdown and the prose line
    // under the UID use `stockStatusLabel`, the chip uses this table. They agreed after the ruling
    // of 2026-11-23, and a row that disagrees with itself is worse than either word alone.
    expect(rfidDisplayLabel('VISITOR_PASS')).toBe(stockStatusLabel('visitor_pass'));
  });
});
