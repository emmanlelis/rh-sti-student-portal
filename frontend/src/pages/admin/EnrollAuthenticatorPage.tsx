import { useState } from 'react';
import type { ReactNode } from 'react';
import { Navigate } from 'react-router-dom';

import { ADMIN_ENROLLMENT_PATH } from '../../components/auth/ProtectedRoute';
import { LoadingPanel } from '../../components/ui/feedback';
import { homePathFor, useSession } from '../../features/auth/session';
import { useTotpEnable, useTotpSetup } from '../../features/admin-accounts/use-admin-totp';
import { EnrollPanel } from './AdminAccountsPage';

/**
 * The door of the hosted admin portal, for an account that has no device bound.
 *
 * On a deployment with `ADMIN_TOTP_REQUIRED` on, a password opens a session and nothing else: every
 * administrator request answers 403 until an authenticator is bound. That refusal is true whether or not this
 * screen exists, so this file is not the protection - it is the way out. A gate that only says no is how an
 * enforced deployment locks its own office, and the administrator standing in front of it has one thing to do,
 * which is why the panel is offered here rather than buried in the account section it also lives in.
 *
 * The panel itself is imported, not re-typed: the key, the picture and the code box are the same module the
 * office section draws, so the two screens cannot show two different secrets for one account.
 *
 * Three states, and the middle one is the only one that writes. `idle` explains and offers the button;
 * `enroll` holds a key the server has not stored; `bound` is reached from a response that says the binding
 * landed - and that same response says the account's other logins are gone, including this browser's, so
 * the state ends by handing the operator back to the sign-in form with a code to type. Abandoning the first
 * two leaves the account exactly as it was: the enrollment is not a thing that is pending, half-recorded, or
 * visible to anybody, because nothing about the account changed until a code from the key matched.
 */
export function EnrollAuthenticatorPage(): ReactNode {
  const { status, user, adminTotpRequired, signOut } = useSession();
  const [mode, setMode] = useState<'idle' | 'enroll' | 'bound'>('idle');
  const setup = useTotpSetup();
  const enable = useTotpEnable();

  if (status === 'bootstrapping') {
    return <LoadingPanel label="Checking your session." />;
  }

  // The page is addressed by a signed-in administrator, so arriving without one is the ordinary
  // not-logged-in case: sign in, and come straight back here afterwards.
  if (status === 'signedOut' || !user) {
    return <Navigate to={`/login?next=${encodeURIComponent(ADMIN_ENROLLMENT_PATH)}`} replace />;
  }

  if (user.role !== 'admin') {
    return <Navigate to={homePathFor(user.role)} replace />;
  }

  // Nothing left to do - either the account was already bound, or the binding this page asked for has
  // reached the session. The redirect waits for that fact rather than assuming it, because a screen that
  // announced success the server had not granted is how an office ends up with a door it cannot open.
  if (user.totpEnabled) {
    return <Navigate to={homePathFor('admin')} replace />;
  }

  function close(): void {
    setup.reset();
    enable.reset();
    setMode('idle');
  }

  function confirm(secret: string, code: string, grant: string): void {
    enable.mutate(
      { secret, code, grant },
      {
        onSuccess: () => {
          // The write closed every session this account had, this browser's included, so the screen does
          // not carry on as if it were signed in: it names what happened and hands the operator to the
          // door the binding is meant to guard. `signOut` below is the local half of what the server did.
          setMode('bound');
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
        <h1 className="text-lg font-semibold text-ink">Bind an authenticator</h1>
        <p className="mt-1 text-sm text-ink">
          {adminTotpRequired
            ? 'This portal requires a second factor on every administrator account. Your password was accepted, so your session is real - but the office screens stay closed until an authenticator app is bound to this account and a code from it has been verified.'
            : 'This portal does not currently require an authenticator, so your account works with its password alone. Binding one anyway takes a minute and means a stolen password stops being enough.'}
        </p>
        <p className="mt-2 text-xs text-ink-muted">
          Enrolling needs two things a password does not give: a code from the app you are adding,
          and a grant from <span className="font-mono">npm run db:grant-totp</span>, which only runs
          in a terminal on the server. Nothing is written until a code you type matches the key on
          the screen, and an enrollment you close halfway leaves the account exactly as it was.
        </p>

        {mode === 'enroll' ? (
          <EnrollPanel
            setup={setup}
            pending={enable.isPending}
            error={enable.error ?? setup.error}
            onCancel={close}
            onConfirm={confirm}
          />
        ) : null}

        {mode === 'bound' ? (
          <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3">
            <p className="text-sm text-success">
              <span className="font-semibold">Device bound.</span> Signing in as this administrator
              now needs the 6-digit code the app is showing, on top of the password. That binding
              also closed every login the password alone had opened - this one included - so sign in
              again with a code to reach the office screens.
            </p>
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                onClick={() => void signOut()}
                className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50"
              >
                Sign in again
              </button>
            </div>
          </div>
        ) : null}

        {mode === 'idle' ? (
          <div className="mt-3">
            <button
              type="button"
              onClick={() => {
                setMode('enroll');
                setup.mutate();
              }}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50"
            >
              Set up authenticator
            </button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
