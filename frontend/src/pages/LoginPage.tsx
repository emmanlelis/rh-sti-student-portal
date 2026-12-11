import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';

import { ApiRequestError } from '../lib/api';
import { homePathFor, useSession } from '../features/auth/session';
import { safeNextPath } from '../features/auth/next-path';
import { ErrorPanel } from '../components/ui/feedback';

/**
 * Sign-in for both roles, one form.
 *
 * There is no role selector: the account says what it is, and the server answers with the
 * same `INVALID_CREDENTIALS` whether the credential, the password or the guessed role was wrong.
 * The one box takes either half of a student's credential - the address they registered with or
 * the number on their ID card - and the server decides which by looking at its shape, so this
 * screen never guesses either.
 * Password recovery is absent - it is not part of this phase, and a link to a screen that does
 * not exist would only teach people to distrust it. Registration is not: a student with no
 * account yet is the common case, and the registrar cannot type a whole registration form for
 * everyone.
 */
export function LoginPage(): ReactNode {
  const { status, user, signIn, completeSignIn } = useSession();
  const [params] = useSearchParams();
  const [credential, setCredential] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [expiresInSeconds, setExpiresInSeconds] = useState(0);
  const [code, setCode] = useState('');

  // A `?next=` we do not control is an open redirect with a friendly name, so only a path on
  // this origin is honoured.
  const next = safeNextPath(params.get('next'));

  if (status === 'signedIn' && user) {
    return <Navigate to={next ?? homePathFor(user.role)} replace />;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setError(null);

    try {
      const outcome = await signIn(credential.trim(), password);
      if (outcome.kind === 'codeRequired') {
        // The password was right and bought nothing else: no token reached this browser, so the
        // only state to carry forward is the ticket and the code box that spends it.
        setPassword('');
        setChallenge(outcome.challenge);
        setExpiresInSeconds(outcome.expiresInSeconds);
        return;
      }
      // The session state now says signed in, which redirects this screen - nothing else to do.
    } catch (cause) {
      setPassword('');
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  async function handleCode(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (challenge === null) return;
    setPending(true);
    setError(null);

    try {
      await completeSignIn(challenge, code.trim());
    } catch (cause) {
      // The ticket survives a wrong code - it is good for minutes, not one try - but the digits do
      // not: an authenticator has already moved on, and a stale box invites a second submission of
      // a number the server has now seen.
      setCode('');
      // A ticket that will not spend is not fixable from this box. The password is the only way back
      // to a live one, so the code form goes away rather than staying open to be refilled - which is
      // what an office did for an hour while the API called a dead ticket a bad code.
      if (cause instanceof ApiRequestError && cause.code === 'MFA_CHALLENGE_EXPIRED') restart();
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  function restart(): void {
    setChallenge(null);
    setCode('');
    setError(null);
    setExpiresInSeconds(0);
  }

  return (
    <div className="mx-auto flex max-w-md flex-col gap-4">
      <section className="rounded-lg border border-hairline bg-surface p-6 shadow-xs">
        <h1 className="text-xl font-semibold tracking-tight text-ink">
          {challenge === null ? 'Sign in' : 'Authentication code'}
        </h1>
        <p className="mt-1 text-sm text-ink-muted">
          {challenge === null
            ? 'Students and administrators use the same address. Students can sign in with their ID number instead. Your account decides which screens you get.'
            : `Your password is correct. Type the 6-digit code your authenticator app is showing - it changes every 30 seconds, and this request stays open for about ${Math.round(expiresInSeconds / 60)} minute${expiresInSeconds === 60 ? '' : 's'}.`}
        </p>

        {challenge === null ? (
          <form className="mt-5 flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)}>
            <div className="flex flex-col gap-1">
              <label htmlFor="credential" className="text-sm font-medium text-ink">
                Email address or student ID number
              </label>
              <input
                id="credential"
                name="credential"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                placeholder="Enter your email address or student ID number"
                value={credential}
                onChange={(event) => setCredential(event.target.value)}
                className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="password" className="text-sm font-medium text-ink">
                Password
              </label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm text-ink"
              />
            </div>

            {error ? <ErrorPanel error={error} /> : null}

            {error instanceof ApiRequestError && error.code === 'INVALID_CREDENTIALS' ? (
              <p className="text-xs text-ink-muted">
                The API does not say which half was wrong, and this screen does not guess.
              </p>
            ) : null}

            <button
              type="submit"
              disabled={pending || credential.trim().length === 0 || password.length === 0}
              className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {pending ? 'Signing in...' : 'Sign in'}
            </button>
          </form>
        ) : (
          <form className="mt-5 flex flex-col gap-4" onSubmit={(event) => void handleCode(event)}>
            <div className="flex flex-col gap-1">
              <label htmlFor="totp-code" className="text-sm font-medium text-ink">
                Code from your authenticator app
              </label>
              <input
                id="totp-code"
                name="totp-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
                placeholder="000000"
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/gu, '').slice(0, 6))}
                className="rounded-md border border-hairline bg-surface px-3 py-2 text-center font-mono text-lg tracking-[0.4em] text-ink"
              />
            </div>

            {error ? <ErrorPanel error={error} /> : null}

            {error instanceof ApiRequestError && error.code === 'INVALID_TOTP_CODE' ? (
              <p className="text-xs text-ink-muted">
                Wait for the next code rather than repeating this one. If the app and the server
                keep disagreeing, the device may need re-binding, or the clock may be off by more
                than a minute.
              </p>
            ) : null}

            <button
              type="submit"
              disabled={pending || code.length !== 6}
              className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {pending ? 'Checking...' : 'Verify and sign in'}
            </button>
            <button
              type="button"
              onClick={restart}
              className="text-sm font-medium text-brand-700 underline"
            >
              Use a different account
            </button>
          </form>
        )}
      </section>

      <p className="text-xs text-ink-muted">
        No account yet?{' '}
        <Link to="/register" className="font-medium text-brand-700 underline">
          Register as a student
        </Link>
        . The access token this form obtains is kept in memory only, so closing the tab signs you
        out of the API even if the browser still holds the session cookie.
      </p>
    </div>
  );
}
