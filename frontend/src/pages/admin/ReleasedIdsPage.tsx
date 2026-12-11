import { useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { VerifiedMark } from '../../components/ui/VerifiedMark';
import {
  cardActionsFor,
  cardNoteFor,
  type CardAction,
} from '../../features/id-records/card-actions';
import type { WireIdRecordQueueItem } from '../../features/id-records/types';
import { useDeactivateCard, useIdRecordQueue } from '../../features/id-records/use-id-records';
import { useReportRfidLost } from '../../features/rfid/use-rfid';
import {
  formatDateTime,
  formatStatusLabel,
  isVerifiedAccount,
} from '../../lib/status-presentation';

/**
 * Released IDs: the register of every card that left the office.
 *
 * The owner ruled the scope on 2026-11-24: the register holds all handed-over cards, not the
 * `released` ones alone. A replacement supersedes a card the student was holding and a withdrawal
 * stops one the student was holding, so both closed statuses are reachable only through the
 * hand-over - which is what makes the three of them one fact rather than three filters, and why the
 * read asks it as `status=handed_over` instead of asking three times.
 *
 * Each row says what the card queue already says about itself: who it belongs to, which request cut
 * it, and how long it has carried its status. The office ruled that on the same day, so the register
 * is the queue's own read with a narrower question, and no release-attribution column travels on it.
 *
 * Mark as lost replaced Deactivate here on 2026-11-24, the day after the register opened: the office
 * does not withdraw a card it handed over, it reports one as lost, and the word matters because the
 * row is read afterwards as a loss. The ruling is about the name and the pair of writes, not about a
 * new state - there is no `lost` card status, and the owner ruled against adding one. So the click
 * commits the card's existing withdrawal and, when the row carries a live credential, the credential's
 * own lost report. The button comes from `cardActionsFor`, so only a `released` row offers it, and a
 * `replaced` or `deactivated` row says in words why it has no buttons at all. Nothing else is writable
 * here - printing, readiness and the hand-over belong to the screens that own those stages.
 *
 * The search is server-side like the shelf's filters, because the register is paged: a box that
 * filtered the twenty rows already fetched would hide the twenty-first card that matches, and a
 * register is read by looking for one student in it.
 */
export function ReleasedIdsPage(): ReactNode {
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [confirmation, setConfirmation] = useState<{
    item: WireIdRecordQueueItem;
    action: CardAction;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const register = useIdRecordQueue({
    page,
    status: 'handed_over',
    ...(appliedSearch ? { search: appliedSearch } : {}),
  });
  const withdraw = useDeactivateCard();
  const loseCredential = useReportRfidLost();

  const isWorking = withdraw.isPending || loseCredential.isPending;
  const credentialFailed = loseCredential.isError;
  const failure = withdraw.error ?? loseCredential.error ?? null;

  function closePanels(): void {
    withdraw.reset();
    loseCredential.reset();
    setConfirmation(null);
  }

  function startAction(item: WireIdRecordQueueItem, action: CardAction): void {
    closePanels();
    setNotice(null);
    setConfirmation({ item, action });
  }

  function confirmAction(item: WireIdRecordQueueItem, action: CardAction): void {
    withdraw.mutate(
      { recordId: item.id },
      {
        onSuccess: () => {
          const assignmentId = item.rfidAssignmentId;
          const name = `${item.fullName} (${item.idNumber})`;

          if (!assignmentId) {
            setConfirmation(null);
            setNotice(`${action.completion}: ${name}. No RFID credential was on the holder.`);
            return;
          }

          loseCredential.mutate(
            { assignmentId },
            {
              onSuccess: () => {
                setConfirmation(null);
                setNotice(`${action.completion}: ${name}. The credential was reported lost too.`);
              },
            },
          );
        },
      },
    );
  }

  const lossReportFor = (status: WireIdRecordQueueItem['status']): CardAction | null =>
    cardActionsFor(status).find((action) => action.kind === 'deactivate') ?? null;

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">Released IDs</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Every card handed to a student, including the ones issued in place of a lost or damaged
          card.
        </p>
      </header>

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setAppliedSearch(searchInput.trim());
          setPage(1);
          closePanels();
          setNotice(null);
        }}
      >
        <label className="text-sm text-ink" htmlFor="released-search">
          Search the register
          <input
            id="released-search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Student number, name, card or request number, partly"
            maxLength={120}
            className="mt-1 block w-72 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>
        <button
          type="submit"
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-brand-50"
        >
          Search
        </button>
        {appliedSearch ? (
          <button
            type="button"
            onClick={() => {
              setSearchInput('');
              setAppliedSearch('');
              setPage(1);
              closePanels();
              setNotice(null);
            }}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
          >
            Clear
          </button>
        ) : null}
      </form>

      {notice ? (
        <p
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-success"
        >
          {notice}
        </p>
      ) : null}

      {register.isLoading ? <LoadingPanel label="Loading released cards." /> : null}
      {register.isError ? <ErrorPanel error={register.error} context="the register" /> : null}

      {register.data && register.data.items.length === 0 ? (
        <EmptyPanel>
          {appliedSearch
            ? `No card handed over matches “${appliedSearch}”. The register searches released, replaced and deactivated cards, and nothing still on the office's shelf.`
            : 'No card has been handed over yet. A released card joins this register the moment the counter records the hand-over.'}
        </EmptyPanel>
      ) : null}

      {register.data && register.data.items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {register.data.items.map((item) => {
            const move = lossReportFor(item.status);
            const targeted = confirmation?.item.id === item.id ? confirmation.action : null;
            const note = cardNoteFor(item.status);

            return (
              <li
                key={item.id}
                className="rounded-lg border border-hairline bg-surface p-4 shadow-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5 text-base font-semibold text-ink">
                      {item.fullName}
                      {isVerifiedAccount(item.accountStatus) ? <VerifiedMark /> : null}
                    </p>
                    <p className="mt-0.5 text-sm text-ink-muted">
                      {item.idNumber} &middot; {item.studentNumber} &middot;{' '}
                      {item.issueType === 'replacement' ? 'Replacement card' : 'First card'}
                    </p>
                    <p className="mt-0.5 text-xs text-ink-muted">
                      {item.applicationNumber} &middot; {formatStatusLabel(item.status)} since{' '}
                      {formatDateTime(item.updatedAt)}
                    </p>
                    {item.rfidAssignmentId ? (
                      <p className="mt-1">
                        <StatusBadge
                          tone="info"
                          label="RFID tagged"
                          srPrefix="Holder's credential"
                        />
                      </p>
                    ) : null}
                    {note ? <p className="mt-1 text-xs text-ink-muted">{note}</p> : null}
                  </div>

                  {move && !targeted ? (
                    <button
                      type="button"
                      aria-label={`${move.label} for ${item.fullName}, card ${item.idNumber}`}
                      onClick={() => startAction(item, move)}
                      className={actionButton(move.tone)}
                    >
                      {move.label}
                    </button>
                  ) : null}
                </div>

                {targeted ? (
                  <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3">
                    <p className="text-sm text-ink">
                      <span className="font-semibold">
                        {targeted.label} for {item.fullName} ({item.idNumber})?
                      </span>{' '}
                      {targeted.consequence}
                    </p>

                    {failure ? (
                      <div className="mt-2">
                        <ErrorPanel
                          error={failure}
                          context={credentialFailed ? 'the RFID credential' : 'this card'}
                        />
                        {credentialFailed ? (
                          <p className="mt-1 text-xs text-warning">
                            The card is already withdrawn, so confirming again only retries the
                            credential.
                          </p>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        disabled={isWorking}
                        onClick={() => confirmAction(item, targeted)}
                        className={actionButton(targeted.tone)}
                      >
                        {isWorking ? 'Working…' : `Confirm ${targeted.label.toLowerCase()}`}
                      </button>
                      <button
                        type="button"
                        onClick={closePanels}
                        className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {register.data ? (
        <nav
          aria-label="Released IDs pages"
          className="flex items-center justify-between gap-3 text-sm"
        >
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage(Math.max(1, page - 1))}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
          >
            Previous
          </button>
          <p className="text-ink-muted">
            Page {register.data.page} of {register.data.totalPages} &middot; {register.data.total}{' '}
            {register.data.total === 1 ? 'card' : 'cards'}
          </p>
          <button
            type="button"
            disabled={page >= register.data.totalPages}
            onClick={() => setPage(page + 1)}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
          >
            Next
          </button>
        </nav>
      ) : null}
    </div>
  );
}

function actionButton(tone: CardAction['tone']): string {
  const colours =
    tone === 'success'
      ? 'border-emerald-300 text-success hover:bg-emerald-50'
      : tone === 'danger'
        ? 'border-red-300 text-danger hover:bg-red-50'
        : tone === 'warning'
          ? 'border-amber-300 text-warning hover:bg-amber-50'
          : 'border-hairline text-ink hover:bg-brand-50';

  return `rounded-md border bg-surface px-3 py-1.5 text-sm font-semibold transition-colors disabled:opacity-50 ${colours}`;
}
