import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

import { useDocumentObjectUrl } from '../../components/applications/DocumentImage';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { VerifiedMark } from '../../components/ui/VerifiedMark';
import { registrationRows } from '../../features/accounts/account-detail';
import {
  ACCOUNT_SECTIONS,
  CARDLESS_LABEL,
  accountSection,
  avatarInitials,
  cardlessCount,
  cardlessEmpty,
  DELETE_CONSEQUENCE,
  actionsFor,
  deletableAccount,
  displayName,
  noteFor,
  type AccountAction,
  type AccountSection,
} from '../../features/accounts/account-list';
import {
  EMPTY_RESET_FORM,
  RESET_PASSWORD_HINT,
  canResetPassword,
  canSubmitReset,
  resetNotice,
  validateReset,
  type ResetField,
  type ResetForm,
} from '../../features/accounts/password-reset-model';
import {
  useAccountDeletion,
  useAccountDecision,
  useAccountList,
  useAccountRecord,
  usePasswordReset,
} from '../../features/accounts/use-accounts';
import type { WireAccountItem } from '../../features/accounts/types';
import { accountTone, formatStatusLabel, isVerifiedAccount } from '../../lib/status-presentation';

/**
 * Account management: the roster, and the decision that turns a sign-up into a student.
 *
 * Verification is the gate every later phase leans on - an account has to say `verified` before
 * an ID card can be cut for it - so this screen is deliberately more than a table. A row names the
 * student and offers one control; the answers they registered with, and every button that judges
 * them, are in the window that opens from it. Each button stays separated from the click that
 * commits it by a confirmation that names the student, because a wrong decision here either lets
 * a stranger order a card, blocks a real student from getting one, or leaves an account signed in
 * that should not be.
 *
 * Nothing here decides eligibility on its own. The route re-reads the roster row and the account
 * inside a transaction, so a decision made against a stale copy of this list is refused rather
 * than quietly applied - and the login lock is not a field this screen sends: it is derived from
 * the status the confirmation just committed.
 *
 * The reset is the one control here that is not a decision about a student. It changes a secret and
 * ends the sign-ins that secret was holding open, and it leaves the badge, the lock and the name in
 * the list exactly as they were - which is why its confirmation asks for the password twice instead
 * of asking the office to be sure about something it can see.
 *
 * The delete is the only ending this screen offers, and since 2026-11-30 it is a soft one: the account
 * leaves the roster and its login closes, while the student's filings, plastic and stored image stay on
 * file behind it. Nothing here predicts the outcome beyond that - the server takes the roster row and the
 * login under one lock, ends the live sessions it finds, and writes the entry the Recently Deleted
 * ledger is read from. Both of the moves that follow, Restore and Delete forever, belong to that shelf
 * rather than to this one, which is why a row that has been deleted is not on this screen to act on.
 */
