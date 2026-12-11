import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const page = readFileSync(
  new URL('../../pages/admin/ReleasedIdsPage.tsx', import.meta.url),
  'utf8',
);
const hook = readFileSync(new URL('./use-id-records.ts', import.meta.url), 'utf8');

/** Everything the register is built out of, before the first comment. */
function imports(): string {
  return page.slice(0, page.indexOf('/**'));
}

/**
 * The Released IDs register, wired as the office ruled it on 2026-11-24.
 *
 * Three rulings, all of them narrow: the register holds every card handed over rather than the
 * `released` ones, each row says what the card queue already says about itself rather than gaining a
 * hand-over attribution column, and the closed row's one move is a loss report. So this file checks
 * that the read asks the queue one question (`status=handed_over`) rather than three, that the search
 * reaches the server rather than the twenty rows already fetched, and that the button commits the two
 * writes the ruling pairs - the card's withdrawal and the credential's lost report - in that order.
 */

describe('the register reads the handed-over cards, searched', () => {
  it('asks the card queue one question, not three statuses', () => {
    expect(page).toContain("status: 'handed_over'");
    expect(page).not.toContain("status: 'released'");
    expect(page).not.toContain("status: 'replaced'");
    expect(page).not.toContain("status: 'deactivated'");
  });

  it('sends the search, and only a trimmed one', () => {
    // Typed into a box, applied on submit, and dropped from the query entirely when empty: an empty
    // `search=` is a schema violation server-side (min 1), so a register that sent one would 422 on
    // every load before the office typed anything.
    expect(page).toContain('setAppliedSearch(searchInput.trim())');
    expect(page).toContain('...(appliedSearch ? { search: appliedSearch } : {})');
    expect(page).toContain('maxLength={120}');
    expect(page).toContain('type="submit"');
    expect(page).toContain('{appliedSearch ? (');
  });

  it('restarts paging when the search changes', () => {
    expect(count('setPage(1)')).toBe(2);
  });

  it('carries the search on the request and on the cache key', () => {
    expect(hook).toContain("if (filter.search) params.set('search', filter.search)");
    expect(hook).toContain("filter.search ?? 'all text'");
    expect(hook).toContain('readonly search?: string');
  });
});

describe('the one write the register makes', () => {
  it('offers the loss report from the queue’s policy, not from copy written here', () => {
    expect(page).toContain('cardActionsFor(status).find(');
    expect(page).toContain("action.kind === 'deactivate'");
    expect(page).not.toContain('>Deactivate<');
    expect(page).not.toContain('>Mark as lost<');
  });

  it('takes no other card write', () => {
    // The register lists cards that are past printing, past readiness and past the counter. A screen
    // that reprinted a card it says was handed over would contradict its own sentence, so each of
    // these is a write that belongs to a different desk and must not arrive here by accident.
    expect(count('useDeactivateCard')).toBe(2);
    expect(page).not.toContain('useReleaseCard');
    expect(page).not.toContain('usePrintRecord');
    expect(page).not.toContain('useMarkReady');
  });

  it('pairs the card with the credential it was tagged with', () => {
    // Ruled on 2026-11-24: "marks the RFID and the Student ID as lost", and the owner chose to reuse
    // the two existing writes rather than grow a `lost` card status or a migration. The card moves
    // first because it is the fact the register is about, and because its refusal - an open
    // replacement request - should stop the pair before the credential is touched.
    expect(count('useReportRfidLost')).toBe(2);
    expect(page).toContain('withdraw.mutate(');
    expect(page).toContain('loseCredential.mutate(');
    expect(page.indexOf('withdraw.mutate(')).toBeLessThan(page.indexOf('loseCredential.mutate('));
    expect(page).toContain('const assignmentId = item.rfidAssignmentId;');
  });

  it('only reaches for a credential the row says is live', () => {
    // The queue row carries the assignment's id and nothing else about it, so an untagged holder gets
    // one write, and the sentence the office reads afterwards says so.
    expect(page).toContain('if (!assignmentId) {');
    expect(page).toContain('No RFID credential was on the holder.');
  });

  it('says so when only one of the two writes landed', () => {
    // The card cannot be un-withdrawn from here, so a failed credential write is not a reason to hide
    // the panel: the retry restates the withdrawal - the backend answers `already_deactivated` - and
    // takes another run at the tag. Silence would leave the office believing both were lost.
    expect(page).toContain("credentialFailed ? 'the RFID credential' : 'this card'");
    expect(page).toContain('The card is already withdrawn, so confirming again only retries the');
    expect(page).toContain('disabled={isWorking}');
  });

  it('puts the withdrawal behind a confirmation, because it cannot be taken back from here', () => {
    expect(page).toContain('function confirmAction(');
    expect(page).toContain('{targeted ? (');
    expect(page).toContain('Confirm ${targeted.label.toLowerCase()}');
  });

  it('says why a closed row has no buttons', () => {
    expect(page).toContain('cardNoteFor(item.status)');
  });
});

describe('what the register borrows and what it does not reach into', () => {
  it('says what the queue already says, and gains no hand-over column', () => {
    // The owner ruled the rows carry what the queue has. The read is the queue's own row, so no new
    // field is imported, and the only facts printed are the ones that line already carries. The one
    // RFID import is the credential's lost write, which the same owner asked for on 2026-11-24; a
    // year ago this file forbade the register from importing anything from that feature at all.
    expect(imports()).toContain("from '../../features/rfid/use-rfid'");
    expect(imports()).not.toContain('rfidKeys');
    expect(imports()).not.toContain('use-replacements');
    expect(page).toContain('item.rfidAssignmentId ? (');
    expect(page).toContain('label="RFID tagged"');
    expect(page).toContain('formatStatusLabel(item.status)} since');
  });

  it('reads no RFID register and writes no other credential ending', () => {
    // The card surface is not allowed to know a UID, and the endings belong to the credential ledger.
    // The guard names the field as the register now spells it: since 2026-11-24 the number is shown
    // whole there, so a card screen that pulled it in would carry the field under this exact name.
    expect(page).not.toContain('useRfidAssignments');
    expect(page).not.toContain('useRfidCardInventory');
    expect(page).not.toContain('uidDisplay');
    expect(page).not.toContain('rfidKeys');
    expect(page).not.toContain('useRetireRfidAssignment');
    expect(page).not.toContain('useReplaceRfidAssignment');
    expect(page).not.toContain('useAssignRfid');
  });
});

function count(needle: string): number {
  return page.split(needle).length - 1;
}
