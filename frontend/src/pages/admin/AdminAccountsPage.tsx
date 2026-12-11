import { useState } from 'react';
import type { ReactNode } from 'react';

import { PASSWORD_MIN_LENGTH } from '@rh-sti/shared';

import { ErrorPanel } from '../../components/ui/feedback';
import {
  EMPTY_RESET_FORM,
  canSubmitReset,
  validateReset,
  type ResetField,
  type ResetForm,
} from '../../features/accounts/password-reset-model';
import { otpauthMatrix } from '../../features/admin-accounts/totp-qr';
import { qrPathData } from '../../features/print-id/student-qr';
import { useAdminPasswordReset } from '../../features/admin-accounts/use-admin-accounts';
import {
  useTotpDisable,
  useTotpEnable,
  useTotpSetup,
} from '../../features/admin-accounts/use-admin-totp';
import { useSession } from '../../features/auth/session';

/**
 * The office's own login.
 *
 * Built on 2026-11-24, and narrower than the student screen it sits beside by the owner's ruling: the
 * school keeps one administrator, so there is no list, no search and no detail panel here. The section
 * names the account that is signed in and offers the two things it was asked to offer - a new password,
 * and the authenticator device that guards it.
 *
 * Two facts the copy keeps straight. The account's current password is never asked, because an
 * administrator's token is the authority over its own credential; and confirming signs this browser out
 * along with every other one, which is the ruling rather than a side effect. So nothing here promises a
 * notice after the write - the sign-in screen the office lands on is the notice.
 *
 * Opening an administrator is still outside the app, with the `db:provision-admin` script. And because
 * the route rewrites the caller's own login, an account that cannot sign in is not reachable from this
 * screen: a locked-out office goes back to the script, not to the menu.
 */
export function AdminAccountsPage(): ReactNode {
  const { user, signOut, refresh } = useSession();
  const reset = useAdminPasswordReset();
  const [open, setOpen] = useState(false);

  function close(): void {
    reset.reset();
    setOpen(false);
  }

  function submit(password: string): void {
    // The write revokes the session that sent it, so the screen keeps nothing standing on the answer:
    // signing out is what the server has just done to this browser anyway.
    reset.mutate(password, { onSuccess: () => void signOut() });
  }

  return (
    <div className="flex flex-col gap-5">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
          Admin accounts
        </h1>
        <p className="mt-1 text-sm text-ink-muted">
          Who may sign in as an administrator, and the credential that opens the office side.
        </p>
      </header>

      <section className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
        <h2 className="text-sm font-semibold text-ink">Signed in</h2>
        {user ? (
          <p className="mt-1 text-sm text-ink">
            <span className="font-semibold">{user.fullName}</span>
            <span className="text-ink-muted"> · {user.email}</span>
          </p>
        ) : null}
        <p className="mt-1 text-xs text-ink-muted">
          Administrators are created outside the app, with the <code>db:provision-admin</code>{' '}
          script. This screen sets a new password for the account you are signed in as, and for
          nobody else's.
        </p>

        {open ? (
          <ResetPanel
            pending={reset.isPending}
            error={reset.error}
            onCancel={close}
            onSubmit={submit}
          />
        ) : (
          <div className="mt-3">
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50"
            >
              Reset password
            </button>
          </div>
        )}
      </section>

      <TotpSection
        bound={user?.totpEnabled ?? false}
        onBound={() => void refresh()}
        onRemoved={() => void signOut()}
      />
    </div>
  );
}

/**
 * The office's second factor, from the inside of the account it protects.
 *
 * Two states, because that is all the binding has: a device is bound, or it is not. There is no list of
 * devices and no rename - the schema holds one key per account, and an administrator who changes phones
 * removes the old one and adds the new, which is the same two clicks in a different order.
 *
 * An account with nothing bound is not presented as a problem to fix. The login rule is that a code is
 * demanded when one exists, so this section is how a binding begins rather than how a locked door opens;
 * somebody who signs in here has already passed whatever the account requires.
 */
