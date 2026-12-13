import { useState } from 'react';
import type { ReactNode } from 'react';

import { PASSWORD_MIN_LENGTH } from '@rh-sti/shared';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import {
  EMPTY_RESET_FORM,
  canSubmitReset,
  validateReset,
  type ResetField,
  type ResetForm,
} from '../../features/accounts/password-reset-model';
import { otpauthMatrix } from '../../features/admin-accounts/totp-qr';
import { qrPathData } from '../../features/print-id/student-qr';
import {
  useAdminPasswordReset,
  useAdministratorAdd,
  useAdministratorList,
  useAdministratorStatus,
  type WireAdministrator,
} from '../../features/admin-accounts/use-admin-accounts';
import {
  useTotpDisable,
  useTotpEnable,
  useTotpSetup,
} from '../../features/admin-accounts/use-admin-totp';
import { ApiRequestError } from '../../lib/api';
import { formatDateTime } from '../../lib/status-presentation';
import { useSession } from '../../features/auth/session';

/**
 * The office's logins, and the accounts that hold them.
 *
 * Built on 2026-11-24 as the credential screen for the one administrator the school kept, and extended
 * on 2026-12-13 into the management surface: the list of who may sign in as an administrator, the colleague
 * it adds, and the switch that shuts a colleague off or puts them back. The owner's own two boxes - a new
 * password, and the authenticator device that guards it - are unchanged and still sit below the list.
 *
 * Three facts the copy keeps straight. The account's current password is never asked, because an
 * administrator's token is the authority over its own credential; confirming a reset signs this browser
 * out along with every other one, which is the ruling rather than a side effect; and the buttons that the
 * server refuses - your own row, and the last account that can sign in - are refused by the API under a
 * lock and explained here by their code, not guessed at by hiding them.
 *
 * The very first administrator still arrives from a terminal, with `db:provision-admin`: nothing on this
 * screen can create an account in a database that has none. And on a deployment that does not mount the
 * surface at all - the public student portal - the list answers 404 and says so rather than showing an
 * empty office.
 */
export function AdminAccountsPage(): ReactNode {
  const { user, signOut } = useSession();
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

      <AdministratorsSection meId={user?.id ?? null} />

      <section className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
        <h2 className="text-sm font-semibold text-ink">Signed in</h2>
        {user ? (
          <p className="mt-1 text-sm text-ink">
            <span className="font-semibold">{user.fullName}</span>
            <span className="text-ink-muted"> · {user.email}</span>
          </p>
        ) : null}
        <p className="mt-1 text-xs text-ink-muted">
          The first administrator is created outside the app, with the{' '}
          <code>db:provision-admin</code> script. This screen sets a new password for the account
          you are signed in as, and for nobody else's.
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
        onBound={() => void signOut()}
        onRemoved={() => void signOut()}
      />
    </div>
  );
}

/**
 * The refusal codes this screen can answer with its own sentence.
 *
 * Switched on the machine code, never on the server's prose: the four conflicts below need four different
 * remedies, and a screen that read `error.message` would be re-stating a sentence it does not own and
 * would silently lose the distinction the first time the wording was polished.
 */
const REFUSALS: Record<string, string> = {
  ADMINISTRATOR_SELF_ACTION:
    'That is the account you are signed in as, so it cannot be switched off from itself.',
  ADMINISTRATOR_LAST_ACTIVE:
    'That is the only administrator that can sign in. Add somebody, or restore a shut-off account, before switching this one off.',
  ADMINISTRATOR_NOT_PROVISIONED:
    'This system has no administrator account yet, so accounts cannot be added from inside the app. The first one comes from the server with npm run db:provision-admin.',
  EMAIL_IN_USE: 'That email address already belongs to an account on this system.',
};

function refusalOf(error: unknown): string | null {
  return error instanceof ApiRequestError ? (REFUSALS[error.code] ?? null) : null;
}

/**
 * The list, the add, and the switch.
 *
 * `meId` is the only difference between a row and its neighbour, and it is not decoration: the account
 * reading the screen is the one account this surface will not shut off, so its row says "signed in now"
 * where every other row has a button. Nothing else about the rows differs - which is why the last-active
 * guard is left to the server rather than worked out from a count that a colleague's click may have
 * already changed.
 */
