import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { otpauthMatrix } from '../../features/admin-accounts/totp-qr';

/**
 * That the enrollment panel proves a key works before it stores one, and never lets the key out.
 *
 * This section is the only place in the app where a secret is written by hand, and the two failures that
 * matter do not look like failures: a picture that decodes to a code the server will not accept, which
 * the administrator discovers from outside the account, and a binding the panel assumed rather than one
 * the API made, which shows up as a login that suddenly demands a device nobody bound. Both are JSX and
 * hook edits, so the files are read as text - and the third thing worth pinning, the size the picture is
 * drawn at, is arithmetic against the class the element actually carries.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const PAGE = sourceOf('./AdminAccountsPage.tsx');

/**
 * The page as one line, with the prose taken out first.
 *
 * The assertions below are about the order statements were written in, and a comment between two of them
 * is not a change to that order - so the docstrings, which are the reason the section is readable at all,
 * are stripped rather than worked around.
 */
const FLAT = PAGE.replace(/\/\*[\s\S]*?\*\//gu, '')
  .replace(/\/\/[^\n]*/gu, '')
  .replace(/\s+/gu, ' ');
const HOOK = sourceOf('../../features/admin-accounts/use-admin-totp.ts');
const FLAT_HOOK = HOOK.replace(/\s+/g, ' ');

/** One slice of a source file, from a signature to the next marker. */
function region(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  if (start === -1) throw new Error(`The source has no "${from}".`);

  const end = source.indexOf(to, start + from.length);
  return end === -1 ? source.slice(start) : source.slice(start, end);
}

const ENROLL = region(PAGE, 'function EnrollPanel', '/**\n * The symbol at a fixed');
const PICTURE = region(PAGE, 'function QrPicture', '/**\n * One 6-digit box');

/** The URI `/auth/totp/setup` answers with for an office address. */
function enrollmentUri(account: string): string {
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const label = encodeURIComponent(`RH-STI Registrar:${account}`);
  const query = new URLSearchParams({
    secret,
    issuer: 'RH-STI Registrar',
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });

  return `otpauth://totp/${label}?${query.toString()}`;
}

/**
 * CSS pixels of black square the element actually paints, read out of its Tailwind classes.
 *
 * The scale is 4 px per step, and preflight's `box-border` puts the padding inside the width, so a
 * `h-56 … p-2` box paints 224 - 16 = 208 px of symbol. Reading the class rather than writing the number
 * down is the point: the day somebody retunes the panel, this arithmetic moves with it.
 */
function symbolPx(): number {
  const side = Number(/h-(\d+) w-(\d+)/u.exec(PICTURE)?.[1]);
  const padding = Number(/p-(\d+)/u.exec(PICTURE)?.[1]);
  if (!Number.isInteger(side) || !Number.isInteger(padding)) {
    throw new Error('The enrollment picture no longer carries a Tailwind size and padding.');
  }

  return side * 4 - padding * 4 * 2;
}

describe('what the panel sends', () => {
  it('names the three enrollment routes and no fourth', () => {
    expect(HOOK).toContain("'/api/v1/auth/totp/setup'");
    expect(HOOK).toContain("'/api/v1/auth/totp/enable'");
    expect(HOOK).toContain("'/api/v1/auth/totp/disable'");
    expect(HOOK).not.toContain('/totp/reset');
    expect(HOOK).not.toContain('/totp/remove');
  });

  it('asks for a key by sending nothing', () => {
    // No body, because there is nothing the caller could legitimately choose yet. The key arrives from
    // the server, and the only write is the one that follows a matching code.
    expect(HOOK).toContain("apiPost<TotpSetup>('/api/v1/auth/totp/setup')");
    expect(HOOK.match(/apiPost</gu)).toHaveLength(3);
  });

  it('sends only the key and code to the call that stores it', () => {
    expect(FLAT_HOOK).toContain("'/api/v1/auth/totp/enable', input");
    expect(FLAT_HOOK).toContain('input: { secret: string; code: string }');
    expect(FLAT_HOOK).not.toContain('grant');
    expect(FLAT_HOOK).toContain("'/api/v1/auth/totp/disable', { code, }");
    expect(FLAT_HOOK).not.toContain("disable', { secret");
  });

  it('caches nothing, because the key is not a value to keep', () => {
    expect(HOOK).not.toContain('useQuery');
    expect(HOOK).not.toContain('queryKey');
    expect(HOOK).not.toContain('invalidateQueries');
    expect(HOOK).not.toContain('setQueryData');
    expect(PAGE).not.toContain('queryClient');
  });

  it('writes only through its hooks', () => {
    expect(PAGE).not.toContain('apiPost');
    expect(PAGE).not.toContain('fetch(');
  });
});

describe('what the panel shows beside the picture', () => {
  it('draws the URI from the same response it prints the key from', () => {
    // The panel's whole promise is that the square and the characters under "or enter the key by hand"
    // are the same secret. Two sources for those two facts is how a binding ends up half-usable.
    expect(ENROLL).toContain('const data = setup.data;');
    expect(ENROLL).toContain('<QrPicture uri={data.uri} />');
    expect(ENROLL).toContain('{data.secret}');
    expect(ENROLL).toContain('onSubmit={(code) => onConfirm(data.secret, code)}');
  });

  it('never puts the key somewhere it can be read back out', () => {
    // Not a field (autofill), not a clipboard (a shared machine), not storage (the next person's tab),
    // not a download (a file in the school's folder). The panel shows it for one scan and forgets it.
    expect(ENROLL).not.toContain('value={data.secret}');
    expect(PAGE).not.toContain('navigator.clipboard');
    expect(PAGE).not.toContain('localStorage');
    expect(PAGE).not.toContain('sessionStorage');
    expect(PAGE).not.toContain('download');
  });

  it('leaves at least three pixels for every module of the office key', () => {
    const modules = otpauthMatrix(enrollmentUri('registrar.office@rh-sti.edu.ph')).modules;

    expect(symbolPx() / modules).toBeGreaterThanOrEqual(3);
    expect(PICTURE).toContain('viewBox={`0 0 ${matrix.modules} ${matrix.modules}`}');
    expect(PICTURE).toContain('<path d={qrPathData(matrix)} fill="#000" />');
  });

  it('still leaves three pixels for the longest address the office could be given', () => {
    // A longer address is a denser symbol rather than an error, so the box has to absorb it. This is the
    // number that moves first if the recovery level or the issuer string grows.
    const modules = otpauthMatrix(
      enrollmentUri('registrar.office.front.desk.secondary@rh-sti.edu.ph'),
    ).modules;

    expect(symbolPx() / modules).toBeGreaterThanOrEqual(3);
  });
});

describe('what authorizes the write the panel asks for', () => {
  it('confirms the key with a code and does not request a manual grant', () => {
    expect(ENROLL).not.toContain('grant');
    expect(ENROLL).toContain('errorContext="the enrollment"');
    expect(FLAT).toContain('function confirm(secret: string, code: string): void { enable.mutate(');
    expect(FLAT_HOOK).toContain('mutationFn: (input: { secret: string; code: string })');
    expect(HOOK).not.toContain('db:grant-totp');
  });
});

describe('what finishing, undoing and walking away cost', () => {
  it('signs this browser out when the device is bound', () => {
    // The write that stores the key revokes every session opened on the password alone, this one first of
    // all. Re-reading the account instead would leave a header claiming a second factor over a cookie the
    // server has already killed, and a dashboard that drops the office mid-task at the token's expiry.
    expect(FLAT).toContain('onSuccess: () => { close(); onBound(); }');
    expect(FLAT).toContain('onBound={() => void signOut()}');
    expect(FLAT).toContain('onRemoved={() => void signOut()}');
    expect(PAGE).toContain('const { user, signOut } = useSession();');
    // ...and the operator is told before the write, not after the door shuts.
    expect(ENROLL).toContain('signs out every browser working on this account');
  });

  it('signs this browser out when the device is removed', () => {
    // The endpoint revokes every session the account holds, including the one that just asked, so the
    // honest screen afterwards is the sign-in form - and holding a device is what reopens the account.
    expect(FLAT).toContain('onSuccess: () => { close(); onRemoved(); }');
    expect(FLAT).toContain('onRemoved={() => void signOut()}');
    expect(PAGE).toContain('disable.mutate(code, {');
  });

  it('leaves the account exactly as it was when the panel closes', () => {
    // Setup writes nothing, so an abandoned enrollment has no state to clean up - and the only cleanup
    // that matters is the three mutation results, which would otherwise reprint a spent key.
    expect(FLAT).toContain(
      "function close(): void { setup.reset(); enable.reset(); disable.reset(); setMode('idle'); }",
    );
    expect(FLAT).toContain("setMode('enroll'); setup.mutate();");
  });

  it('asks for a code before it stores, and before it deletes', () => {
    // Two boxes, one rule: nothing changes about the account until the caller proves the device - in the
    // direction that the key works, and in the direction that it still belongs to somebody.
    expect(PAGE.split('<CodePanel').length - 1).toBe(2);
    expect(FLAT).toContain('disabled={pending || code.length !== 6}');
    expect(FLAT).toContain("setCode(''); onSubmit(code);");
    expect(PAGE).toContain('title="Remove the bound device?"');
  });

  it('reads its own state from the session it is standing in', () => {
    expect(FLAT).toContain('bound={user?.totpEnabled ?? false}');
    expect(PAGE).toContain('<h2 className="text-sm font-semibold text-ink">Authenticator</h2>');
  });
});