export function AccountManagementPage(): ReactNode {
  const [page, setPage] = useState(1);
  const [typedSearch, setTypedSearch] = useState('');
  const [search, setSearch] = useState('');
  // The queue, not the roster: what the office opened this screen to do is decide the sign-ups that
  // are waiting, and every other list is one click away from here.
  const [section, setSection] = useState<AccountSection>('pending');
  // The owner's ruling of 2026-11-28: the card question is a toggle beside the search box, not a sixth
  // section. It crosses the bar - pending students without a card, verified students without a card -
  // so it narrows whichever list is open instead of replacing it.
  const [cardless, setCardless] = useState(false);
  const [openFor, setOpenFor] = useState<WireAccountItem | null>(null);
  const [target, setTarget] = useState<AccountAction | null>(null);
  const [resetting, setResetting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const list = useAccountList({
    page,
    search,
    accountStatus: section,
    card: cardless ? 'none' : '',
  });
  const decision = useAccountDecision();
  const reset = usePasswordReset();
  const deletion = useAccountDeletion();

  function submitSearch(event: FormEvent): void {
    event.preventDefault();
    setPage(1);
    setSearch(typedSearch.trim());
    setNotice(null);
  }

  /**
   * Ask the open section which of its students hold no working card.
   *
   * The same three statements a section click makes, for the same two reasons: a different set is a
   * different list, so page 4 has no right to carry over, and a confirmation open over a row the new
   * filter drops would be a decision about a student no longer on the screen. The count beside the
   * button is the `total` this request already answers with, so toggling costs one query, not two.
   */
  function toggleCardless(): void {
    setCardless((on) => !on);
    setPage(1);
    closePanels();
    setNotice(null);
  }

  function confirm(action: AccountAction): void {
    const item = openFor;
    if (!item) return;

    decision.mutate(
      { studentId: item.id, status: action.status },
      {
        onSuccess: () => {
          closePanels();
          setNotice(`${action.completion} ${displayName(item)} (${item.studentNumber}).`);
        },
      },
    );
  }

  /**
   * Send the new secret, then forget it.
   *
   * The panel unmounts on success, which is what takes the two boxes out of memory; nothing here
   * keeps the password in state the screen could re-render from, and the notice is built from the
   * count the server answered with rather than from anything the form still holds.
   */
  function confirmPassword(password: string): void {
    const item = openFor;
    if (!item) return;

    reset.mutate(
      { studentId: item.id, password },
      {
        onSuccess: (result) => {
          closePanels();
          setNotice(resetNotice(displayName(item), item.studentNumber, result.revokedSessions));
        },
      },
    );
  }

  /**
   * Ask for the account to be set aside, then get out of the way.
   *
   * A 204 leaves nothing to report but the absence, so the notice names the student and stops there; the
   * row itself goes when the list is re-read, which is the office's proof that the roster no longer
   * carries this person. What the deletion did to the records behind the account is not spelled out
   * here, because the two moves that follow - back to the roster, or out of the record for good - are
   * offered by the ledger the deletion wrote, not by this screen.
   */
  function confirmDeletion(): void {
    const item = openFor;
    if (!item) return;

    deletion.mutate(
      { studentId: item.id },
      {
        onSuccess: () => {
          closePanels();
          setNotice(`Deleted ${displayName(item)} (${item.studentNumber}).`);
        },
      },
    );
  }

  /**
   * Close the modal and every panel inside it.
   *
   * One call for both, because the only panels this screen has belong to the row the modal is showing:
   * a half-open confirmation left behind by a section change or a page turn would be a decision about
   * a student who is no longer on the screen.
   */
  function closePanels(): void {
    decision.reset();
    reset.reset();
    deletion.reset();
    setTarget(null);
    setResetting(false);
    setDeleting(false);
    setOpenFor(null);
  }

  /** The one thing a row does by itself: open the whole sign-up it stands for. */
  function open(item: WireAccountItem): void {
    decision.reset();
    reset.reset();
    deletion.reset();
    setTarget(null);
    setResetting(false);
    setDeleting(false);
    setOpenFor(item);
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            Account management
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            Every student on the roster, and the accounts waiting to be confirmed.
          </p>
        </div>

        <form onSubmit={submitSearch} className="flex items-center gap-2">
          <label className="text-sm text-ink" htmlFor="account-search">
            Search
          </label>
          <input
            id="account-search"
            type="search"
            value={typedSearch}
            onChange={(event) => setTypedSearch(event.target.value)}
            placeholder="Name, number or email"
            className="w-44 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
          <button
            type="submit"
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-brand-50"
          >
            Go
          </button>
          <button
            type="button"
            aria-pressed={cardless}
            onClick={toggleCardless}
            className={`rounded-md border px-3 py-1.5 text-sm font-medium transition-colors ${
              cardless
                ? 'border-brand-700 bg-brand-700 text-white'
                : 'border-hairline bg-surface text-ink hover:bg-brand-50'
            }`}
          >
            {CARDLESS_LABEL}
          </button>
          {cardless && list.data ? (
            <span className="text-sm text-ink-muted">{cardlessCount(list.data.total)}</span>
          ) : null}
        </form>
      </header>

      <nav aria-label="Account sections" className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          {ACCOUNT_SECTIONS.map((candidate) => (
            <button
              key={candidate.value || 'all'}
              type="button"
              aria-current={candidate.value === section ? 'page' : undefined}
              onClick={() => {
                setSection(candidate.value);
                setPage(1);
                closePanels();
                setNotice(null);
              }}
              className={`rounded-md border px-3.5 py-2 text-sm font-medium transition-colors ${
                candidate.value === section
                  ? 'border-brand-700 bg-brand-700 text-white'
                  : 'border-hairline bg-surface text-ink hover:bg-surface-muted'
              }`}
            >
              {candidate.label}
            </button>
          ))}
        </div>
        <p className="text-sm text-ink-muted">{accountSection(section).blurb}</p>
      </nav>

      {notice ? (
        <p
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-success"
        >
          {notice}
        </p>
      ) : null}

      {list.isLoading ? <LoadingPanel label="Loading the roster." /> : null}
      {list.isError ? <ErrorPanel error={list.error} context="the roster" /> : null}

      {list.data && list.data.items.length === 0 ? (
        <EmptyPanel>
          {cardless
            ? cardlessEmpty(search)
            : search
              ? `No student matches "${search}"${section ? ` in ${accountSection(section).label.toLowerCase()}` : ''}.`
              : section
                ? `No accounts are ${accountSection(section).label.toLowerCase()}.`
                : 'The roster is empty. Students appear here when their names are entered or when they register.'}
        </EmptyPanel>
      ) : null}

      {list.data && list.data.items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {list.data.items.map((item) => (
            <AccountRow
              // The id is the roster row, which survives a deleted login; the student number is
              // unique per database but a re-typed record can reuse one.
              key={item.id}
              item={item}
              onOpen={() => open(item)}
            />
          ))}
        </ul>
      ) : null}

      {openFor ? (
        <AccountDetailModal
          item={openFor}
          section={section}
          targeted={target}
          pending={decision.isPending}
          error={decision.isError ? decision.error : null}
          resetting={resetting}
          resetPending={reset.isPending}
          resetError={reset.isError ? reset.error : null}
          deleting={deleting}
          deletePending={deletion.isPending}
          deleteError={deletion.isError ? deletion.error : null}
          onAct={(action) => {
            decision.reset();
            reset.reset();
            deletion.reset();
            setResetting(false);
            setDeleting(false);
            setTarget(action);
          }}
          onCancel={() => {
            decision.reset();
            setTarget(null);
          }}
          onConfirm={() => {
            if (target) confirm(target);
          }}
          onResetStart={() => {
            decision.reset();
            setTarget(null);
            deletion.reset();
            setDeleting(false);
            reset.reset();
            setResetting(true);
          }}
          onResetCancel={() => {
            reset.reset();
            setResetting(false);
          }}
          onResetSubmit={(password) => confirmPassword(password)}
          onDeleteStart={() => {
            decision.reset();
            setTarget(null);
            reset.reset();
            setResetting(false);
            deletion.reset();
            setDeleting(true);
          }}
          onDeleteCancel={() => {
            deletion.reset();
            setDeleting(false);
          }}
          onDeleteConfirm={confirmDeletion}
          onClose={closePanels}
        />
      ) : null}

      {list.data && list.data.totalPages > 1 ? (
        <nav aria-label="Account pages" className="flex items-center justify-between gap-3 text-sm">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => {
              setPage((current) => Math.max(1, current - 1));
              closePanels();
            }}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
          >
            Previous
          </button>
          <p className="text-ink-muted">
            Page {list.data.page} of {list.data.totalPages} &middot; {list.data.total} students
          </p>
          <button
            type="button"
            disabled={page >= list.data.totalPages}
            onClick={() => {
              setPage((current) => current + 1);
              closePanels();
            }}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
          >
            Next
          </button>
        </nav>
      ) : null}
    </div>
  );
}

