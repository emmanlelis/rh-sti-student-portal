import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

import type { VisitorIdType, VisitorPassStatus, VisitorWindowState } from '@rh-sti/shared';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { TwoStepButton } from '../../components/ui/TwoStepButton';
import {
  hasErrors,
  idReturnNotice,
  newVisitorForm,
  passNotice,
  validateVisitorForm,
  visitorDetailRows,
  visitorIdTypeName,
  visitorRequestBody,
  visitorRowId,
  visitorTone,
  VISITOR_ID_TYPE_OPTIONS,
  VISITOR_STATUS_FILTERS,
  VISITOR_WINDOW_FILTERS,
  type VisitorForm,
  type VisitorFormErrors,
} from '../../features/visitors/book-model';
import type { WireVisitorPass } from '../../features/visitors/types';
import {
  useIssueVisitorPass,
  useRecordIdReturn,
  useRevokeVisitorPass,
  useReturnVisitorPass,
  useVisitorBook,
  useVisitorDetail,
} from '../../features/visitors/use-visitors';
import { formatDateTime } from '../../lib/status-presentation';

/**
 * The three writes a visit can be given, each named for the route it presses.
 *
 * Two of them end the visit and one of them does not: the recovery records that a document walked back
 * to the desk for a visit that was already closed.
 */
type Ending = 'returned' | 'revoked' | 'recovered';

/**
 * What the read of one visit has to say, on the row that asked for it.
 *
 * `fullNumber` is `undefined` while `GET /visitors/:id` has not answered, which is how a panel knows the
 * difference between a document the school never recorded and one it has not been told about yet. A row
 * whose panel is shut has no `VisitDetail` at all, and no number to render.
 */
type VisitDetail = {
  readonly isLoading: boolean;
  readonly error: unknown;
  readonly fullNumber: string | null | undefined;
};

/**
 * The visitor book: the desk writes a visit, the gate reads it.
 *
 * One screen, because one desk does all of this work - a name arrives at reception, a card from the
 * drawer is lent to them, and the same person closes the visit when they leave. The book has no other
 * surface, and the visit is not editable here: the API offers five writes and this screen uses exactly
 * those five, so a window that needs changing is ended and booked again rather than rewritten, which is
 * the same rule the table's own guard enforces.
 *
 * Three things the screen refuses to decide for itself:
 *
 * - **whether a pass is still open, and whose document is still in the drawer.** `canClose` and
 *   `canRecordIdReturn` are what the row says when it is read; every write re-reads the pass under a
 *   lock, so the copy that is two minutes stale answers with the server's sentence rather than with a
 *   second row in the book.
 * - **what the moment is.** Every time on this page is the server's - the window was judged against
 *   `readAt`, and an ending is stamped inside the statement that writes it. The browser's clock is used
 *   once, to pre-fill a booking the desk has not typed yet.
 * - **what the number on the document is.** A row wears the mask the list sent it, and the number
 *   itself arrives only on the read an administrator makes by opening one row. Nothing on this screen
 *   can render a whole number the screen was never given.
 *
 * The status a row wears is the shared `displayLabel`, not the column: a pass whose window ran out an
 * hour ago is still `active` in the table because nobody ended it, and reads Expired here in amber
 * because that is the question the office is asking.
 */
