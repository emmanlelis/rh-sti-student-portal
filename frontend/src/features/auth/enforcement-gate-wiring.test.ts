import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * Where the enforced portal is decided in the interface, and what it must never reach.
 *
 * `ADMIN_TOTP_REQUIRED` is a server rule: an unbound administrator's requests are refused by the gate in
 * `api/router.ts` whether or not a single line of this file exists. What is decided here is whether the
 * office can *see* the rule and answer it - because a deployment that turns enforcement on without a way out
 * shows its registrar a menu where every section says 403, with no screen to fix it and no explanation of
 * what to do. So the redirect, its destination and the fact that the destination is reachable are properties
 * worth pinning.
 *
 * The files are read as text because there is no DOM runner in this workspace, and because the failures these
 * rules catch are structural: a guard wrapped around the enrollment route (the key left inside the room), a
 * redirect ordered before the role check (a student bounced to an administrator's screen), a flag invented
 * locally instead of read from `/auth/me` (a client that decides for itself whether it is protected). Each of
 * those is an edit to JSX or to a hook's return value, and each reads as working until the day it locks
 * somebody out.
 *
 * What is deliberately not asserted: the wording on the enrollment page beyond the one sentence that has to be
 * true, and any rendered output. The panel's behaviour - key, picture, code box, and the rule that nothing is
 * written until a code matches - is pinned by `../pages/admin/admin-totp-wiring.test.ts`, which the page here
 * reuses rather than re-implements.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const GUARD = sourceOf('../../components/auth/ProtectedRoute.tsx');
const APP = sourceOf('../../App.tsx');
const SESSION = sourceOf('./session.tsx');
const PAGE = sourceOf('../../pages/admin/EnrollAuthenticatorPage.tsx');
const STUDENT_ROOT = sourceOf('../../surface/root-student.tsx');

/** Statements compared in order, with the comments taken out first. */
function flat(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/\/\/[^\n]*/gu, '')
    .replace(/\s+/gu, ' ');
}

const FLAT_GUARD = flat(GUARD);

/** At what position, or -1. Used to pin the order of the guard's branches. */
function at(source: string, needle: string): number {
  const index = source.indexOf(needle);
  if (index === -1) throw new Error(`The source has no "${needle}".`);
  return index;
}

describe('the guard that sends an administrator to bind a device', () => {
  it('names one address, and reaches it without importing the screen', () => {
    expect(GUARD).toContain("export const ADMIN_ENROLLMENT_PATH = '/admin/enroll-authenticator'");
    // The path and not the component: `ProtectedRoute` is shared with the student surface, and an import of
    // an administrator's page here would drag the admin module graph into the public bundle.
    expect(GUARD).not.toContain('pages/admin');
    expect(STUDENT_ROOT).not.toContain('enroll-authenticator');
  });

  it('fires only for an administrator on a deployment that asks, and only without a device', () => {
    expect(FLAT_GUARD).toContain("if (role === 'admin' && adminTotpRequired && !user.totpEnabled)");
    expect(FLAT_GUARD).toContain(`<Navigate to={ADMIN_ENROLLMENT_PATH} replace />`);
  });

  it('asks last, after the visitor has been established as this role', () => {
    // Order is the whole of the difference between "your account needs a device" and "you are in the wrong
    // building": a student who reaches an administrator's guard is sent to their own home screen, and only an
    // administrator whose deployment enforces the binding is offered the panel.
    expect(at(FLAT_GUARD, 'if (user.role !== role)')).toBeLessThan(
      at(FLAT_GUARD, "if (role === 'admin' && adminTotpRequired"),
    );
    // And after the signed-out branch, so an expired session goes to the form rather than to an enrollment
    // screen that has no session to enroll from.
    expect(at(FLAT_GUARD, "if (status === 'signedOut' || !user)")).toBeLessThan(
      at(FLAT_GUARD, "if (role === 'admin' && adminTotpRequired"),
    );
  });
});

describe('the enrollment address itself', () => {
  it('is registered once, and outside the guard that points at it', () => {
    expect(flat(APP)).toContain(
      '<Route path={ADMIN_ENROLLMENT_PATH} element={<EnrollAuthenticatorPage />} />',
    );
    expect(APP.match(/ADMIN_ENROLLMENT_PATH/gu)).toHaveLength(2); // the import and this one route

    // Wrapping it would be a loop with a friendly face: the guard sends an unbound account here, and a guard
    // here would send it back to itself.
    expect(APP).not.toMatch(/<ProtectedRoute[^>]*>\s*<EnrollAuthenticatorPage/u);
  });

  it('is the page for an administrator, and sends everyone else somewhere they belong', () => {
    const page = flat(PAGE);

    expect(page).toContain(
      "if (user.role !== 'admin') { return <Navigate to={homePathFor(user.role)}",
    );
    expect(page).toContain("if (user.totpEnabled) { return <Navigate to={homePathFor('admin')}");
    expect(page).toContain('`/login?next=${encodeURIComponent(ADMIN_ENROLLMENT_PATH)}`');
  });

  it('binds through the section that already owns the panel, and costs this browser its session', () => {
    // One enrollment panel in the app. A second implementation is a second place the key could be shown,
    // cached or written down, and the screen's only promise is that the code the office types is checked
    // before anything about the account changes.
    expect(PAGE).toContain("import { EnrollPanel } from './AdminAccountsPage';");
    expect(PAGE).not.toContain('/api/v1/auth/totp');

    // ...and forwards the key and code that confirm enrollment.
    expect(flat(PAGE)).toContain('function confirm(secret: string, code: string)');
    expect(flat(PAGE)).toContain('{ secret, code }');

    // The write closed every login the password alone had opened, this one included, so the bound panel
    // does not walk the caller into the dashboard on a token that can no longer be refreshed: it names the
    // cost and signs the client out. The next entry is a password *and* a code, and `user.totpEnabled`
    // then carries them past the guard above it rather than bouncing them back here.
    expect(flat(PAGE)).toContain("onSuccess: () => { setMode('bound'); }");
    expect(PAGE).toContain('onClick={() => void signOut()}');
    expect(PAGE).not.toContain('void refresh()');
  });
});

describe('the rule is read from the server, never assumed', () => {
  it('arrives on the session response and nowhere else', () => {
    // `/auth/me` is exempt from the gate, which is what lets the client learn the rule while every
    // administrator request around it is refused. A separate config endpoint would be a second answer.
    expect(SESSION.match(/adminTotpRequired: me\.adminTotpRequired/gu)).toHaveLength(3);
    expect(SESSION).not.toContain('/auth/config');
    expect(SESSION).not.toContain('/auth/settings');
  });

  it('is false until a server says otherwise, and is never written true locally', () => {
    expect(SESSION).toContain('adminTotpRequired: false,');
    expect(SESSION).not.toContain('adminTotpRequired: true');
  });
});