function AccountRow({
  item,
  onOpen,
}: {
  readonly item: WireAccountItem;
  readonly onOpen: () => void;
}): ReactNode {
  const name = displayName(item);
  // The mark is the verdict, so the row wears it and no longer spells it: `verified` is the one status
  // a check states on its own. The other three keep their words, and the section bar still offers all
  // four.
  const verified = isVerifiedAccount(item.accountStatus);
  const note = noteFor(item);

  return (
    <li className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <RowAvatar item={item} name={name} />
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-base font-semibold text-ink">
              {name}
              {verified ? <VerifiedMark /> : null}
            </p>
            <p className="mt-0.5 text-sm text-ink-muted">
              {item.studentNumber}
              {item.course ? ` · ${item.course}` : ''}
              {item.yearLevel ? ` · Year ${item.yearLevel}` : ''}
            </p>
            <p className="mt-0.5 text-xs text-ink-muted">{item.email ?? '—'}</p>
          </div>
        </div>

        <div className="flex flex-col items-end gap-2">
          {item.accountStatus === null ? (
            <StatusBadge tone="neutral" label="No account" srPrefix="Account" />
          ) : !verified ? (
            <StatusBadge
              tone={accountTone(item.accountStatus)}
              label={formatStatusLabel(item.accountStatus)}
              srPrefix="Account"
            />
          ) : null}

          <button
            type="button"
            aria-label={`Open the registration of ${name}, ${item.studentNumber}`}
            onClick={onOpen}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-brand-50"
          >
            View request
          </button>
        </div>
      </div>

      {note ? <p className="mt-2 text-xs text-ink-muted">{note}</p> : null}
    </li>
  );
}