function TotpSection({
  bound,
  onBound,
  onRemoved,
}: {
  readonly bound: boolean;
  readonly onBound: () => void;
  readonly onRemoved: () => void;
}): ReactNode {
  const [mode, setMode] = useState<'idle' | 'enroll' | 'remove'>('idle');
  const setup = useTotpSetup();
  const enable = useTotpEnable();
  const disable = useTotpDisable();

  function close(): void {
    setup.reset();
    enable.reset();
    disable.reset();
    setMode('idle');
  }

  function confirm(secret: string, code: string): void {
    enable.mutate(
      { secret, code },
      {
        onSuccess: () => {
          // The header, the panel and the sign-in rule all read this one flag, so it is re-read from
          // the server rather than flipped locally: a binding the client assumed is not one the API made.
          close();
          onBound();
        },
      },
    );
  }

  function remove(code: string): void {
    disable.mutate(code, {
      onSuccess: () => {
        close();
        onRemoved();
      },
    });
  }

  return (
    <section className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
      <h2 className="text-sm font-semibold text-ink">Authenticator</h2>
      <p className="mt-1 text-sm text-ink-muted">
        {bound
          ? 'A device is bound: signing in as this administrator now needs the 6-digit code the app is showing, on top of the password.'
          : 'No device is bound, so this account opens with its password alone. Binding a phone or a hardware app takes a minute and means a stolen password stops being enough.'}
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

      {mode === 'remove' ? (
        <CodePanel
          title="Remove the bound device?"
          intro="The key is deleted, not paused: the next sign-in needs only the password until a device is bound again. Every browser signed in as this administrator is signed out, including this one, so proof that you hold the device is what unlocks it."
          pending={disable.isPending}
          error={disable.error}
          confirmLabel="Confirm removal"
          onCancel={close}
          onSubmit={remove}
        />
      ) : null}

      {mode === 'idle' ? (
        <div className="mt-3 flex gap-2">
          {bound ? (
            <button
              type="button"
              onClick={() => setMode('remove')}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50"
            >
              Remove device
            </button>
          ) : (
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
          )}
        </div>
      ) : null}
    </section>
  );
}

/**
 * The key, in both forms an operator can use.
 *
 * The picture is the fast route and the text is the one that works when a phone has no camera, the screen
 * is too dim, or the app wants a key typed rather than scanned - which happens, and an enrollment that
 * depends on one path is an office that cannot get in on its own account. Both come from the same
 * response, so they cannot disagree.
 *
 * Nothing is stored yet. The server hands the key back on this response and writes it only when a code
 * produced by that key arrives, so closing this panel, losing the tab, or abandoning the flow leaves the
 * account exactly as it was - bound to nothing, and still openable by password.
 */
function EnrollPanel({
  setup,
  pending,
  error,
  onCancel,
  onConfirm,
}: {
  readonly setup: ReturnType<typeof useTotpSetup>;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onCancel: () => void;
  readonly onConfirm: (secret: string, code: string) => void;
}): ReactNode {
  if (setup.isPending) {
    return (
      <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3 text-sm text-ink-muted">
        Preparing a key…
      </div>
    );
  }

  const data = setup.data;
  if (!data) {
    return (
      <div className="mt-3">
        {error ? <ErrorPanel error={error} context="the authenticator key" /> : null}
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
        >
          Back
        </button>
      </div>
    );
  }

  return (
    <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3">
      <p className="text-sm text-ink">
        <span className="font-semibold">Scan this with your authenticator app.</span> Then type the
        6-digit code it shows to finish: until a code matches, nothing has changed about this
        account.
      </p>

      <div className="mt-3 flex flex-wrap items-start gap-4">
        <QrPicture uri={data.uri} />
        <div className="flex flex-col gap-1">
          <p className="text-xs text-ink-muted">Or enter the key by hand</p>
          <p className="max-w-[16rem] break-all font-mono text-sm text-ink">{data.secret}</p>
          <p className="text-xs text-ink-muted">
            {data.issuer} · {data.accountName} · {data.digits} digits every {data.periodSeconds}{' '}
            seconds
          </p>
        </div>
      </div>

      <CodePanel
        title="Confirm the binding"
        intro="The code has to be the one your app is showing right now."
        pending={pending}
        error={error}
        confirmLabel="Confirm and bind"
        onCancel={onCancel}
        onSubmit={(code) => onConfirm(data.secret, code)}
        embedded
      />
    </div>
  );
}

/**
 * The symbol at a fixed on-screen size - a scan reads it from the module count, not from millimetres.
 *
 * 224 px, less 8 px of padding on each side, leaves a 208 px square. The URI the server answers with
 * encodes to 53 modules at level M, so a module is about 3.9 screen pixels - and a longer address,
 * which the encoder answers with a denser symbol rather than an error, stays above the ~3 px a camera
 * needs to tell one module from the next. A smaller box is the same code as a smear.
 */
function QrPicture({ uri }: { readonly uri: string }): ReactNode {
  const matrix = otpauthMatrix(uri);

  return (
    <svg
      viewBox={`0 0 ${matrix.modules} ${matrix.modules}`}
      role="img"
      aria-label="Authenticator enrollment QR code"
      className="h-56 w-56 rounded border border-hairline bg-white p-2"
    >
      <path d={qrPathData(matrix)} fill="#000" />
    </svg>
  );
}

/**
 * One 6-digit box with a button, used twice: once to prove a new key works, once to prove the old one
 * still holds before it is deleted.
 *
 * The digits are stripped as they are typed rather than validated on submit, because the app produces a
 * fixed-width number and anything else in the box is a stray space from a paste. The box clears on a
 * refusal: a code is a moment, not a value, and a screen that keeps showing a spent code invites the
 * operator to press the button again on it.
 */