export function VisitorBookPage(): ReactNode {
  const [form, setForm] = useState<VisitorForm>(() => newVisitorForm(Date.now()));
  const [errors, setErrors] = useState<VisitorFormErrors>({});
  const [status, setStatus] = useState<VisitorPassStatus | ''>('');
  const [windowState, setWindowState] = useState<VisitorWindowState | ''>('');
  const [searchDraft, setSearchDraft] = useState('');
  const [search, setSearch] = useState('');
  const [idDraft, setIdDraft] = useState('');
  const [idNumber, setIdNumber] = useState('');
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const book = useVisitorBook({ page, status, window: windowState, search, idNumber });
  const detail = useVisitorDetail(openId);
  const issue = useIssueVisitorPass();
  const giveBack = useReturnVisitorPass();
  const revoke = useRevokeVisitorPass();
  const recover = useRecordIdReturn();

  const items = book.data?.items ?? [];

  /** Any write closes an open confirmation panel first, so one row is being worked on at a time. */
  function resetEndings(): void {
    giveBack.reset();
    revoke.reset();
    recover.reset();
  }

  function submitIssue(event: FormEvent): void {
    event.preventDefault();
    setNotice(null);

    const problems = validateVisitorForm(form, Date.now());
    setErrors(problems);
    if (hasErrors(problems)) return;

    resetEndings();
    issue.mutate(visitorRequestBody(form), {
      onSuccess: (result) => {
        setNotice(passNotice(result.pass));
        // A fresh window for the next visitor, so a booking typed at 09:00 is not lent out until 17:00.
        setForm(newVisitorForm(Date.now()));
        setErrors({});
      },
    });
  }

  /** The two endings and the one recovery: three routes, and never a field on a body. */
  function end(pass: WireVisitorPass, ending: Ending): void {
    setNotice(null);
    const write = ending === 'returned' ? giveBack : ending === 'revoked' ? revoke : recover;

    write.mutate(
      { visitorId: pass.id },
      {
        onSuccess: (result) => {
          setNotice(ending === 'recovered' ? idReturnNotice(result.pass) : passNotice(result.pass));
        },
      },
    );
  }

  /** The one row a write belongs to, so a pending state or a refusal never shows on a neighbour. */
  function endingState(pass: WireVisitorPass, ending: Ending) {
    const write = ending === 'returned' ? giveBack : ending === 'revoked' ? revoke : recover;
    const mine = write.variables?.visitorId === pass.id;

    return {
      isPending: write.isPending && mine,
      error: write.isError && mine ? write.error : null,
      discard: () => {
        if (mine) write.reset();
      },
    };
  }

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">Visitor book</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Who is in the building on a borrowed card, the plastic they carry, and when the pass stops
          opening the gate.
        </p>
      </header>

      {notice ? (
        <p
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-success"
        >
          {notice}
        </p>
      ) : null}

      <section className="rounded-lg border border-hairline bg-surface p-4 shadow-xs sm:p-5">
        <h2 className="text-lg font-semibold tracking-tight text-ink">Register a visitor</h2>
        <p className="mt-1 text-sm text-ink-muted">
          The card must already be drawer stock set aside as a visitor&rsquo;s pass, and it can only
          be on one open visit at a time.
        </p>

        <form className="mt-4 flex flex-col gap-4" onSubmit={submitIssue}>
          <div className="grid gap-4 sm:grid-cols-2">
            <PassField
              id="visitor-full-name"
              label="Visitor"
              hint="The name they give at the desk."
              value={form.fullName}
              error={errors.fullName}
              onChange={(value) => setForm({ ...form, fullName: value })}
            />
            <PassField
              id="visitor-host"
              label="Seeing"
              hint="The staff member or office they came for."
              value={form.host}
              error={errors.host}
              onChange={(value) => setForm({ ...form, host: value })}
            />
          </div>

          <PassField
            id="visitor-purpose"
            label="Purpose"
            hint="Why they came - a sentence is fine."
            value={form.purpose}
            error={errors.purpose}
            onChange={(value) => setForm({ ...form, purpose: value })}
          />

          <div className="grid gap-4 sm:grid-cols-2">
            <PassChoice
              id="visitor-id-type"
              label="Presented ID"
              placeholder="Choose the document"
              hint="What they left on the counter while they are in the building."
              value={form.presentedIdType}
              error={errors.presentedIdType}
              options={VISITOR_ID_TYPE_OPTIONS}
              onChange={(value) =>
                setForm({ ...form, presentedIdType: value as VisitorIdType | '' })
              }
            />
            <PassField
              id="visitor-id-number"
              label="ID number"
              placeholder="Copy it as printed"
              hint="The book keeps the last four characters on screen; the rest is for the drawer."
              value={form.presentedIdNumber}
              error={errors.presentedIdNumber}
              onChange={(value) => setForm({ ...form, presentedIdNumber: value })}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <PassField
              id="visitor-uid"
              label="Card UID"
              placeholder="Scan or type it"
              hint="The number on the plastic being lent out."
              value={form.uid}
              error={errors.uid}
              onChange={(value) => setForm({ ...form, uid: value })}
            />
            <PassField
              id="visitor-from"
              label="Valid from"
              type="datetime-local"
              hint="When the gate starts opening for them."
              value={form.validFrom}
              error={errors.validFrom}
              onChange={(value) => setForm({ ...form, validFrom: value })}
            />
            <PassField
              id="visitor-until"
              label="Valid until"
              type="datetime-local"
              hint="The first instant the gate no longer opens."
              value={form.validUntil}
              error={errors.validUntil}
              onChange={(value) => setForm({ ...form, validUntil: value })}
            />
          </div>

          {issue.isError ? <ErrorPanel error={issue.error} context="the booking" /> : null}

          <p>
            <button
              type="submit"
              disabled={issue.isPending}
              className="rounded-md border border-brand-600 bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
            >
              {issue.isPending ? 'Booking…' : 'Issue pass'}
            </button>
          </p>
        </form>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="visitor-status" className="text-sm font-medium text-ink">
              Visit
            </label>
            <select
              id="visitor-status"
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as VisitorPassStatus | '');
                setPage(1);
                resetEndings();
              }}
              className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm text-ink"
            >
              {VISITOR_STATUS_FILTERS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="visitor-window" className="text-sm font-medium text-ink">
              Window
            </label>
            <select
              id="visitor-window"
              value={windowState}
              onChange={(event) => {
                setWindowState(event.target.value as VisitorWindowState | '');
                setPage(1);
                resetEndings();
              }}
              className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm text-ink"
            >
              {VISITOR_WINDOW_FILTERS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <form
            className="flex flex-1 items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              resetEndings();
              setNotice(null);
              setSearch(searchDraft.trim());
              setIdNumber(idDraft.trim());
              setPage(1);
            }}
          >
            <div className="flex min-w-40 flex-1 flex-col gap-1">
              <label htmlFor="visitor-search" className="text-sm font-medium text-ink">
                Search
              </label>
              <input
                id="visitor-search"
                value={searchDraft}
                placeholder="Visitor or host"
                autoComplete="off"
                onChange={(event) => setSearchDraft(event.target.value)}
                className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted"
              />
            </div>
            <div className="flex min-w-40 flex-1 flex-col gap-1">
              <label htmlFor="visitor-id-search" className="text-sm font-medium text-ink">
                ID number
              </label>
              <input
                id="visitor-id-search"
                value={idDraft}
                placeholder="Whole number, as printed"
                autoComplete="off"
                onChange={(event) => setIdDraft(event.target.value)}
                className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted"
              />
            </div>
            <button
              type="submit"
              className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm font-semibold text-ink transition-colors hover:bg-brand-50"
            >
              Find
            </button>
          </form>
        </div>

        {book.isLoading ? <LoadingPanel label="Loading the visitor book." /> : null}
        {book.isError ? <ErrorPanel error={book.error} context="the visitor book" /> : null}

        {book.data && items.length === 0 ? (
          <EmptyPanel>
            {search.length > 0 || idNumber.length > 0 || status !== '' || windowState !== ''
              ? 'No visit answers that question. Clear the search, the window or the status to read the whole book.'
              : 'Nobody is booked in. A visit written here is the only thing that lets a borrowed card through the gate.'}
          </EmptyPanel>
        ) : null}

        {items.length > 0 ? (
          <ul className="flex flex-col gap-3">
            {items.map((pass) => {
              const isOpen = openId === pass.id;

              return (
                <VisitRow
                  key={pass.id}
                  pass={pass}
                  open={isOpen}
                  detail={
                    isOpen
                      ? {
                          isLoading: detail.isLoading,
                          error: detail.isError ? detail.error : null,
                          // Undefined until the read lands, which is what keeps a whole number off a
                          // panel that has not been given one.
                          fullNumber: detail.data?.pass.presentedIdNumber,
                        }
                      : null
                  }
                  onToggle={() => setOpenId(isOpen ? null : pass.id)}
                  onEnd={end}
                  endingState={(ending) => endingState(pass, ending)}
                  isBusy={giveBack.isPending || revoke.isPending || recover.isPending}
                />
              );
            })}
          </ul>
        ) : null}

        {book.data && book.data.totalPages > 1 ? (
          <nav
            aria-label="Visitor book pages"
            className="flex items-center justify-between gap-3 text-sm"
          >
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => {
                setPage((current) => Math.max(1, current - 1));
                setOpenId(null);
              }}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
            >
              Previous
            </button>
            <p className="text-ink-muted">
              Page {book.data.page} of {book.data.totalPages} &middot; {book.data.total} visits
            </p>
            <button
              type="button"
              disabled={page >= book.data.totalPages}
              onClick={() => {
                setPage((current) => current + 1);
                setOpenId(null);
              }}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
            >
              Next
            </button>
          </nav>
        ) : null}
      </section>
    </div>
  );
}

