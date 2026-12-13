import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * That the office's own credential screen asks for one thing, sends it to one account, and costs the
 * session that sent it.
 *
 * Nothing here renders: the section is two boxes, so what can go wrong is invisible in a screenshot and
 * visible in the source - that a third box for the old password crept back in, that the write grew a
 * target field and stopped meaning "your own account", that the screen stayed open on a token the
 * server had just killed, or that the rules moved out of the shared reset model and became a second
 * opinion about what a good secret is. Those are all JSX and hook edits, so the files are read as text.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const PAGE = sourceOf('./AdminAccountsPage.tsx');
const FLAT = PAGE.replace(/\s+/g, ' ');
const HOOK = sourceOf('../../features/admin-accounts/use-admin-accounts.ts');

describe('what the screen sends', () => {
  it('names the admin reset route and nothing else', () => {
    expect(HOOK).toContain("'/api/v1/auth/admin/reset-password'");
    expect(HOOK).toContain('apiPost<');
  });

  it('carries the new secret and no target', () => {
    // The account is whoever's token opened the request, which is a property of the route. The moment a
    // body field could name somebody else, this screen would be an admin-management surface.
    expect(HOOK).toContain('{ password },');
    expect(HOOK).not.toContain('userId');
    expect(HOOK).not.toContain('studentId');
  });

  it('asks for the secret it is replacing never at all', () => {
    // Two password boxes on the screen, both for the new value: the office's token is the authority.
    expect(PAGE.split('type="password"').length - 1).toBe(2);
    expect(PAGE).not.toContain('currentPassword');
    expect(PAGE).not.toContain('oldPassword');
  });

  it('tells the browser to forget what was typed', () => {
    // `new-password` on both boxes, so the manager offers the old office secret rather than the one
    // somebody is about to type into a screen that will sign them out.
    expect(PAGE.split('autoComplete="new-password"').length - 1).toBe(2);
  });
});

describe('what the screen does with the answer', () => {
  it('signs this browser out when the write succeeds', () => {
    // The server revoked the session that made the call, so the only honest thing left on screen is the
    // sign-in form. No notice, no cache refresh: a list request with a dead token is the bug.
    expect(FLAT).toContain('reset.mutate(password, { onSuccess: () => void signOut() });');
    expect(PAGE).toContain('const { user, signOut, refresh } = useSession();');
  });

  it('refreshes no list, because there is no list to refresh', () => {
    expect(PAGE).not.toContain('useQuery');
    expect(HOOK).not.toContain('useQuery');
    expect(HOOK).not.toContain('apiGet');
    expect(PAGE).not.toContain('useAccountList');
  });

  it('drops the typed secret when the panel closes', () => {
    // The values live inside `ResetPanel`, which unmounts, and the mutation's own error - which carries
    // the refusal sentence, not the secret - is reset with it.
    expect(PAGE).toContain('{open ? (');
    expect(PAGE).toContain('function ResetPanel');
    expect(FLAT).toContain('function close(): void { reset.reset(); setOpen(false); }');
  });
});

describe('whose rule the boxes obey', () => {
  it('asks the shared reset model rather than holding a second opinion', () => {
    expect(PAGE).toContain("from '../../features/accounts/password-reset-model'");
    expect(PAGE).toContain('validateReset(form)');
    expect(PAGE).toContain('canSubmitReset(form)');
    expect(PAGE).toContain('useState<ResetForm>(EMPTY_RESET_FORM)');
  });

  it('quotes the shared length in the sentence about it', () => {
    expect(PAGE).toContain("from '@rh-sti/shared'");
    expect(PAGE).toContain('PASSWORD_MIN_LENGTH');
  });
});
describe('Master Administrator controls', () => {
  it('hides account mutations from regular Admins and hides Master status controls', () => {
    expect(PAGE).toContain('canManage={user?.isMasterAdmin ?? false}');
    expect(PAGE).toContain('{!canManage || off || list.isError ? null : (');
    expect(PAGE).toContain('{adding && canManage ? (');
    expect(PAGE).toContain('!canManage || row.isMasterAdmin');
    expect(HOOK).toContain('readonly isMasterAdmin: boolean;');
  });
});

describe('what the section says about itself', () => {
  it('is no longer a placeholder', () => {
    expect(PAGE).not.toContain('not built yet');
    expect(PAGE).not.toContain('<EmptyPanel>');
  });

  it('names whose credential it settles, and whose it cannot reach', () => {
    expect(PAGE).toContain('Reset password');
    expect(FLAT).toContain(
      "This screen sets a new password for the account you are signed in as, and for nobody else's.",
    );
    expect(PAGE).toContain('db:provision-admin');
  });
});