function CodePanel({
  title,
  intro,
  pending,
  error,
  confirmLabel,
  onCancel,
  onSubmit,
  embedded = false,
}: {
  readonly title: string;
  readonly intro: string;
  readonly pending: boolean;
  readonly error: unknown;
  readonly confirmLabel: string;
  readonly onCancel: () => void;
  readonly onSubmit: (code: string) => void;
  readonly embedded?: boolean;
}): ReactNode {
  const [code, setCode] = useState('');

  return (
    <div
      className={embedded ? 'mt-3' : 'mt-3 rounded-md border border-hairline bg-brand-50/40 p-3'}
    >
      <p className="text-sm font-semibold text-ink">{title}</p>
      <p className="mt-1 text-sm text-ink-muted">{intro}</p>

      <label
        className="mt-2 block text-sm text-ink"
        htmlFor={embedded ? 'totp-confirm' : 'totp-code-input'}
      >
        Authentication code
        <input
          id={embedded ? 'totp-confirm' : 'totp-code-input'}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="000000"
          value={code}
          onChange={(event) => setCode(event.target.value.replace(/\D/gu, '').slice(0, 6))}
          className="mt-1 block w-full max-w-[10rem] rounded-md border border-hairline bg-surface px-3 py-1.5 text-center font-mono text-base tracking-[0.3em]"
        />
      </label>

      {error ? (
        <div className="mt-2">
          <ErrorPanel error={error} context="the authentication code" />
        </div>
      ) : null}

      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={pending || code.length !== 6}
          onClick={() => {
            setCode('');
            onSubmit(code);
          }}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50 disabled:opacity-50"
        >
          {pending ? 'Working…' : confirmLabel}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The same two boxes the student reset has, and a sentence about what pressing them costs.
 *
 * The checks come from `password-reset-model` rather than being restated, so one rule governs both
 * screens. The hint does not: the student screen's copy tells a student what makes a memorable secret,
 * and this one is read by the person who chose the office's.
 *
 * The typed values live here and nowhere else, so closing the panel unmounts them away. Nothing caches
 * the secret, puts it in a URL, or prints it back.
 */
function ResetPanel({
  pending,
  error,
  onCancel,
  onSubmit,
}: {
  readonly pending: boolean;
  readonly error: unknown;
  readonly onCancel: () => void;
  readonly onSubmit: (password: string) => void;
}): ReactNode {
  const [form, setForm] = useState<ResetForm>(EMPTY_RESET_FORM);
  const [touched, setTouched] = useState<Partial<Record<ResetField, boolean>>>({});
  const [attempted, setAttempted] = useState(false);
  const errors = validateReset(form);

  // Same rule as the student form: a box the administrator has not reached is not a mistake yet.
  const visibleErrors: Partial<Record<ResetField, string>> = {};
  for (const field of Object.keys(errors) as ResetField[]) {
    if (touched[field] || attempted) visibleErrors[field] = errors[field];
  }

  function change(field: ResetField, value: string): void {
    setForm((current) => ({ ...current, [field]: value }));
  }

  function press(): void {
    if (!canSubmitReset(form)) {
      setAttempted(true);
      return;
    }
    onSubmit(form.password);
  }

  return (
    <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3">
      <p className="text-sm text-ink">
        <span className="font-semibold">Reset the password you sign in with?</span> What the account
        has now is not asked for, so what you type here becomes the only secret that opens the
        office side. Every browser signed in as this administrator is signed out, including this
        one, and you will be brought back to the sign-in screen.
      </p>

      <div className="mt-2 flex flex-col gap-2">
        <label className="text-sm text-ink" htmlFor="admin-reset-password">
          New password
          <input
            id="admin-reset-password"
            type="password"
            value={form.password}
            // `new-password`, not `off`: the manager is asked to forget this one, not to offer the
            // secret the office has been using.
            autoComplete="new-password"
            onChange={(event) => change('password', event.target.value)}
            onBlur={() => setTouched((current) => ({ ...current, password: true }))}
            className="mt-1 block w-full max-w-sm rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>
        {visibleErrors.password ? <FieldError message={visibleErrors.password} /> : null}

        <label className="text-sm text-ink" htmlFor="admin-reset-confirm">
          Confirm new password
          <input
            id="admin-reset-confirm"
            type="password"
            value={form.confirmPassword}
            autoComplete="new-password"
            onChange={(event) => change('confirmPassword', event.target.value)}
            onBlur={() => setTouched((current) => ({ ...current, confirmPassword: true }))}
            className="mt-1 block w-full max-w-sm rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>
        {visibleErrors.confirmPassword ? (
          <FieldError message={visibleErrors.confirmPassword} />
        ) : null}

        <p className="text-xs text-ink-muted">
          At least {PASSWORD_MIN_LENGTH} characters. Spaces are allowed, so a phrase the office can
          say out loud is better than a short code - and whoever signs in after this will type what
          is here, not what was.
        </p>
      </div>

      {error ? (
        <div className="mt-2">
          <ErrorPanel error={error} context="the password reset" />
        </div>
      ) : null}

      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={press}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50 disabled:opacity-50"
        >
          {pending ? 'Working…' : 'Confirm reset'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

function FieldError({ message }: { readonly message: string }): ReactNode {
  return (
    <p role="alert" className="text-xs text-danger">
      {message}
    </p>
  );
}
