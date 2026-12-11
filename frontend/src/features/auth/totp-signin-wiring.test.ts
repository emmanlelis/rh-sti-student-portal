import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * That the second half of an administrator's sign-in spends a ticket and nothing else.
 *
 * The login flow now has two shapes, and which one a browser gets is decided by a row in a database the
 * client cannot see. Everything that can go wrong here is invisible in a screenshot: the challenge branch
 * quietly adopting a token the server never sent, the ticket being written somewhere that outlives the
 * tab, the code box keeping a spent number, or the password surviving the step it already lost. Those are
 * all JSX and hook edits, so the files are read as text and the order of the lines is what gets asserted.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const PAGE = sourceOf('../../pages/LoginPage.tsx');
const FLAT = PAGE.replace(/\s+/g, ' ');
const SESSION = sourceOf('./session.tsx');

/** One slice of a source file, from a signature to the next marker. */
function region(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  if (start === -1) throw new Error(`The source has no "${from}".`);

  const end = source.indexOf(to, start + from.length);
  return end === -1 ? source.slice(start) : source.slice(start, end);
}

const SIGN_IN = region(
  SESSION,
  'const signIn = useCallback(',
  'const completeSignIn = useCallback(',
);
const VERIFY = region(
  SESSION,
  'const completeSignIn = useCallback(',
  'const signUp = useCallback(',
);

describe('what a gated login hands back', () => {
  it('has no token in the shape at all', () => {
    // Not "we choose to ignore it" - the response type for a bound administrator has no field to read, so
    // a token would be a compile error rather than a line of code nobody noticed.
    const shape = region(SESSION, 'type MfaChallengeResponse = {', 'type LoginResponse');

    expect(shape).toContain('readonly mfaRequired: true;');
    expect(shape).toContain('readonly challenge: string;');
    expect(shape).not.toContain('accessToken');
    expect(shape).not.toContain('tokenType');
    expect(SESSION).toContain('type LoginResponse = AuthSessionResponse | MfaChallengeResponse;');
  });

  it('returns the ticket before anything is adopted', () => {
    // `adopt` is the only point where this browser holds a token. If the challenge branch could reach it,
    // a password alone would open an account whose binding is supposed to stop exactly that.
    expect(SIGN_IN).toContain("if ('mfaRequired' in response) {");
    expect(SIGN_IN.indexOf("kind: 'codeRequired'")).toBeLessThan(
      SIGN_IN.indexOf('adopt(response.accessToken)'),
    );
    expect(SIGN_IN).toContain('challenge: response.challenge');
    expect(SIGN_IN).toContain('expiresInSeconds: response.expiresInSeconds');
  });

  it('reports the binding as a fact about the account, not a setting', () => {
    expect(SESSION).toContain('readonly totpEnabled: boolean;');
  });
});

describe('what the second step sends', () => {
  it('names the verify route and sends the ticket untouched', () => {
    expect(VERIFY).toContain("'/api/v1/auth/totp/verify'");
    expect(VERIFY).toContain('{ challenge, code },');
  });

  it('sends it as an anonymous request, because there is no session to authenticate', () => {
    // The first call bought a ticket, not a token. A bearer-authenticated verify would be a second door
    // into the same account, and the one the binding was installed to close.
    expect(VERIFY).toContain('{ anonymous: true }');
    expect(VERIFY).not.toContain('password');
  });

  it('adopts a token only from what the code returns', () => {
    expect(VERIFY).toContain('adopt(session.accessToken)');
    expect(VERIFY.match(/adopt\(/gu)).toHaveLength(1);
  });
});

describe('what the screen does with each answer', () => {
  it('clears the password the moment it has bought a ticket', () => {
    // The field keeps the address - the operator may need to start over - and loses the secret that just
    // spent itself. Anything else leaves a password sitting on screen behind a code box.
    expect(PAGE).toContain("if (outcome.kind === 'codeRequired') {");
    expect(FLAT).toContain(
      "setPassword(''); setChallenge(outcome.challenge); setExpiresInSeconds(outcome.expiresInSeconds);",
    );
    expect(PAGE.split('type="password"').length - 1).toBe(1);
  });

  it('asks for six digits and nothing that a manager remembers', () => {
    expect(PAGE).toContain('autoComplete="one-time-code"');
    expect(PAGE).toContain('inputMode="numeric"');
    expect(PAGE).toContain('maxLength={6}');
    expect(FLAT).toContain("setCode(event.target.value.replace(/\\D/gu, '').slice(0, 6))");
  });

  it('will not spend a partial code', () => {
    expect(FLAT).toContain('disabled={pending || code.length !== 6}');
    expect(PAGE).toContain("challenge === null ? 'Sign in' : 'Authentication code'");
  });

  it('clears the digits after a refusal, and drops the ticket only when the ticket is the dead half', () => {
    // A code is a moment; the challenge is good for minutes. Restarting the whole sign-in on a wrong code
    // would make the second factor look like the thing that broke - and leaving the box open on a spent
    // ticket is how an office retypes correct digits for an hour, which is the ruling this line carries.
    const handler = region(PAGE, 'async function handleCode', 'function restart');
    expect(handler).toContain("setCode('');");
    expect(handler).toContain('setError(cause);');
    expect(handler).toContain("cause.code === 'MFA_CHALLENGE_EXPIRED') restart();");
    // One restart, and it is the guarded one: an unguarded call would sit between the two lines above and
    // take the message with it, since `restart` clears the error.
    expect(handler.match(/\brestart\(\)/gu)).toHaveLength(1);
    expect(handler).not.toContain('setChallenge(null)');
  });

  it('offers a way out that drops the ticket, not one that keeps it', () => {
    expect(FLAT).toContain(
      "function restart(): void { setChallenge(null); setCode(''); setError(null); setExpiresInSeconds(0); }",
    );
    expect(PAGE).toContain('onClick={restart}');
  });
});

describe('what never happens to the ticket', () => {
  it('stays in memory, on one screen, for one request', () => {
    expect(PAGE).not.toContain('localStorage');
    expect(PAGE).not.toContain('sessionStorage');
    expect(PAGE).not.toContain('document.cookie');
    expect(PAGE).not.toContain('console.log');
  });

  it('never travels in the address bar', () => {
    // The page reads `?next=`; writing one would put a bearer-equivalent string in history, in a bookmark
    // and in whatever the operator pastes to ask for help.
    expect(PAGE).not.toContain('params.set(');
    expect(PAGE).not.toContain('useNavigate(');
  });

  it('is not spoken about as a credential', () => {
    // The hint panel explains what to do next without repeating the code into an accessible description
    // a screen reader would read back at somebody sharing their screen.
    expect(PAGE).toContain("error.code === 'INVALID_TOTP_CODE'");
    expect(PAGE).toContain('placeholder="000000"');
    expect(SESSION).not.toContain('console.log');
  });
});
