import { useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../../components/ui/feedback';
import { StatusBadge } from '../../../components/ui/StatusBadge';
import {
  RFID_STOCK_FILTERS,
  cardActionsFor,
  cardNoteFor,
  stockStatusLabel,
  uidError,
  type RfidCardAction,
} from '../../../features/rfid/rfid-actions';
import type { WireRfidCard } from '../../../features/rfid/types';
import {
  useDisableRfidCard,
  useMarkRfidCardFound,
  useMarkRfidCardLost,
  useRegisterRfidCard,
  useReinstateRfidCard,
  useRetireRfidCard,
  useRfidCardInventory,
  useVoidRfidCard,
} from '../../../features/rfid/use-rfid';
import {
  formatDateTime,
  rfidDisplayLabel,
  rfidDisplayTone,
} from '../../../lib/status-presentation';
import { ConfirmPanel, Pager, actionButton } from './rfid-parts';

/**
 * The register: the plastic the school owns, and every move its status allows.
 *
 * UIDs print in full since the owner's ruling of 2026-11-24 - a masked number could not be searched
 * for, and the desk finds a card by the digits on the plastic.
 *
 * The inventory is listed rather than hidden, which is the owner's ruling of 2026-11-23 reversing the
 * one from the same day. That ruling hid it until a UID was typed, because a school buys plastic by
 * the hundred; the office answered that it cannot manage what it cannot see. The register is read on
 * open and bounded instead - a frame of its own, a list that scrolls inside it, the pager outside - so
 * a long stock does not push the rest of the screen away. On this screen the frame is the whole page,
 * and the bound is what keeps 1 845 free rows from being scrolled through to find one.
 *
 * The buttons on the rows are the owner's ruling of 2026-11-24, and it widens the one from 2026-11-23
 * that gave each status a single exit. Plastic with a future - in stock, a visitor's pass, or a card a
 * student is wearing - offers all four of Lost, Retire, Disable and Void, because the office should not
 * have to find the ledger row to decide about the card in its hand. Three of those four also end a live
 * credential, as a retirement, in the same write; Disable is the exception, and leaves the row for the
 * ledger or for Re-instate to close. A closed status has one way back each, and both of them onto the
 * shelf rather than into a pocket: Recover for a lost card, Re-instate for a disabled or a voided one.
 * Retired is the only row with no button at all.
 *
 * A visitor's pass is said once, at the register: this screen has no action that re-labels a pass, so
 * the checkbox is the only place the state can be stated (owner's ruling of 2026-11-23).
 *
 * The fifth button on the in-stock row - Assign, the owner's ruling of 2026-11-28 - is not a lifecycle
 * move and writes nothing. It carries the row's UID to the Assign a card screen, which filters its
 * shelf to that one piece of plastic, because a register with nearly two thousand free rows cannot be
 * turned to the right page by hand after a search. The write is still the drawer's, by the row's id,
 * under the same locks.
 */

type CardConfirmation = {
  readonly card: WireRfidCard;
  readonly action: RfidCardAction;
};

export function InventoryPanel({
  setNotice,
  onAssign,
}: {
  readonly setNotice: (notice: string | null) => void;
  readonly onAssign: (card: WireRfidCard) => void;
}): ReactNode {
  const [page, setPage] = useState(1);
  const [stockFilter, setStockFilter] = useState('');
  const [uidInput, setUidInput] = useState('');
  const [appliedUid, setAppliedUid] = useState('');

  const [registerUid, setRegisterUid] = useState('');
  const [registerVisitorPass, setRegisterVisitorPass] = useState(false);
  const [registerAttempted, setRegisterAttempted] = useState(false);

  const [confirming, setConfirming] = useState<CardConfirmation | null>(null);

  // Listed, not hidden: the office manages the stock, and the whole register is read on open. What
  // keeps a hundred rows of plastic from taking over the page is the frame this renders into, not a
  // gate on the fetch.
  const inventory = useRfidCardInventory({
    page,
    ...(appliedUid ? { uid: appliedUid } : {}),
    ...(stockFilter ? { stockStatus: stockFilter as WireRfidCard['stockStatus'] } : {}),
  });

  const register = useRegisterRfidCard();
  const retireCard = useRetireRfidCard();
  const voidCard = useVoidRfidCard();
  const disableCard = useDisableRfidCard();
  const markLost = useMarkRfidCardLost();
  const reinstateCard = useReinstateRfidCard();
  const markFound = useMarkRfidCardFound();

  function closePanels(): void {
    register.reset();
    retireCard.reset();
    voidCard.reset();
    disableCard.reset();
    markLost.reset();
    reinstateCard.reset();
    markFound.reset();
    setConfirming(null);
  }

  function submitRegister(): void {
    if (uidError(registerUid)) {
      setRegisterAttempted(true);
      return;
    }
    const visitorPass = registerVisitorPass;
    register.mutate(
      { uid: registerUid, visitorPass },
      {
        onSuccess: (result) => {
          setRegisterUid('');
          setRegisterVisitorPass(false);
          setRegisterAttempted(false);
          setNotice(
            `${visitorPass ? "Visitor's pass registered" : 'Card registered'}: ${result.card.uidDisplay}.`,
          );
        },
      },
    );
  }

  function startCardAction(card: WireRfidCard, action: RfidCardAction): void {
    closePanels();
    setNotice(null);
    setConfirming({ card, action });
  }

  /**
   * The write behind a card button. All six name the row by id and state nothing else: the status the
   * office sees on the list is a read that may already be stale, so the server decides the move.
   */
  function cardMutationFor(action: RfidCardAction) {
    if (action.kind === 'retire') return retireCard;
    if (action.kind === 'void') return voidCard;
    if (action.kind === 'disable') return disableCard;
    if (action.kind === 'lost') return markLost;
    if (action.kind === 'reinstate') return reinstateCard;
    return markFound;
  }

  function confirmAction(confirmation: CardConfirmation): void {
    const settled = {
      onSuccess: () => {
        setConfirming(null);
        setNotice(`${confirmation.action.completion}: ${confirmation.card.uidDisplay}.`);
      },
    };
    cardMutationFor(confirmation.action).mutate({ cardId: confirmation.card.id }, settled);
  }

  const confirmMutation = confirming ? cardMutationFor(confirming.action) : null;

  return (
    <section aria-labelledby="rfid-inventory-heading" className="flex flex-col gap-4">
      <h2 id="rfid-inventory-heading" className="text-lg font-semibold text-ink">
        Card inventory
      </h2>

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          submitRegister();
        }}
      >
        <label className="text-sm text-ink" htmlFor="rfid-register-uid">
          Register a card
          <input
            id="rfid-register-uid"
            value={registerUid}
            onChange={(event) => setRegisterUid(event.target.value)}
            placeholder="UID as printed or read"
            maxLength={128}
            className="mt-1 block w-64 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>
        {/* Said once, here, and never again: the register has no action that re-labels a pass. */}
        <label className="flex items-center gap-2 pb-1.5 text-sm text-ink">
          <input
            type="checkbox"
            checked={registerVisitorPass}
            onChange={(event) => setRegisterVisitorPass(event.target.checked)}
            className="h-4 w-4 rounded border-hairline"
          />
          Visitor's pass
        </label>
        <button
          type="submit"
          disabled={register.isPending}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-brand-50 disabled:opacity-50"
        >
          {register.isPending ? 'Working…' : 'Register'}
        </button>
      </form>
      {registerAttempted && uidError(registerUid) ? (
        <p role="alert" className="text-xs text-danger">
          {uidError(registerUid)}
        </p>
      ) : null}
      {register.error ? <ErrorPanel error={register.error} context="the registration" /> : null}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setAppliedUid(uidInput.trim());
            setPage(1);
          }}
        >
          <label className="text-sm text-ink" htmlFor="rfid-search-uid">
            Search by exact UID
            <input
              id="rfid-search-uid"
              value={uidInput}
              onChange={(event) => setUidInput(event.target.value)}
              placeholder="Any spelling; the server normalises it"
              maxLength={128}
              className="mt-1 block w-64 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
            />
          </label>
          <button
            type="submit"
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-brand-50"
          >
            Search
          </button>
          {appliedUid ? (
            <button
              type="button"
              onClick={() => {
                setUidInput('');
                setAppliedUid('');
                setPage(1);
              }}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
            >
              Clear
            </button>
          ) : null}
        </form>

        <label className="flex items-center gap-2 text-sm text-ink">
          Stock
          <select
            value={stockFilter}
            onChange={(event) => {
              setStockFilter(event.target.value);
              setPage(1);
            }}
            className="rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          >
            {RFID_STOCK_FILTERS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* Its own bounded frame: the office manages the stock, so the register is listed in full -
          and a long shelf of plastic scrolls inside this box rather than pushing the rest of the
          page off the screen. The pager stays outside the scroll, under the frame's own edge. */}
      <div className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface/60 p-3">
        {inventory.isPending ? (
          <LoadingPanel label="Loading the inventory." />
        ) : inventory.error ? (
          <ErrorPanel error={inventory.error} context="the RFID inventory" />
        ) : inventory.data && inventory.data.items.length === 0 ? (
          <EmptyPanel>
            {appliedUid
              ? 'No card answers to that UID. Check the spelling, or register the card first.'
              : 'Nothing in the register matches this stock status yet.'}
          </EmptyPanel>
        ) : (
          <div className="max-h-[26rem] overflow-y-auto pr-1">
            <ul className="flex flex-col gap-3">
              {inventory.data?.items.map((card) => {
                const targeted = confirming?.card.id === card.id ? confirming.action : null;
                return (
                  <CardRow
                    key={card.id}
                    card={card}
                    targeted={targeted}
                    pending={targeted ? (confirmMutation?.isPending ?? false) : false}
                    error={targeted ? confirmMutation?.error : null}
                    onAct={(action) => startCardAction(card, action)}
                    onAssign={() => onAssign(card)}
                    onConfirm={() => {
                      if (confirming) confirmAction(confirming);
                    }}
                    onCancel={() => setConfirming(null)}
                  />
                );
              })}
            </ul>
          </div>
        )}

        {inventory.data ? (
          <Pager
            label="Card pages"
            page={inventory.data.page}
            totalPages={inventory.data.totalPages}
            total={inventory.data.total}
            noun="cards"
            onPage={setPage}
          />
        ) : null}
      </div>
    </section>
  );
}

