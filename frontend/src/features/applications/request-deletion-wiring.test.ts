import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * That the delete, the folder and the purge are wired to the screens the office is told about.
 *
 * The hooks' request shapes are proved beside `types.ts`, and the two powers themselves by the
 * backend suites. What a unit test of a hook cannot see is placement: a button that exists but sits on
 * no screen is not offered, a route that exists but appears in no menu is not found, and - the one
 * that would matter most - a *purge* affordance that wandered onto the review queue would destroy a
 * request from a screen whose whole job is to look at it. None of that is reachable without a DOM, so
 * the sources are read as text and the assertions are about who imports whom and which path renders
 * which page.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const APP = sourceOf('../../App.tsx');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');
const QUEUE = sourceOf('../../pages/admin/ReviewQueuePage.tsx');
const PRINT_DESK = sourceOf('../../pages/admin/PrintIdPage.tsx');
const FOLDER = sourceOf('../../pages/admin/recently-deleted/DeletedApplicationsPanel.tsx');
const DELETE_ACTION = sourceOf('../../components/applications/RequestDeleteAction.tsx');
const TWO_STEP = sourceOf('../../components/ui/TwoStepButton.tsx');
const HOOKS = sourceOf('./use-request-deletion.ts');

/** How many times a source says a string - one render site is a different claim from `contains`. */
function matchesOf(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

/** Where the desk used to open its delete block, and where it used to render the one button. */
const DESK_GUARD = '{deletable.length > 0 ? (';
const DESK_SITE = PRINT_DESK.indexOf('<RequestDeleteAction');

/** Every `.ts`/`.tsx` source under `src`, as paths relative to it. */
function sourceFiles(): string[] {
  function walk(directory: string): string[] {
    return readdirSync(new URL(directory, import.meta.url), { withFileTypes: true }).flatMap(
      (entry) => {
        const path = `${directory}${entry.name}`;
        if (entry.isDirectory()) return walk(`${path}/`);
        return /\.(ts|tsx)$/u.test(entry.name) && !entry.name.includes('.test.') ? [path] : [];
      },
    );
  }

  return walk('../../').map((path) => path.slice('../../'.length));
}

/** Which sources name a symbol - enough to say where an affordance is offered from. */
function filesNaming(symbol: string): string[] {
  return sourceFiles()
    .filter((file) =>
      sourceOf(`../../${file}`)
        .split('\n')
        .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
        .join('\n')
        .includes(symbol),
    )
    .sort();
}

describe('the folder is reachable', () => {
  it('routes /admin/recently-deleted to the page behind the admin guard', () => {
    expect(APP).toMatch(
      /path="\/admin\/recently-deleted"[\s\S]{0,120}<ProtectedRoute role="admin">\s*<RecentlyDeletedPage/,
    );
  });

  it('offers it to the office, and to nobody else', () => {
    expect(SHELL).toContain("{ to: '/admin/recently-deleted', label: 'Recently Deleted'");

    const adminStart = SHELL.indexOf('admin: [');
    const adminNav = SHELL.slice(adminStart, SHELL.indexOf('],', adminStart));
    const studentStart = SHELL.indexOf('student: [');
    const studentNav = SHELL.slice(studentStart, SHELL.indexOf('],', studentStart));

    expect(adminNav).toContain("'/admin/recently-deleted'");
    expect(studentNav).not.toContain('recently-deleted');
  });
});

describe('Delete is offered where a request is worked on', () => {
  it('sits on the review queue, and is now offered from nowhere else', () => {
    expect(matchesOf(QUEUE, '<RequestDeleteAction')).toBe(1);
  });

  // The desk used to hold the delete as well: one button over a list of the student's requests, in a
  // block gated on nothing but the list being non-empty so that all three preparation branches offered
  // it. That placement was REMOVED on the owner's ruling of 2026-11-23 - the paperwork is set aside
  // from ID applications, and the desk prints - so the three tests that proved where the button sat
  // now prove that it does not. The list itself is still proved beside the selector that built it, in
  // `print-id/direct-preparation.test.ts`.

  it('renders no delete from the desk, in any branch', () => {
    expect(DESK_SITE).toBe(-1);
    expect(matchesOf(PRINT_DESK, 'RequestDeleteAction')).toBe(0);
  });

  it('gives the desk no list to render one from', () => {
    // The guard, the `deletable` list and the selector call all went with the button: a page that
    // still named the selector would be one line away from putting the delete back on the desk.
    expect(PRINT_DESK).not.toContain(DESK_GUARD);
    expect(PRINT_DESK).not.toContain('deletable');
  });

  it('says nothing from the desk about Recently Deleted', () => {
    // The two sentences under the button went the same round, for the same reason the button did.
    expect(PRINT_DESK).not.toContain('The requests this student has on file');
    expect(PRINT_DESK).not.toContain('comes back with one click from Recently Deleted');
  });

  it('asks through the two-press button, and sends the soft delete only', () => {
    expect(DELETE_ACTION).toContain('useDeleteRequest');
    expect(DELETE_ACTION).toContain('actionLabel="Delete"');
    expect(DELETE_ACTION).toContain('confirmLabel="Move to Recently Deleted"');
    // Nothing here destroys: the component that offers the first power is not allowed to reach the
    // second, which is why purge has no route to this file.
    expect(DELETE_ACTION).not.toMatch(/usePurgeRequest|useRestoreRequest/u);
  });

  it('does not offer the folder’s two powers from any other screen', () => {
    // Since the section split into three shelves on 2026-11-30, the applications body lives in its own
    // panel file, so the pin follows it there rather than staying on the page that only holds the bar.
    expect(filesNaming('usePurgeRequest')).toEqual([
      'features/applications/use-request-deletion.ts',
      'pages/admin/recently-deleted/DeletedApplicationsPanel.tsx',
    ]);
    expect(filesNaming('useRestoreRequest')).toEqual([
      'features/applications/use-request-deletion.ts',
      'pages/admin/recently-deleted/DeletedApplicationsPanel.tsx',
    ]);
  });
});

describe('the folder offers both ways out', () => {
  it('lists, restores and destroys through the four routes', () => {
    expect(HOOKS).toContain('apiGet<WireDeletedList>(`/api/v1/applications/deleted?');
    expect(HOOKS).toContain(
      'apiDelete<WireDeletionResult>(`/api/v1/applications/${applicationId}`)',
    );
    expect(HOOKS).toContain(
      'apiPost<WireDeletionResult>(`/api/v1/applications/${applicationId}/restore`)',
    );
    expect(HOOKS).toContain(
      'apiDelete<WirePurgeResult>(`/api/v1/applications/${applicationId}/purge`)',
    );
  });

  it('puts Restore one click away and Delete forever behind a question', () => {
    expect(FOLDER).toContain('useDeletedRequests(page)');
    expect(FOLDER).toContain('useRestoreRequest()');
    expect(FOLDER).toContain('usePurgeRequest()');
    expect(FOLDER).toContain('Restore');
    expect(FOLDER).toContain('actionLabel="Delete forever"');
    expect(FOLDER).toContain('danger');
  });

  it('says how far the erasure reaches before the button is pressed, not after the 409', () => {
    // The refusal is the server's to give and this screen does not second-guess it - but an operator
    // who learns from a red panel that a newer card is on the record has already spent the click, and
    // one who learns the erase takes the card with it has erased a card they meant to leave.
    expect(FOLDER).toContain('item.hasCard');
    expect(FOLDER).toContain('item.hasSuccessor');
    expect(FOLDER).toContain('item.hasOpenReplacement');
    // Not just the branch: the sentence an operator acts on. A note that named the wrong next move
    // would still satisfy a pin on the flag alone.
    expect(FOLDER).toContain('Delete the request that carries the newer card first.');
    expect(FOLDER).toContain('Reject or withdraw the replacement, then delete for good.');
  });

  it('shows what the request was doing when it was set aside', () => {
    expect(FOLDER).toContain('<StatusBadge');
    expect(FOLDER).toContain('item.deletedAt');
  });
});

describe('the two-press button sends nothing on the first press', () => {
  it('starts unarmed, and only the second button calls back', () => {
    expect(TWO_STEP).toContain('const [armed, setArmed] = useState(false);');

    const resting = TWO_STEP.slice(TWO_STEP.indexOf('if (!armed)'), TWO_STEP.indexOf('{error ?'));
    expect(resting).toContain('onClick={() => setArmed(true)}');
    expect(resting).not.toContain('onConfirm');
    expect(TWO_STEP).toContain('onClick={onConfirm}');
  });

  it('keeps the panel open with the refusal inside it', () => {
    // A panel that snapped shut on a 409 would hide the one sentence explaining why the request
    // cannot go - and the operator would press the button again to be told the same thing.
    expect(TWO_STEP).toContain('{error ? <ErrorPanel');
    expect(TWO_STEP.slice(TWO_STEP.indexOf('{error ?')).indexOf('setArmed(false)')).toBe(-1);
  });

  it('names the caches a move invalidates', () => {
    // The row leaves the queue, the student's list and the dashboard counts in the same click, so a
    // screen that kept its old answer would offer a request that is already away.
    expect(HOOKS).toContain("queryKey: ['review-queue']");
    expect(HOOKS).toContain("queryKey: ['my-applications']");
    expect(HOOKS).toContain('dashboardKeys.statistics');
    expect(HOOKS).toContain('deletedRequestKeys.list');
    // The desk's own reads, kept from the round when the desk offered the button and still needed after
    // the owner moved it out of Print ID on 2026-11-23: `idRecordKeys.list` is the prefix the desk's
    // card list *and* its Waiting-to-print work list sit under, and `applications-of-student` the
    // requests beside them. A request set aside from ID applications has to leave the desk's list on
    // the same click, not on the next poll.
    expect(HOOKS).toContain('queryKey: idRecordKeys.list');
    expect(HOOKS).toContain("queryKey: ['applications-of-student']");
  });

  it('refreshes the desk from the same click that moves the request', () => {
    // Placement is worth nothing if the press leaves the screen showing the row it deleted, so the
    // invalidation is proved where the delete lives - in the mutation, not in a page-level effect.
    const start = HOOKS.indexOf('export function useDeleteRequest');
    const deleteHook = HOOKS.slice(start, HOOKS.indexOf('/**', start));

    expect(deleteHook).toContain(
      'onSuccess: (result) => refreshAroundMove(queryClient, result.applicationId)',
    );
  });
});