/**
 * One visit, the two ways it ends, and the one thing that can still be recorded after it ended.
 *
 * Return is a single press and Revoke is a two-step one, because the two endings carry different
 * consequences for the plastic: a returned card is back in the drawer and can be lent again, while a
 * revoked one left the building in somebody&rsquo;s pocket and the register has a card to account for
 * afterwards. Neither button appears on a pass the desk has already ended - the row says so, and the
 * route would refuse the write anyway.
 *
 * A revoked visit ends with the school still holding the visitor&rsquo;s document, so its row wears an
 * `ID still held` badge and carries the third button - two-step, because signing away a person&rsquo;s
 * passport is not a mis-click you want to make once. `canRecordIdReturn` is the server&rsquo;s word for
 * both, which is why a returned visit and a legacy row show neither.
 */
function VisitRow({
  pass,
  open,
  detail,
  onToggle,
  onEnd,
  endingState,
  isBusy,
}: {
  readonly pass: WireVisitorPass;
  readonly open: boolean;
  readonly detail: VisitDetail | null;
  readonly onToggle: () => void;
  readonly onEnd: (pass: WireVisitorPass, ending: Ending) => void;
  readonly endingState: (ending: Ending) => {
    isPending: boolean;
    error: unknown;
    discard: () => void;
  };
  readonly isBusy: boolean;
}): ReactNode {
  const tone = visitorTone(pass);
  const returned = endingState('returned');
  const revoked = endingState('revoked');
  const recovered = endingState('recovered');
  const custody = visitorRowId(pass);

  return (
    <li className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-base font-semibold text-ink">{pass.fullName}</p>
          <p className="mt-0.5 text-sm text-ink-muted">
            {pass.host} &middot; {pass.purpose}
          </p>
          <p className="mt-0.5 text-xs text-ink-muted">
            card {pass.uidDisplay} &middot; {formatDateTime(pass.validFrom)} &rarr;{' '}
            {formatDateTime(pass.validUntil)}
            {custody ? ` · ${custody}` : null}
          </p>
        </div>

        <div className="flex flex-col items-end gap-2">
          <div className="flex flex-wrap justify-end gap-1.5">
            <StatusBadge tone={tone} label={pass.displayLabel} srPrefix="Visit" />
            {pass.canRecordIdReturn ? (
              <StatusBadge tone="warning" label="ID still held" srPrefix="Document" />
            ) : null}
          </div>

          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            className="rounded-md border border-hairline bg-surface px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-brand-50 hover:text-brand-700"
          >
            {open ? 'Hide details' : 'Details'}
          </button>
        </div>
      </div>

      {pass.canClose ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onEnd(pass, 'returned')}
            aria-label={`Mark the pass returned for ${pass.fullName}, card ${pass.uidDisplay}`}
            className="rounded-md border border-emerald-300 bg-surface px-3 py-1.5 text-sm font-semibold text-success transition-colors hover:bg-emerald-50 disabled:opacity-50"
          >
            {returned.isPending ? 'Returning…' : 'Return'}
          </button>

          <TwoStepButton
            question={`Revoke ${pass.fullName}'s pass? The gate stops opening for card ${pass.uidDisplay} at once, and the visit is closed as revoked rather than returned.`}
            actionLabel="Revoke"
            confirmLabel="Yes, revoke the pass"
            pendingLabel="Revoking…"
            danger
            isPending={revoked.isPending}
            error={revoked.error}
            onConfirm={() => onEnd(pass, 'revoked')}
            onCancel={revoked.discard}
          />
        </div>
      ) : null}

      {pass.canRecordIdReturn ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <TwoStepButton
            question={`Record ${pass.fullName}'s ${visitorIdTypeName(
              pass,
            ).toLowerCase()} as handed back? The visit stays revoked - this writes only that the document left the drawer.`}
            actionLabel="Record ID returned"
            confirmLabel="Yes, the document was returned"
            pendingLabel="Recording…"
            isPending={recovered.isPending}
            error={recovered.error}
            onConfirm={() => onEnd(pass, 'recovered')}
            onCancel={recovered.discard}
          />
        </div>
      ) : null}

      {open ? (
        <>
          {detail?.isLoading ? <LoadingPanel label="Loading the document on this visit." /> : null}
          {detail?.error ? <ErrorPanel error={detail.error} context="the visit" /> : null}

          <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-3 border-t border-hairline pt-3 text-sm sm:grid-cols-2">
            {visitorDetailRows(pass, detail?.fullNumber).map((row) => (
              <div key={row.label}>
                <dt className="text-xs text-ink-muted">{row.label}</dt>
                <dd className="mt-0.5 text-ink">{row.value}</dd>
              </div>
            ))}
          </dl>
        </>
      ) : null}
    </li>
  );
}