function AdministratorsSection({ meId }: { readonly meId: string | null }): ReactNode {
  const list = useAdministratorList();
  const access = useAdministratorStatus();
  const [adding, setAdding] = useState(false);
  const [armed, setArmed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const admins = list.data?.admins ?? [];
  const off =
    list.error instanceof ApiRequestError &&
    (list.error.status === 404 || list.error.status === 503);

  function closeAdd(): void {
    setAdding(false);
  }

  function press(row: WireAdministrator): void {
    // Two clicks to take a colleague's access away and one to hand it back, because only the first is a
    // decision the office cannot undo by typing.
    if (row.status === 'active' && armed !== row.id) {
      access.reset();
      setArmed(row.id);
      return;
    }

    setArmed(null);
    access.mutate({ adminId: row.id, status: row.status === 'active' ? 'disabled' : 'active' });
  }

  return (
    <section className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-ink">Administrators</h2>
          <p className="mt-1 text-sm text-ink-muted">
            Switching an account off ends it at once: the sign-in sessions are revoked, and a tab
            that is already open stops opening anything on its next request.
          </p>
        </div>
        {off || list.isError ? null : (
          <button
            type="button"
            onClick={() => {
              setNotice(null);
              access.reset();
              setAdding(true);
            }}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50"
          >
            Add administrator
          </button>
        )}
      </div>

      {list.isPending && !off ? (
        <div className="mt-3">
          <LoadingPanel label="the administrator accounts" />
        </div>
      ) : null}

      {off ? (
        <div className="mt-3">
          <EmptyPanel>
            This deployment does not offer administrator accounts from inside the app, so this
            screen cannot list, add or switch them. The office's own password and authenticator,
            below, still work.
          </EmptyPanel>
        </div>
      ) : null}

      {list.isError && !off ? (
        <div className="mt-3">
          <ErrorPanel error={list.error} context="the administrator accounts" />
        </div>
      ) : null}

      {admins.length > 0 ? (
        <ul className="mt-3 flex flex-col divide-y divide-hairline">
          {admins.map((row) => (
            <AdministratorRow
              key={row.id}
              row={row}
              isSelf={row.id === meId}
              armed={armed === row.id}
              pending={access.isPending}
              onSwitch={() => press(row)}
              onCancel={() => setArmed(null)}
            />
          ))}
        </ul>
      ) : null}

      {admins.length === 0 && !list.isPending && !off && !list.isError ? (
        <div className="mt-3">
          <EmptyPanel>
            No administrator account is listed. The first one is created from the server with{' '}
            <code>db:provision-admin</code>; after that, accounts are added here.
          </EmptyPanel>
        </div>
      ) : null}

      {access.error ? (
        <div className="mt-3">
          {refusalOf(access.error) ? (
            <p role="alert" className="text-sm text-danger">
              {refusalOf(access.error)}
            </p>
          ) : (
            <ErrorPanel error={access.error} context="the account access" />
          )}
        </div>
      ) : null}

      {access.data?.changed ? (
        <p role="status" className="mt-3 text-sm text-ink-muted">
          {access.data.admin.fullName} is {access.data.admin.status}.{' '}
          {access.data.revokedSessions === 0
            ? 'No sign-in session was open.'
            : `${access.data.revokedSessions} sign-in ${
                access.data.revokedSessions === 1 ? 'session was' : 'sessions were'
              } ended.`}
        </p>
      ) : null}

      {adding ? (
        <AddPanel
          onCancel={closeAdd}
          onAdded={(name) => {
            setAdding(false);
            // The list re-reads itself when the write lands, so the row the office sees is the row the
            // mechanism made. The notice says what the screen cannot show: the password is not kept
            // anywhere here, so it has to leave this browser in the hands of the person who will use it.
            setNotice(
              `${name} was added. Give them the address and the password you typed - neither is repeated here, and nobody can read it back out of this screen.`,
            );
          }}
        />
      ) : null}

      {notice ? (
        <p role="status" className="mt-3 text-sm text-ink-muted">
          {notice}
        </p>
      ) : null}
    </section>
  );
}

/**
 * One account, with the act the office may take on it.
 *
 * The row shows the four things a decision needs: the name and the address that sign in, whether a device
 * is bound (which is the difference between a stolen password and a stolen account), and when the account
 * was last used. There is no credential anywhere in this answer, and nothing here re-derives the button
 * from a status the server has not said.
 */
function AdministratorRow({
  row,
  isSelf,
  armed,
  pending,
  onSwitch,
  onCancel,
}: {
  readonly row: WireAdministrator;
  readonly isSelf: boolean;
  readonly armed: boolean;
  readonly pending: boolean;
  readonly onSwitch: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-2.5">
      <div className="min-w-0">
        <p className="text-sm text-ink">
          <span className="font-semibold">{row.fullName}</span>
          <span className="text-ink-muted"> · {row.email}</span>
          {row.status === 'disabled' ? (
            <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-ink-muted">
              switched off
            </span>
          ) : null}
        </p>
        <p className="mt-0.5 text-xs text-ink-muted">
          {row.totpEnabled ? 'device bound' : 'no device'} · last sign-in{' '}
          {formatDateTime(row.lastLoginAt)}
        </p>
      </div>

      <div className="flex shrink-0 gap-2">
        {isSelf ? (
          <span className="py-1.5 text-sm text-ink-muted">signed in now</span>
        ) : row.status === 'active' ? (
          armed ? (
            <>
              <button
                type="button"
                disabled={pending}
                onClick={onSwitch}
                className="rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-sm font-semibold text-danger transition-colors hover:bg-red-100 disabled:opacity-50"
              >
                {pending ? 'Working…' : `Switch off ${row.fullName.split(' ')[0]}`}
              </button>
              <button
                type="button"
                onClick={onCancel}
                className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onSwitch}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50"
            >
              Disable
            </button>
          )
        ) : (
          <button
            type="button"
            disabled={pending}
            onClick={onSwitch}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50 disabled:opacity-50"
          >
            {pending ? 'Working…' : 'Restore'}
          </button>
        )}
      </div>
    </li>
  );
}

