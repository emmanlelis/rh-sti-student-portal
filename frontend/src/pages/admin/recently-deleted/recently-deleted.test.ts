import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * That the three shelves of Recently Deleted are the three the office is told about.
 *
 * The section was one folder for applications until 2026-11-30, when the owner asked for accounts and
 * retired cards beside it. Two of those three had never had a read surface at all, so the risk this file
 * holds against is the one a source-contract test can see and a hook test cannot: a panel that exists but
 * is mounted by nobody, a bar that lists a shelf it does not render, and - the expensive one - a write
 * that turns up on a screen the ruling kept read-only. Two rulings that same day moved where that line
 * sits: the retired shelf got an eraser, and the accounts ledger got both moves, because a delete now
 * hides a student instead of destroying them and this is the only screen that can undo it.
 *
 * The hooks' own request shapes belong beside their types; the deletion and retirement writes are proved
 * by the backend suites. What is proved here is placement, and the invalidations that keep a shelf from
 * showing the row it just took away.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const SHELL = sourceOf('../RecentlyDeletedPage.tsx');
const ACCOUNTS = sourceOf('./DeletedAccountsPanel.tsx');
const APPLICATIONS = sourceOf('./DeletedApplicationsPanel.tsx');
const RETIRED = sourceOf('./RetiredCardsPanel.tsx');
const RAIL = sourceOf('../../../components/layout/AppShell.tsx');
const ACCOUNT_HOOKS = sourceOf('../../../features/accounts/use-accounts.ts');
const RFID_HOOKS = sourceOf('../../../features/rfid/use-rfid.ts');