function PassField({
  id,
  label,
  value,
  hint,
  error,
  type = 'text',
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  hint: string;
  error: string | undefined;
  type?: 'text' | 'datetime-local';
  placeholder?: string;
  onChange: (value: string) => void;
}): ReactNode {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-hint`}
        className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
          error ? 'border-red-300' : 'border-hairline'
        }`}
      />
      <p id={`${id}-hint`} className="text-xs text-ink-muted">
        {error ? (
          <span role="alert" className="text-danger">
            {error}
          </span>
        ) : (
          hint
        )}
      </p>
    </div>
  );
}

/**
 * The same box, drawn from a list rather than typed.
 *
 * A document is one of eight things the school has a word for, so the desk chooses rather than spells -
 * and the placeholder is a real option with no value, because a box that opens on `Passport` books a
 * passport against a visitor who showed a driver&rsquo;s licence.
 */
function PassChoice({
  id,
  label,
  value,
  hint,
  error,
  placeholder,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  hint: string;
  error: string | undefined;
  placeholder: string;
  options: readonly { readonly value: string; readonly label: string }[];
  onChange: (value: string) => void;
}): ReactNode {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-hint`}
        className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink ${
          error ? 'border-red-300' : 'border-hairline'
        }`}
      >
        <option value="">{placeholder}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <p id={`${id}-hint`} className="text-xs text-ink-muted">
        {error ? (
          <span role="alert" className="text-danger">
            {error}
          </span>
        ) : (
          hint
        )}
      </p>
    </div>
  );
}