/**
 * A colleague's login, typed by somebody who is not going to use it.
 *
 * Two boxes are the office's own secret and two are somebody else's, and the rule for both pairs is the
 * shared one: the password boxes are validated by `password-reset-model`, so this screen cannot offer a
 * secret the server will refuse after the row is already planned. The address is not second-guessed here -
 * its shape is the server's rule, and a browser copy of it is one more thing that can drift from the API.
 *
 * What is deliberately absent is a role or a status field. Every account made here is an active
 * administrator, because that is the only thing this surface is allowed to write; and the answer carries no
 * session, which is why the notice tells the office to hand the credential over rather than to sign in.
 */
function AddPanel({
  onCancel,
  onAdded,
}: {
  readonly onCancel: () => void;
  readonly onAdded: (fullName: string) => void;
}): ReactNode {
  const add = useAdministratorAdd();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [form, setForm] = useState<ResetForm>(EMPTY_RESET_FORM);

  const errors = validateReset(form);
  const ready =
    fullName.trim().length > 0 && email.trim().length > 0 && canSubmitReset(form) && !add.isPending;

  function press(): void {
    if (!ready) return;

    const name = fullName.trim();
    add.mutate(
      { fullName: name, email: email.trim(), password: form.password },
      { onSuccess: () => onAdded(name) },
    );
  }

  return (
    <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3">
      <p className="text-sm text-ink">
        <span className="font-semibold">Add an administrator.</span> The account is active the
        moment it is written, and it signs in with the address and the password below - which you
        type once and no screen ever shows again.
      </p>

      <div className="mt-2 flex flex-col gap-2">
        <label className="text-sm text-ink" htmlFor="admin-add-name">
          Full name
          <input
            id="admin-add-name"
            type="text"
            value={fullName}
            autoComplete="off"
            onChange={(event) => setFullName(event.target.value)}
            className="mt-1 block w-full max-w-sm rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>

        <label className="text-sm text-ink" htmlFor="admin-add-email">
          Email address
          <input
            id="admin-add-email"
            type="text"
            value={email}
            autoComplete="off"
            placeholder="records.office@rh-sti.edu.ph"
            onChange={(event) => setEmail(event.target.value)}
            className="mt-1 block w-full max-w-sm rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>

        <label className="text-sm text-ink" htmlFor="admin-add-password">
          Password
          <input
            id="admin-add-password"
            type="password"
            value={form.password}
            // `new-password` so the manager does not offer the office's own secret into a box meant for a
            // colleague who has never had one.
            autoComplete="new-password"
            onChange={(event) => setForm((c) => ({ ...c, password: event.target.value }))}
            className="mt-1 block w-full max-w-sm rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>

        <label className="text-sm text-ink" htmlFor="admin-add-confirm">
          Confirm password
          <input
            id="admin-add-confirm"
            type="password"
            value={form.confirmPassword}
            autoComplete="new-password"
            onChange={(event) => setForm((c) => ({ ...c, confirmPassword: event.target.value }))}
            className="mt-1 block w-full max-w-sm rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>
        {errors.password ? <FieldError message={errors.password} /> : null}
        {errors.confirmPassword ? <FieldError message={errors.confirmPassword} /> : null}

        <p className="text-xs text-ink-muted">
          At least {PASSWORD_MIN_LENGTH} characters, for the person who will type it. Choose
          something the office can say out loud across a desk, rather than the secret the school
          already uses.
        </p>
      </div>

      {add.error ? (
        <div className="mt-2">
          {refusalOf(add.error) ? (
            <p role="alert" className="text-sm text-danger">
              {refusalOf(add.error)}
            </p>
          ) : (
            <ErrorPanel error={add.error} context="the new administrator" />
          )}
        </div>
      ) : null}

      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={!ready}
          onClick={press}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50 disabled:opacity-50"
        >
          {add.isPending ? 'Working…' : 'Add administrator'}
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
 * The office's second factor, from the inside of the account it protects.
 *
 * Two states, because that is all the binding has: a device is bound, or it is not. There is no list of
 * devices and no rename - the schema holds one key per account, and an administrator who changes phones
 * removes the old one and adds the new, which is the same two clicks in a different order.
 *
 * An account with nothing bound is not presented as a problem to fix. The login rule is that a code is
 * demanded when one exists, so this section is how a binding begins rather than how a locked door opens;
 * somebody who signs in here has already passed whatever the account requires.
 *
 * Binding costs the logins that came before it. The key and the end of every session opened on the
 * password alone are one write, so the panel's last act is to sign this browser out - the same contract
 * the password reset beside it keeps, and the reason the section does not re-read the account afterwards.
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

  function confirm(secret: string, code: string, grant: string): void {
    enable.mutate(
      { secret, code, grant },
      {
        onSuccess: () => {
          // The write revoked the session that sent it, exactly as the password reset above does, so
          // the screen keeps nothing standing on the answer. Re-reading the account instead would show a
          // header that says "device bound" over a cookie the server has already killed.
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
          : 'No device is bound, so this account opens with its password alone. Binding one takes a minute and means a stolen password stops being enough - and the moment it is bound, every browser open on the password alone is signed out, this one included.'}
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
 * The key, in both forms an operator can use, and the grant that authorizes writing it.
 *
 * The picture is the fast route and the text is the one that works when a phone has no camera, the screen
 * is too dim, or the app wants a key typed rather than scanned - which happens, and an enrollment that
 * depends on one path is an office that cannot get in on its own account. Both come from the same
 * response, so they cannot disagree.
 *
 * Nothing is stored yet. The server hands the key back on this response and writes it only when a code
 * produced by that key arrives *and* the request carries an enrollment grant, which is minted by
 * `npm run db:grant-totp` in a terminal on the server - so the password alone cannot put the office's
 * login behind a device an attacker chose. Abandoning the panel leaves the account exactly as it was:
 * bound to nothing, and still openable by password.
 *
 * The pasted grant lives in this component and nowhere else. It is not cached, not put in a URL, not
 * printed back, and it leaves memory when the panel unmounts - the same rule the code box beside it keeps.
 *
 * Exported because the portal that *requires* a device has a screen of its own to say so, and that screen's
 * promise can only be kept by drawing the same key the office section draws. Two panels that each build a
 * QR from the response are two chances for an enrollment to be half-true.
 */
export function EnrollPanel({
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
  readonly onConfirm: (secret: string, code: string, grant: string) => void;
}): ReactNode {
  const [grant, setGrant] = useState('');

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

      <label className="mt-3 block text-sm text-ink" htmlFor="totp-grant">
        Enrollment grant
        <textarea
          id="totp-grant"
          rows={3}
          spellCheck={false}
          autoComplete="off"
          placeholder="Paste the grant from npm run db:grant-totp"
          value={grant}
          onChange={(event) => setGrant(event.target.value.trim())}
          className="mt-1 block w-full max-w-[28rem] rounded-md border border-hairline bg-surface px-3 py-1.5 font-mono text-xs"
        />
      </label>
      <p className="mt-1 text-xs text-ink-muted">
        On the server, run <span className="font-mono">npm run db:grant-totp</span> and paste the grant it
        prints. It names this one account, lasts 10 minutes, and is spent by the enrollment below - a
        second enrollment needs a fresh one.
      </p>

      <CodePanel
        title="Confirm the binding"
        intro="The code has to be the one your app is showing right now. Confirming binds the key and signs out every browser working on this account's password alone, so plan to log in again with a code."
        pending={pending}
        error={error}
        errorContext="the enrollment"
        disableSubmit={grant.length === 0}
        confirmLabel="Confirm and bind"
        onCancel={onCancel}
        onSubmit={(code) => onConfirm(data.secret, code, grant)}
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
  errorContext = 'the authentication code',
  disableSubmit = false,
  confirmLabel,
  onCancel,
  onSubmit,
  embedded = false,
}: {
  readonly title: string;
  readonly intro: string;
  readonly pending: boolean;
  readonly error: unknown;
  readonly errorContext?: string;
  /** A second thing the submit needs, beside six digits - the enrollment panel's grant. */
  readonly disableSubmit?: boolean;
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
          <ErrorPanel error={error} context={errorContext} />
        </div>
      ) : null}

      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={pending || disableSubmit || code.length !== 6}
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
