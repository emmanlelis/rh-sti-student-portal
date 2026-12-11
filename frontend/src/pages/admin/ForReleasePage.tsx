import { useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { VerifiedMark } from '../../components/ui/VerifiedMark';
import { cardActionsFor, type CardAction } from '../../features/id-records/card-actions';
import type { WireIdRecordList, WireIdRecordQueueItem } from '../../features/id-records/types';
import { useIdRecordQueue, useReleaseCard } from '../../features/id-records/use-id-records';
import {
  formatDateTime,
  formatStatusLabel,
  isVerifiedAccount,
} from '../../lib/status-presentation';

/**
 * The counter's shelf: the cards the office has been told to come for and has not yet handed over.
 *
 * One stage, and the owner re-ruled that on 2026-11-24. This screen carried the printed cards too -
 * the ruling on 2026-11-23 was that the person at the counter makes both moves standing where they
 * are - and it has now been withdrawn: the shelf is the ready cards only. A printed card reaches it by
 * its credential: tagging a card listed in the RFID section writes that card's readiness in the same
 * breath (the owner's ruling of the same day), so the hand-over is the only move left at the counter.
 *
 * Release is the last move the office can make on a card: it writes who handed it over and when, and
 * the card leaves this screen for good. The register of those hand-overs is the Released IDs section,
 * built on 2026-11-24, which lists every card the office has handed over and is where a released card
 * is found afterwards.
 *
 * What this screen deliberately does not do. It never prints: a reprint belongs to the desk with the
 * printer, and the print that put a card here is already in that desk's log.
 *
 * It does say one thing about the RFID register, and the owner ruled that on 2026-11-23: a row whose
 * holder wears a live credential carries an "RFID tagged" badge. Reading it changes nothing about the
 * hand-over - the release route never consults the tag, and a tagged card is released exactly as an
 * untagged one - so the badge travels on the queue read as the assignment's id and no UID at all.
 *
 * The buttons come from `cardActionsFor`, the same policy statement the print desk renders, so the
 * consequence read before a click is the server's own sentence rather than a paraphrase of it. Nothing
 * here decides eligibility: each write re-reads the card and its application under locks, and a
 * decision made against a stale copy of this list is refused with the server's reason.
 */
export function ForReleasePage(): ReactNode {
  const [readyPage, setReadyPage] = useState(1);
  const [confirmation, setConfirmation] = useState<{
    item: WireIdRecordQueueItem;
    action: CardAction;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const readyCards = useIdRecordQueue({ page: readyPage, status: 'ready_for_release' });
  const release = useReleaseCard();

  const active = confirmation ? release : null;

  function closePanels(): void {
    release.reset();
    setConfirmation(null);
  }

  function startAction(item: WireIdRecordQueueItem, action: CardAction): void {
    closePanels();
    setNotice(null);
    setConfirmation({ item, action });
  }

  function confirmAction(item: WireIdRecordQueueItem, action: CardAction): void {
    release.mutate(
      { recordId: item.id },
      {
        onSuccess: () => {
          setConfirmation(null);
          setNotice(`${action.completion}: ${item.fullName} (${item.idNumber}).`);
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
          ID for release
        </h1>
        <p className="mt-1 text-sm text-ink-muted">
          The cards waiting at the counter for the student to sign for them.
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

      <Stage
        query={readyCards}
        page={readyPage}
        onPage={setReadyPage}
        heading="Ready to release"
        lead="The student has been told the card is waiting. Releasing it is the hand-over: the card stops being the school's, and the screen records who gave it and when."
        empty="No card is standing at the counter. A printed card joins this shelf when the RFID section tags it with its credential."
        confirmation={confirmation}
        active={active}
        onAct={startAction}
        onConfirm={confirmAction}
        onCancel={closePanels}
      />
    </div>
  );
}

/** The one move this shelf offers: the hand-over of a ready card. Marking a printed card ready is
 * not here - the print desk and the RFID tag both make that move - and neither is a reprint. */
function counterMoveFor(status: WireIdRecordQueueItem['status']): CardAction | null {
  const move = cardActionsFor(status).find((action) => action.kind === 'release');
  return move ?? null;
}

function Stage({
  query,
  page,
  onPage,
  heading,
  lead,
  empty,
  confirmation,
  active,
  onAct,
  onConfirm,
  onCancel,
}: {
  readonly query: {
    isLoading: boolean;
    isError: boolean;
    error: unknown;
    data: WireIdRecordList | undefined;
  };
  readonly page: number;
  readonly onPage: (next: number) => void;
  readonly heading: string;
  readonly lead: string;
  readonly empty: string;
  readonly confirmation: { item: WireIdRecordQueueItem; action: CardAction } | null;
  readonly active: { isPending: boolean; isError: boolean; error: unknown } | null;
  readonly onAct: (item: WireIdRecordQueueItem, action: CardAction) => void;
  readonly onConfirm: (item: WireIdRecordQueueItem, action: CardAction) => void;
  readonly onCancel: () => void;
}): ReactNode {
  const headingId = `release-stage-${heading.replace(/\W+/gu, '-').toLowerCase()}`;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div>
        <h2 id={headingId} className="text-lg font-semibold tracking-tight text-ink">
          {heading}
        </h2>
        <p className="mt-1 text-sm text-ink-muted">{lead}</p>
      </div>

      {query.isLoading ? <LoadingPanel label={`Loading ${heading.toLowerCase()}.`} /> : null}
      {query.isError ? <ErrorPanel error={query.error} context="the release shelf" /> : null}

      {query.data && query.data.items.length === 0 ? <EmptyPanel>{empty}</EmptyPanel> : null}

      {query.data && query.data.items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {query.data.items.map((item) => {
            const move = counterMoveFor(item.status);
            const targeted = confirmation?.item.id === item.id ? confirmation.action : null;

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
                      {item.issueType === 'replacement' ? 'Replacement card' : 'First issue'}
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
                  </div>

                  {move && !targeted ? (
                    <button
                      type="button"
                      aria-label={`${move.label} for ${item.fullName}, card ${item.idNumber}`}
                      onClick={() => onAct(item, move)}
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

                    {active?.isError ? (
                      <div className="mt-2">
                        <ErrorPanel error={active.error} context="this card" />
                      </div>
                    ) : null}

                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        disabled={active?.isPending ?? false}
                        onClick={() => onConfirm(item, targeted)}
                        className={actionButton(targeted.tone)}
                      >
                        {active?.isPending ? 'Working…' : `Confirm ${targeted.label.toLowerCase()}`}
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
              </li>
            );
          })}
        </ul>
      ) : null}

      {query.data && query.data.totalPages > 1 ? (
        <nav
          aria-label={`${heading} pages`}
          className="flex items-center justify-between gap-3 text-sm"
        >
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => onPage(Math.max(1, page - 1))}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
          >
            Previous
          </button>
          <p className="text-ink-muted">
            Page {query.data.page} of {query.data.totalPages} &middot; {query.data.total} cards
          </p>
          <button
            type="button"
            disabled={page >= query.data.totalPages}
            onClick={() => onPage(page + 1)}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink disabled:opacity-50"
          >
            Next
          </button>
        </nav>
      ) : null}
    </section>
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