/** How many times a source says a string - one mount site is a different claim from `contains`. */
function countOf(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

describe('one section, three shelves', () => {
  it('renames the rail entry and keeps the path it has always had', () => {
    // The section grew a third wider than applications, so the menu says what it now holds. The path is
    // untouched on purpose: the office bookmarks it, and a renamed route reads as a broken app.
    expect(RAIL).toContain("{ to: '/admin/recently-deleted', label: 'Recently Deleted' }");
    expect(countOf(RAIL, "'/admin/recently-deleted'")).toBe(1);
    expect(RAIL).not.toContain("label: 'Recently Deleted applications'");
  });

  it('offers exactly the three names the owner ruled, in order', () => {
    expect(SHELL).toContain(
      "export const DELETED_TABS = [\n  { value: 'applications', label: 'Recently Deleted applications' },\n  { value: 'accounts', label: 'Recently Deleted accounts' },\n  { value: 'rfid', label: 'Recently Deleted RFID' },\n] as const;",
    );
  });

  it('mounts each tab it lists, and only the open one', () => {
    for (const panel of ['DeletedApplicationsPanel', 'DeletedAccountsPanel', 'RetiredCardsPanel']) {
      expect(countOf(SHELL, `<${panel} setNotice={setNotice} />`)).toBe(1);
    }

    // One chain, so a second screen cannot be read behind the open one: the tab bar is what stopped the
    // register scrolling four lists into one page, and a panel mounted twice would undo it.
    expect(SHELL).toContain("{tab === 'applications' ? (");
    expect(SHELL).toContain(") : tab === 'accounts' ? (");
    expect(SHELL).toContain(') : (\n        <RetiredCardsPanel');
  });

  it('rides the open shelf in the URL and defaults to the folder the section started with', () => {
    expect(SHELL).toContain("const TAB_PARAM = 'tab';");
    expect(SHELL).toContain('const TAB_VALUES: readonly string[] = DELETED_TABS.map');
    expect(SHELL).toContain(
      "return TAB_VALUES.includes(raw ?? '') ? (raw as DeletedTab) : 'applications';",
    );
    expect(SHELL).toContain('const [searchParams, setSearchParams] = useSearchParams();');

    // A value the bar does not list falls back rather than rendering nothing, the way the register's does.
    expect(countOf(SHELL, 'tabFromSearch(searchParams.get(TAB_PARAM))')).toBe(1);
  });

  it('says what the section is, once, and hands each panel the notice to clear', () => {
    // The heading is what the renamed rail entry promises, and it appears once: the tab labels say
    // "Recently Deleted <thing>", so a second bare heading would mean a shelf claiming the whole section.
    expect(SHELL.match(/<h1[^>]*>\s*Recently Deleted\s*<\/h1>/gu)).toHaveLength(1);
    expect(SHELL).toContain('aria-label="Recently Deleted sections"');
    expect(SHELL).toContain('aria-current={candidate.value === tab ?');

    for (const panel of [ACCOUNTS, APPLICATIONS, RETIRED]) {
      expect(panel).toContain('readonly setNotice: (notice: string | null) => void;');
    }
  });
});

describe('each shelf reads its own record', () => {
  it('asks the two reads that had no screen before this section', () => {
    // The ledger was written from the day the delete existed and read by nothing; a retired card was
    // reachable only as an inventory filter sorted by registration date. Both are their own route now.
    expect(ACCOUNT_HOOKS).toContain('apiGet<WireDeletedAccountList>(`/api/v1/account-deletions?');
    expect(RFID_HOOKS).toContain('apiGet<WireRetiredRfidCardList>(`/api/v1/rfid-cards/retired?');

    expect(ACCOUNTS).toContain('useDeletedAccounts(page)');
    expect(RETIRED).toContain('useRetiredRfidCards(page)');
  });

  it('names the office account behind each act, and says so when it cannot', () => {
    for (const panel of [ACCOUNTS, RETIRED]) {
      // One sentence for both shelves, so a deletion and a retirement cannot disagree about what a
      // missing administrator means: the act stays on the record, the name does not.
      expect(panel).toContain('<OrderedBy');
    }

    expect(ACCOUNTS).toContain('verb="Deleted"');
    expect(ACCOUNTS).toContain('item.deletedByFullName');
    expect(RETIRED).toContain('verb="Retired"');
    expect(RETIRED).toContain('card.retiredByFullName');
    expect(sourceOf('./deleted-parts.tsx')).toContain(
      'the office account behind it is no longer on file',
    );
  });

  it('gives the ledger both moves, and the retired shelf only the erase', () => {
    // This pin has been rewritten twice in one day, and the shape of the ruling is what it holds rather
    // than the sentence. The section opened read-only; the owner's first Delete forever ruling moved the
    // line and gave the retired cards an eraser; the second ruling - a delete hides, it does not destroy
    // - made this tab the only place a withdrawn account comes back or goes for good. A looser test
    // would pass with either button missing, and one written as `contains('Restore')` would pass on the
    // prose that explains the button.
    expect(APPLICATIONS).toContain('useRestoreRequest()');
    expect(APPLICATIONS).toContain('usePurgeRequest()');

    expect(RETIRED).toContain('usePurgeRfidCard()');
    expect(RETIRED).toContain('TwoStepButton');
    expect(RETIRED).toContain('actionLabel="Delete forever"');
    expect(RETIRED).not.toContain('useRestore');
    expect(RETIRED).toContain("'visitor pass', 'visitor passes'");

    expect(ACCOUNTS).toContain('useAccountRestore()');
    expect(ACCOUNTS).toContain('useAccountPurge()');
    expect(ACCOUNTS).toContain('actionLabel="Delete forever"');
    expect(ACCOUNTS).toContain('PURGE_CONSEQUENCE');
    expect(ACCOUNTS).toContain('purgeNotice(item.fullName, item.studentNumber, result)');
  });

  it('offers the two moves only where there is a student row left to act on', () => {
    // An entry is not the same claim as a row. The ledger keeps its line through an erasure, and a
    // withdrawal written before the soft delete existed names a student who is already gone, so a
    // Restore here would be a button the API answers with a 404. `restorable` is the server's answer to
    // that question and the panel splits on it rather than guessing from the badge.
    expect(ACCOUNTS).toContain('{item.restorable ? (');
    expect(ACCOUNTS).toContain('ERASED_NOTE');
    expect(ACCOUNTS).toContain('no account left to bring back');
    expect(ACCOUNTS).toContain('SHELF_NOTE');
  });

  it('keeps one act per row in flight and reports against the row it was pressed on', () => {
    // Twenty rows share one mutation object each, so both buttons on a row disable while either act is
    // running, and the spinner and the error panel are keyed to `variables.studentId` - otherwise a
    // restore on the first student would print "Restoring…" on the fifth.
    expect(ACCOUNTS).toContain('disabled={restore.isPending || purge.isPending}');
    expect(ACCOUNTS).toContain('restore.variables?.studentId === item.studentId');
    expect(ACCOUNTS).toContain('purge.variables?.studentId === item.studentId');
    expect(ACCOUNTS).toContain('<ErrorPanel error={restore.error} context="the restore" />');

    // Each act clears the other's state before it starts, the way the two panels on Account Management
    // do: an erase confirmed after a restore has already landed would destroy a row just brought back.
    expect(ACCOUNTS).toContain('purge.reset();\n    restore.mutate(');
    expect(ACCOUNTS).toContain('restore.reset();\n    purge.mutate(');
  });

  it('bounds each list with the same pager and none of the RFID register’s parts', () => {
    // The three shelves are pages of the same section, so they page the same way. They are not screens
    // of the RFID register, and importing its file would tie a deletion tab to a card module's helpers.
    for (const panel of [ACCOUNTS, APPLICATIONS, RETIRED]) {
      expect(panel).toContain("from './deleted-parts'");
      expect(panel).not.toContain('rfid-parts');
    }

    expect(countOf(sourceOf('./deleted-parts.tsx'), 'export function Pager(')).toBe(1);
  });
});

describe('a shelf refreshes from the act that empties it', () => {
  it('drops a deleted account from the ledger list on the click that deleted it', () => {
    expect(ACCOUNT_HOOKS).toContain(
      'void queryClient.invalidateQueries({ queryKey: accountKeys.deleted });',
    );
    expect(ACCOUNT_HOOKS).toContain("deleted: ['account-deletions'] as const");
  });

  it('sends the two account moves to the routes that answer, and knocks on both lists', () => {
    // The verbs are the ruling: a withdrawal is a DELETE, its undo is a POST to a restore path, and the
    // erasure is a DELETE on a *different* path. Two doors with two rules read as one door with a mood if
    // a shelf picks the wrong one, and the typed result is the pin that the counts are being read back.
    expect(ACCOUNT_HOOKS).toContain(
      'apiPost<{ restored: true }>(`/api/v1/students/${studentId}/restore`)',
    );
    expect(ACCOUNT_HOOKS).toContain(
      'apiDelete<WireAccountPurgeResult>(`/api/v1/students/${studentId}/purge`)',
    );

    // Both lists change for both acts - the roster gains or loses a row that never existed, and the shelf
    // loses the entry the office pressed on - so each of the three writes invalidates the pair. A restore
    // that only refreshed the roster would leave the button sitting on a row already back on the list.
    expect(
      countOf(ACCOUNT_HOOKS, 'void queryClient.invalidateQueries({ queryKey: accountKeys.list });'),
    ).toBe(4);
    expect(
      countOf(
        ACCOUNT_HOOKS,
        'void queryClient.invalidateQueries({ queryKey: accountKeys.deleted });',
      ),
    ).toBe(3);
  });

  it('drops a retired card from the retired list on any register write', () => {
    expect(RFID_HOOKS).toContain(
      'void queryClient.invalidateQueries({ queryKey: rfidKeys.retired });',
    );
    expect(RFID_HOOKS).toContain("retired: ['rfid-cards-retired'] as const");
  });

  it('sends the card erasure to the route that answers with a receipt, not to the bare delete', () => {
    // `/rfid-cards/:id` is the ordinary removal and `/rfid-cards/:id/purge` is this one, and the shelf
    // has to ask for the second: two doors with two rules read as one door with a mood if a screen
    // picks the wrong verb. The typed result is the pin that it is the counts being read back.
    expect(RFID_HOOKS).toContain(
      'apiDelete<WireRfidCardPurgeResult>(`/api/v1/rfid-cards/${cardId}/purge`)',
    );

    // One erasure takes rows off the register, the assignment ledger, the visitor book and the print
    // desk's queue together, so the shelf's write knocks on all of them - the shared mutation is
    // where that happens, and routing it anywhere else would leave the erased card on screen.
    expect(RFID_HOOKS).toContain('export function usePurgeRfidCard() {\n  return useRfidMutation(');
  });
});
