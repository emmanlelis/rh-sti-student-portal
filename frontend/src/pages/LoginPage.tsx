import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';

import { ApiRequestError } from '../lib/api';
import { homePathFor, useSession } from '../features/auth/session';
import { ErrorPanel } from '../components/ui/feedback';

/**
 * Sign-in for both roles, one form.
 *
 * There is no role selector: the account says what it is, and the server answers with the
 * same `INVALID_CREDENTIALS` whether the address, the password or the guessed role was wrong.
 * Registration and password recovery are deliberately absent - they are not part of this
 * phase, and a link to a screen that does not exist would only teach people to distrust it.
 */
export function LoginPage(): ReactNode {
  const { status, user, signIn } = useSession();
  const [params] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const requestedNext = params.get('next');

  // A `?next=` we do not control is an open redirect with a friendly name, so only a path on
  // this origin is honoured. `//evil.example` parses as a protocol-relative URL.
  const next =
    requestedNext && requestedNext.startsWith('/') && !requestedNext.startsWith('//')
      ? requestedNext
      : null;

  if (status === 'signedIn' && user) {
    return <Navigate to={next ?? homePathFor(user.role)} replace />;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setError(null);

    try {
      await signIn(email.trim(), password);
      // The session state now says signed in, which redirects this screen - nothing else to do.
    } catch (cause) {
      setPassword('');
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mx-auto flex max-w-md flex-col gap-4">
      <section className="rounded-lg border border-hairline bg-surface p-6 shadow-xs">
        <h1 className="text-xl font-semibold tracking-tight text-ink">Sign in</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Students and administrators use the same address. Your account decides which screens you
          get.
        </p>

        <form className="mt-5 flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)}>
          <div className="flex flex-col gap-1">
            <label htmlFor="email" className="text-sm font-medium text-ink">
              Email address
            </label>
            <input
              id="email"
              name="email"
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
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
            disabled={pending || email.length === 0 || password.length === 0}
            className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </section>

      <p className="text-xs text-ink-muted">
        The access token this form obtains is kept in memory only, so closing the tab signs you out
        of the API even if the browser still holds the session cookie.
      </p>
    </div>
  );
}
