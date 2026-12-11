import { useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../../components/ui/feedback';
import { StatusBadge } from '../../../components/ui/StatusBadge';
import { TwoStepButton } from '../../../components/ui/TwoStepButton';
import { stockStatusLabel } from '../../../features/rfid/rfid-actions';
import { usePurgeRfidCard, useRetiredRfidCards } from '../../../features/rfid/use-rfid';
import type { WireRetiredRfidCard, WireRfidCardPurgeResult } from '../../../features/rfid/types';
import { formatDateTime, rfidDisplayTone } from '../../../lib/status-presentation';
import { OrderedBy, Pager } from './deleted-parts';

/**
 * The two sentences the shelf says about the act it offers.
 *
 * Module constants rather than JSX text, for the reason the applications panel gives: this folder's test
 * pins them, and prose written inside an element gets re-wrapped by the formatter.
 */
const PURGE_NOTE =
  'Delete forever takes the card out of the register and with it every holder record, visitor pass and ' +
  'gate tap that names it. Nothing on this screen brings them back.';

/**
 * What the receipt says went with the plastic, said only when it says something.
 *
 * The counts are the server's, read inside the transaction that did the erasing, so the notice describes
 * rows that are already gone rather than what this screen guessed at. A card that never went out answers
 * with three zeros, and the office is told that plainly instead of being handed an empty list of things.
 */
function erasedTogether(result: WireRfidCardPurgeResult): string {
  const parts: string[] = [];

  // Both forms spelled out, because an appended "s" turns "visitor pass" into "visitor passs" - and
  // this sentence is the whole receipt for an erasure nobody can check afterwards.
  const named: readonly (readonly [number, string, string])[] = [
    [result.assignmentsErased, 'holder record', 'holder records'],
    [result.visitsErased, 'visitor pass', 'visitor passes'],
    [result.eventsErased, 'gate tap', 'gate taps'],
  ];

  for (const [count, one, many] of named) {
    if (count > 0) parts.push(`${count} ${count === 1 ? one : many}`);
  }

  return parts.length === 0
    ? ' The card had never been handed to anybody.'
    : ` Its ${parts.join(', ')} went with it.`;
}

/**
 * The plastic that left service, newest retirement first - and the one place it can be erased.
 *
 * Ruled on 2026-11-30 to carry *retired* cards only. A voided or lost card is not deleted plastic - one
 * is a card the office struck out before it went out, the other a card somebody still holds - and both
 * stay where they have always been read, on the register's own list. A retirement is the one ending that
 * means the card is gone from the school's stock, so it is the ending this tab keeps.
 *
 * What changed on 2026-11-30, with the Delete forever ruling, is the second half of this sentence: the
 * earlier version of this panel claimed a retired row was a fact with no move attached to it. It has one
 * now. Retirement still has no way *back* - a UID is never re-issued, and nothing here returns a card to
 * stock - but the record of it can be erased, and the erase reaches further than the register: the
 * assignment ledger, the visitor book and the gate's own log are taken with the card they name.
 *
 * The route refuses a card that is not retired and a card a newer credential chains back through, so the
 * button is offered on every row and the refusal is the server's sentence, not this screen's guess.
 */
export function RetiredCardsPanel({
  setNotice,
}: {
  readonly setNotice: (notice: string | null) => void;
}): ReactNode {
  const [page, setPage] = useState(1);

  const list = useRetiredRfidCards(page);
  const purge = usePurgeRfidCard();

  function confirmPurge(card: WireRetiredRfidCard): void {
    purge.mutate(
      { cardId: card.id },
      {
        onSuccess: (result) => {
          setNotice(
            `Deleted the card ${result.uidDisplay} for good.${erasedTogether(result)} The number is free to register again.`,
          );
        },
      },
    );
  }

  function goPage(next: number): void {
    setPage(next);
    setNotice(null);
  }

  return (
    <>
      {list.isLoading ? <LoadingPanel label="Loading the retired register." /> : null}
      {list.isError ? <ErrorPanel error={list.error} context="Recently Deleted RFID" /> : null}

      {list.data && list.data.items.length === 0 ? (
        <EmptyPanel>
          No card has been retired. Cards retired from the RFID register are listed here with the
          number printed on the plastic, so a UID typed at the desk can be traced to the day it
          left.
        </EmptyPanel>
      ) : null}

      {list.data && list.data.items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {list.data.items.map((card) => (
            <li
              key={card.id}
              className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface p-4 shadow-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-mono text-base font-semibold text-ink">{card.uidDisplay}</p>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    {stockStatusLabel(card.stockStatus)} &middot; registered{' '}
                    {formatDateTime(card.registeredAt)}
                  </p>
                  <OrderedBy
                    verb="Retired"
                    at={formatDateTime(card.retiredAt ?? card.updatedAt)}
                    by={card.retiredByFullName}
                  />
                </div>

                <StatusBadge
                  tone={rfidDisplayTone(card.displayState)}
                  label={card.displayState}
                  srPrefix="Card"
                />
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <TwoStepButton
                  question={`Delete the card ${card.uidDisplay} for good? ${PURGE_NOTE}`}
                  actionLabel="Delete forever"
                  confirmLabel="Yes, delete for good"
                  pendingLabel="Deleting…"
                  danger
                  isPending={purge.isPending && purge.variables?.cardId === card.id}
                  error={purge.isError && purge.variables?.cardId === card.id ? purge.error : null}
                  onConfirm={() => confirmPurge(card)}
                  onCancel={() => purge.reset()}
                />
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {list.data && list.data.totalPages > 1 ? (
        <Pager
          label="Retired card pages"
          page={list.data.page}
          totalPages={list.data.totalPages}
          total={list.data.total}
          noun="retired"
          onPage={goPage}
        />
      ) : null}
    </>
  );
}
