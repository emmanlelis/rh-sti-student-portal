import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const page = readFileSync(new URL('../../pages/admin/ForReleasePage.tsx', import.meta.url), 'utf8');

/** Everything the shelf is built out of, before the first comment - the imports it needs, and no others. */
function imports(): string {
  return page.slice(0, page.indexOf('/**'));
}

/**
 * The counter's shelf, wired as the office ruled it on 2026-11-24.
 *
 * One stage: the ready cards. The 2026-11-23 ruling that put the printed cards here too - the person at
 * the counter makes both moves standing there - was withdrawn, so the shelf shows only what is waiting
 * to be signed for, and offers only the hand-over. Nothing is stranded: readiness is written by the print
 * desk and by the RFID tag itself. The read is still borrowed from the card queue rather than invented,
 * so a card that became ready anywhere lands here on the same invalidation - and a release taken here
 * leaves it the same way.
 */

describe('the one stage the shelf runs', () => {
  it('asks the card queue for the ready cards and for nothing else', () => {
    expect(page).toContain("useIdRecordQueue({ page: readyPage, status: 'ready_for_release' })");
    expect(page).toContain('Ready to release');
    expect(page).not.toContain("status: 'printed'");
    expect(page).not.toContain('Printed, not yet called for');
  });

  it('offers the hand-over once, and no other write', () => {
    // Once means one import and one hook call: no second call site quietly re-reading the same list,
    // and no second move. Marking ready, reprinting and deactivating all belong elsewhere - the first
    // to the print desk and the RFID tag, the last two to their own rounds - and each is ruled out here
    // so a later round notices when it adds one.
    expect(count('useReleaseCard')).toBe(2);
    expect(page).not.toContain('useMarkReady');
    expect(page).not.toContain('usePrintRecord');
    expect(page).not.toContain('useDeactivateCard');
  });

  it('takes the button and its warning from the queue’s own policy, not from copy written here', () => {
    expect(page).toContain('cardActionsFor(status).find(');
    expect(page).toContain("action.kind === 'release'");
    expect(page).not.toContain('>Mark ready<');
    expect(page).not.toContain('>Release card<');
  });

  it('puts the hand-over behind a confirmation, because it cannot be taken back from here', () => {
    expect(page).toContain('function confirmAction(');
    expect(page).toContain('{targeted ? (');
    expect(page).toContain('Confirm ${targeted.label.toLowerCase()}');
  });
});

describe('what the shelf deliberately does not reach into', () => {
  it('imports nothing from the RFID register', () => {
    // Re-written on 2026-11-23. This guard used to protect the sentence "the shelf says nothing about
    // the student's RFID credential", and the owner has since ruled the opposite: a row whose holder
    // wears a live credential carries an "RFID tagged" badge. What still holds, and what the guard now
    // protects, is that the shelf reaches no further than the label. The release route never consults
    // the tag, the shelf runs no RFID hook and fires no RFID query, and the credential arrives on the
    // card queue's own row as an id - so a tagged card is released exactly as an untagged one.
    expect(imports()).not.toContain('rfid');
    expect(page).not.toContain('useRfid');
    expect(page).not.toContain('rfidKeys');
  });
});

describe('the one thing the shelf reads from the other pipeline', () => {
  it('labels a holder who already wears a credential', () => {
    expect(page).toContain('item.rfidAssignmentId ? (');
    expect(page).toContain('label="RFID tagged"');
  });
});

function count(needle: string): number {
  return page.split(needle).length - 1;
}