/**
 * The row's copy of the student's own picture, at the size a list can carry.
 *
 * The bytes come the same way the window's larger photograph does - through the authorized read, so
 * nothing here puts an API path in an `<img src>` for a link copied out of a tab to reach. A page is
 * twenty rows, and the cost of that is held by the query the hook runs on: keyed by the path and
 * fresh for an hour, it downloads a face once per page rather than once per twenty-second poll,
 * which is what lets a roster that re-reads itself stay quiet on a school network.
 *
 * A student with no picture is not shown an empty circle: the two initials the row's own name is
 * built from stand in, so the column reads as people rather than as missing data.
 */
function RowAvatar({
  item,
  name,
}: {
  readonly item: WireAccountItem;
  readonly name: string;
}): ReactNode {
  const { url } = useDocumentObjectUrl(item.profilePhoto?.contentPath ?? null);

  return (
    <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-full border border-hairline bg-surface-muted">
      {url ? (
        <img src={url} alt={`Photograph of ${name}`} className="size-full object-cover" />
      ) : (
        <span aria-hidden="true" className="text-xs font-semibold text-ink-muted">
          {avatarInitials(item)}
        </span>
      )}
    </span>
  );
}

/**
 * One sign-up, read in full, with the decisions attached to it.
 *
 * The row shows who this is; this shows what they said. Every field the registration form asked for
 * arrives from `GET /students/:id` - the address, the birthday, the number they dial - because the
 * list carries a name, an email and the student's own picture, and nothing else, so a page that fetched
 * the whole record for every row would ask for a hundred students to decide about one. The picture
 * beside the heading is the same read's `profilePhoto`: what the student set as their own, put on the
 * window on 2026-11-30 and on the row on 2026-12-01, because a decision about a face is easier to
 * defend when the face is on the screen.
 *
 * The buttons moved in here from the rows for the same reason the details did: Approve and Reject are
 * easier to defend when the answers they are judging are on the same screen as the click. Each one
 * still confirms before it commits, in the panel under the buttons, and a success closes this whole
 * view and reports itself in the notice on the list behind it.
 *
 * Closing is deliberate about state. Escape, the backdrop and the Close button all go through the
 * page's `closePanels`, so a half-typed decision cannot survive the window it belonged to and be
 * confirmed against the next student opened.
 */