function CardRow({
  card,
  targeted,
  pending,
  error,
  onAct,
  onAssign,
  onConfirm,
  onCancel,
}: {
  readonly card: WireRfidCard;
  readonly targeted: RfidCardAction | null;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onAct: (action: RfidCardAction) => void;
  readonly onAssign: () => void;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  const actions = cardActionsFor(card.stockStatus);
  const note = cardNoteFor(card.stockStatus);
  // The owner's ruling of 2026-11-28: free plastic may be handed to a name from the row the office
  // found it on. This is not a fifth lifecycle button - it opens the Assign screen and writes nothing
  // - which is why the four moves the 2026-11-24 ruling put on this row stay exactly as they are.
  const assignable = card.stockStatus === 'in_stock';

  return (
    <li className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-base font-semibold text-ink">{card.uidDisplay}</p>
          <p className="mt-0.5 text-xs text-ink-muted">
            {stockStatusLabel(card.stockStatus)} &middot; registered{' '}
            {formatDateTime(card.registeredAt)}
            {card.retiredAt ? ` · ended ${formatDateTime(card.retiredAt)}` : ''}
          </p>
        </div>

        <div className="flex flex-col items-end gap-2">
          <StatusBadge
            tone={rfidDisplayTone(card.displayState)}
            label={rfidDisplayLabel(card.displayState)}
            srPrefix="Card"
          />
          {!targeted ? (
            <div className="flex gap-2">
              {assignable ? (
                <button
                  type="button"
                  aria-label={`Assign card ${card.uidDisplay}`}
                  onClick={onAssign}
                  className={actionButton('success')}
                >
                  Assign
                </button>
              ) : null}
              {actions.map((action) => (
                <button
                  key={action.kind}
                  type="button"
                  aria-label={`${action.label} card ${card.uidDisplay}`}
                  onClick={() => onAct(action)}
                  className={actionButton(action.tone)}
                >
                  {action.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {note && !targeted ? <p className="mt-2 text-xs text-ink-muted">{note}</p> : null}

      {targeted ? (
        <ConfirmPanel
          title={`${targeted.label} card ${card.uidDisplay}?`}
          action={targeted}
          pending={pending}
          error={error}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      ) : null}
    </li>
  );
}
