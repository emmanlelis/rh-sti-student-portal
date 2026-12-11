import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * That the roster is read one section at a time.
 *
 * The section bar is a click that changes what the screen asks the API for, and this suite has no
 * renderer: the model rules behind it (which sections exist, which one offers a password reset) are
 * unit-tested where they live, and what cannot be seen from there is the wiring - whether the page
 * actually asks the rule, whether it resets the page number when the list underneath it changes, and
 * whether the dropdown it replaced stayed replaced. Those are JSX edits, so the source is read as text.
 */

const PAGE = sourceOf('./AccountManagementPage.tsx');
/** The click handler as one line, so the order of its four statements is what is asserted. */
const FLAT = PAGE.replace(/\s+/g, ' ');

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('the section bar', () => {
  it('draws one button per section and marks the one being read', () => {
    expect(PAGE).toContain('ACCOUNT_SECTIONS.map');
    expect(PAGE).toContain("aria-current={candidate.value === section ? 'page' : undefined}");
  });

  it('asks the section it is reading rather than the section it thinks it is on', () => {
    // The bar and the list are both drawn from `section`, so a click cannot leave the button lit on
    // one list while the rows belong to another. The card toggle rides the same request, which is
    // what keeps its count and its rows describing one set.
    // Pinning the two keys as they sit next to each other is what proves one request answers both:
    // the adjacency exists nowhere else in the file, so a card filter applied to a different call, or
    // a second `useAccountList` for the count, would break it.
    expect(FLAT).toContain("accountStatus: section, card: cardless ? 'none' : ''");
    expect(PAGE).toContain('accountSection(section).blurb');
  });

  it('starts the new list at its first page, with no half-open confirmation behind it', () => {
    // Page 4 of Rejected is not page 4 of Verified, and an open Reset password panel belongs to a row
    // that may not be in the list any more.
    expect(FLAT).toContain(
      'setSection(candidate.value); setPage(1); closePanels(); setNotice(null);',
    );
  });

  it('keeps the search above the sections, where it was', () => {
    // The request said the search stays on top; the bar arrives under it, so the box is still the first
    // thing reached and still applies inside whichever section is open.
    expect(FLAT.indexOf('id="account-search"')).toBeGreaterThan(-1);
    expect(FLAT.indexOf('id="account-search"')).toBeLessThan(FLAT.indexOf('ACCOUNT_SECTIONS.map'));
  });

  it('opens on the queue, not on the roster', () => {
    // The owner's ruling, 2026-11-23: the first list the office sees is the sign-ups waiting for a
    // verdict. This replaced a landing on All accounts, which showed every verdict at once and put the
    // work a click away. `pending` is the only section the screen chooses for itself; the other four are
    // reached by clicking the bar.
    expect(PAGE).toContain("useState<AccountSection>('pending')");
    expect(PAGE).not.toContain("useState<AccountSection>('')");
  });
});

describe('what the sections replaced', () => {
  it('leaves no status dropdown on the screen', () => {
    expect(PAGE).not.toContain('<select');
    expect(PAGE).not.toContain('ACCOUNT_STATUS_FILTERS');
  });
});

describe('where a password may be reset', () => {
  it('asks the section, not the row', () => {
    // The button used to be decided per row, which put it beside Reject and beside Restore access.
    expect(PAGE).toContain('canResetPassword(section)');
    expect(PAGE).not.toContain('canResetPassword(item');
    expect(PAGE).toContain('section={section}');
  });
});

/**
 * The card toggle, which the owner's ruling of 2026-11-28 put beside the search box rather than in
 * the section bar. What is at stake in the wiring is that it is the same request the rows come from:
 * a second query for the count, or a sixth button in the bar, would both be a screen that can show
 * one set of students and count another.
 */
describe('the card toggle beside the search box', () => {
  it('is a press, not a dropdown, and says itself', () => {
    // `aria-pressed` is what makes a two-state button readable as a filter that is on, and the word
    // on it comes from the model so the API's `card=none` and the office's phrase cannot drift.
    expect(PAGE).toContain('aria-pressed={cardless}');
    expect(PAGE).toContain('onClick={toggleCardless}');
    expect(PAGE).toContain('{CARDLESS_LABEL}');
  });

  it('sits with the search box, above the sections it composes with', () => {
    expect(FLAT.indexOf('onClick={toggleCardless}')).toBeGreaterThan(
      FLAT.indexOf('id="account-search"'),
    );
    expect(FLAT.indexOf('onClick={toggleCardless}')).toBeLessThan(
      FLAT.indexOf('ACCOUNT_SECTIONS.map'),
    );
  });

  it('counts from the total the filtered list answered with', () => {
    // No `useCardlessCount`, no second endpoint: `total` already describes the set the rows come
    // from, because the repository applies the clause in the one builder behind both.
    expect(PAGE).toContain('cardlessCount(list.data.total)');
  });

  it('restarts the page and closes any panel when the question changes', () => {
    expect(FLAT).toContain('setCardless((on) => !on); setPage(1); closePanels(); setNotice(null);');
  });
});