function AccountDetailModal({
  item,
  section,
  targeted,
  pending,
  error,
  resetting,
  resetPending,
  resetError,
  deleting,
  deletePending,
  deleteError,
  onAct,
  onCancel,
  onConfirm,
  onResetStart,
  onResetCancel,
  onResetSubmit,
  onDeleteStart,
  onDeleteCancel,
  onDeleteConfirm,
  onClose,
}: {
  readonly item: WireAccountItem;
  readonly section: AccountSection;
  readonly targeted: AccountAction | null;
  readonly pending: boolean;
  readonly error: unknown;
  readonly resetting: boolean;
  readonly resetPending: boolean;
  readonly resetError: unknown;
  readonly deleting: boolean;
  readonly deletePending: boolean;
  readonly deleteError: unknown;
  readonly onAct: (action: AccountAction) => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly onResetStart: () => void;
  readonly onResetCancel: () => void;
  readonly onResetSubmit: (password: string) => void;
  readonly onDeleteStart: () => void;
  readonly onDeleteCancel: () => void;
  readonly onDeleteConfirm: () => void;
  readonly onClose: () => void;
}): ReactNode {
  const record = useAccountRecord(item.id);
  const panel = useRef<HTMLDivElement>(null);
  const actions = actionsFor(item);
  const name = displayName(item);
  const verified = isVerifiedAccount(item.accountStatus);
  const resettable = canResetPassword(section);
  // One predicate stands behind both endings: each needs a login to destroy, and neither is filtered on
  // paperwork this list cannot see. `deletableAccount` says why a guess would be worse than a refusal.
  const deletable = deletableAccount(item);

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.key === 'Escape') onClose();
    }

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    panel.current?.focus();
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink/40 p-4 sm:p-8"
      // The backdrop is a click outside the panel, and only that: a click that began on a button and
      // ended here as the pointer moved must not close the window mid-decision.
      onMouseUp={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-detail-title"
        tabIndex={-1}
        className="w-full max-w-2xl rounded-lg border border-hairline bg-surface p-5 shadow-lg outline-none"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <ProfilePhotograph
              path={record.data?.profilePhoto?.contentPath ?? null}
              pending={record.isPending}
              name={name}
            />

            <div className="min-w-0">
              <h2
                id="account-detail-title"
                className="flex items-center gap-1.5 text-lg font-semibold text-ink"
              >
                {name}
                {verified ? <VerifiedMark /> : null}
              </h2>
              <p className="mt-0.5 text-sm text-ink-muted">
                {item.studentNumber}
                {item.accountStatus
                  ? ` · ${formatStatusLabel(item.accountStatus)}`
                  : ' · No account'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
          >
            Close
          </button>
        </div>

        {record.isLoading ? (
          <div className="mt-4">
            <LoadingPanel label="Reading what this student registered with." />
          </div>
        ) : null}
        {record.isError ? (
          <div className="mt-4">
            <ErrorPanel error={record.error} context="this registration" />
          </div>
        ) : null}

        {record.data ? (
          <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
            {registrationRows(record.data, item.email).map((row) => (
              <div key={row.label}>
                <dt className="text-xs text-ink-muted">{row.label}</dt>
                <dd className="mt-0.5 text-ink">{row.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        <div className="mt-5 flex flex-wrap gap-2 border-t border-hairline pt-4">
          {actions.map((action) => (
            <button
              key={action.status}
              type="button"
              aria-label={`${action.label} ${name}, ${item.studentNumber}`}
              onClick={() => onAct(action)}
              className={actionButton(action.tone)}
            >
              {action.label}
            </button>
          ))}

          {resettable ? (
            <button
              type="button"
              aria-label={`Reset password for ${name}, ${item.studentNumber}`}
              onClick={onResetStart}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-brand-50"
            >
              Reset password
            </button>
          ) : null}

          {deletable ? (
            <button
              type="button"
              aria-label={`Delete the account of ${name}, ${item.studentNumber}`}
              onClick={onDeleteStart}
              className={actionButton('danger')}
            >
              Delete
            </button>
          ) : null}

          {actions.length === 0 && !resettable && !deletable ? (
            <p className="text-sm text-ink-muted">
              {noteFor(item) ?? 'No decision is offered here.'}
            </p>
          ) : null}
        </div>

        {targeted ? (
          <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3">
            <p className="text-sm text-ink">
              <span className="font-semibold">
                {targeted.label} {name} ({item.studentNumber})?
              </span>{' '}
              {targeted.consequence}
            </p>

            {error ? (
              <div className="mt-2">
                <ErrorPanel error={error} context="this account" />
              </div>
            ) : null}

            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={pending}
                onClick={onConfirm}
                className={actionButton(targeted.tone)}
              >
                {pending ? 'Working…' : `Confirm ${targeted.label}`}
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
        ) : null}

        {resetting ? (
          <PasswordResetPanel
            item={item}
            pending={resetPending}
            error={resetError}
            onCancel={onResetCancel}
            onSubmit={onResetSubmit}
          />
        ) : null}

        {deleting ? (
          <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3">
            <p className="text-sm text-ink">
              <span className="font-semibold">
                Delete the account of {name} ({item.studentNumber})?
              </span>{' '}
              {DELETE_CONSEQUENCE}
            </p>
            <p className="mt-2 text-xs text-ink-muted">
              The account is listed under Recently Deleted as soon as this commits, and both of the
              moves that follow belong to that shelf: Restore brings the login back, and Delete
              forever erases the student with the filings, the plastic and the stored picture they
              own.
            </p>

            {deleteError ? (
              <div className="mt-2">
                <ErrorPanel error={deleteError} context="the deletion" />
              </div>
            ) : null}

            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={deletePending}
                onClick={onDeleteConfirm}
                className={actionButton('danger')}
              >
                {deletePending ? 'Working…' : 'Confirm delete'}
              </button>
              <button
                type="button"
                onClick={onDeleteCancel}
                className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The picture the student set for themselves, beside the name the office is judging.
 *
 * The path comes from the roster row (`students.profile_photo_*`), which is the photograph edited on the
 * student's own profile screen - not the upload an application carries, and not the picture a card is
 * printed from. The comment on `WireProfilePhoto` is the rule; this box is where a reader meets it.
 *
 * The bytes are fetched the way every other picture in the app is fetched, because the endpoint takes a
 * bearer header and re-runs the check: `contentPath` is an API path and cannot go in a `src`.
 *
 * While the record is still being read there is no path to ask for, and the frame stays empty rather
 * than saying "No photo" about a student whose profile has not been looked at yet.
 */
function ProfilePhotograph({
  path,
  pending,
  name,
}: {
  readonly path: string | null;
  readonly pending: boolean;
  readonly name: string;
}): ReactNode {
  const { url } = useDocumentObjectUrl(path);

  return (
    <div className="grid size-20 shrink-0 place-items-center overflow-hidden rounded-lg border border-hairline bg-surface-muted sm:size-28">
      {url ? (
        <img src={url} alt={`Photograph of ${name}`} className="size-full object-cover" />
      ) : null}
      {!url && !pending ? (
        <span className="px-1 text-center text-xs text-ink-muted">No photo</span>
      ) : null}
    </div>
  );
}

/**
 * The two boxes that hand a student a secret they did not choose.
 *
 * The typed values live in this component and nowhere else, which is the point: closing the panel
 * unmounts it and the password goes with it. Nothing here caches the secret, puts it in a notice, or
 * puts it in a URL - it travels once, in the body of one request, and what comes back is a count.
 */
function PasswordResetPanel({
  item,
  pending,
  error,
  onCancel,
  onSubmit,
}: {
  readonly item: WireAccountItem;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onCancel: () => void;
  readonly onSubmit: (password: string) => void;
}): ReactNode {
  const [form, setForm] = useState<ResetForm>(EMPTY_RESET_FORM);
  const [touched, setTouched] = useState<Partial<Record<ResetField, boolean>>>({});
  const [attempted, setAttempted] = useState(false);
  const errors = validateReset(form);
  const name = displayName(item);

  // Same rule the sign-up form uses: a box the administrator has not reached is not a mistake, so
  // nothing is flagged until that box has been left or Confirm reset has been pressed.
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
        <span className="font-semibold">
          Reset the password for {name} ({item.studentNumber})?
        </span>{' '}
        They will sign in with what you type here and not with what they had. Whatever they had open
        is signed out; a tab that already holds a token keeps using it until that token expires on
        its own.
      </p>

      <div className="mt-2 flex flex-col gap-2">
        <label className="text-sm text-ink" htmlFor={`reset-password-${item.id}`}>
          New password
          <input
            id={`reset-password-${item.id}`}
            type="password"
            value={form.password}
            // `new-password`, not `off`: a manager that offered the office's own secret here would
            // save a student account under the administrator's credentials.
            autoComplete="new-password"
            onChange={(event) => change('password', event.target.value)}
            onBlur={() => setTouched((current) => ({ ...current, password: true }))}
            className="mt-1 block w-full max-w-sm rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>
        {visibleErrors.password ? <FieldError message={visibleErrors.password} /> : null}

        <label className="text-sm text-ink" htmlFor={`reset-confirm-${item.id}`}>
          Confirm new password
          <input
            id={`reset-confirm-${item.id}`}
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

        <p className="text-xs text-ink-muted">{RESET_PASSWORD_HINT}</p>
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

function actionButton(tone: AccountAction['tone']): string {
  const colours =
    tone === 'success'
      ? 'border-emerald-300 text-success hover:bg-emerald-50'
      : tone === 'danger'
        ? 'border-red-300 text-danger hover:bg-red-50'
        : 'border-amber-300 text-warning hover:bg-amber-50';

  return `rounded-md border px-3 py-1.5 text-sm font-semibold transition-colors disabled:opacity-50 ${colours}`;
}
