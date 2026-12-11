import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../../components/ui/feedback';
import type { WireIdRecordQueueItem } from '../../../features/id-records/types';
import { useMarkReady } from '../../../features/id-records/use-id-records';
import { holderError, stockStatusLabel } from '../../../features/rfid/rfid-actions';
import type { WireRfidCard } from '../../../features/rfid/types';
import { useAssignRfid, useRfidCardInventory } from '../../../features/rfid/use-rfid';
import { formatDateTime } from '../../../lib/status-presentation';
import { Pager, actionButton } from './rfid-parts';

/** The printed card, the typed number and the UID a hand-off left behind for this screen. */
export type AssignSeed = {
  readonly printed: WireIdRecordQueueItem | null;
  readonly holder: string;
  readonly uid: string;
};

export const EMPTY_SEED: AssignSeed = { printed: null, holder: '', uid: '' };

/**
 * Assign a card: one name, one piece of in-stock plastic.
 *
 * The holder is a typed student number, checked here only for its shape - the owner's ruling of
 * 2026-11-23, in its fourth form. The office has the roster card in front of them and types what is
 * printed on it, so what the screen asks is that a number is there and looks like one. Everything else
 * is the server's, read under locks and said in its own sentence: a number that answers to nobody, to an
 * account that is not verified, or to a student already wearing a credential is refused, and the card
 * has to be in stock. A student who holds one is replaced from the Assignments screen rather than given
 * a second card.
 *
 * The drawer chooses plastic, not people. It lists `stockStatus=in_stock`, the same axis the inventory
 * dropdown offers (owner's ruling of 2026-11-23, narrowed the same day it was widened): a pass belongs
 * to the front desk and anything written off stays in the register, where a card has its own buttons -
 * they are not what goes out to a name, so they are not on this shelf at all. Every row carries the
 * button, because every row is plastic that may go out.
 *
 * The number can also be typed here (owner's ruling of 2026-11-29, which REVERSES the earlier sentence
 * that no UID is typed into this screen). The office holds the card it is about to issue, and turning
 * ninety-three pages of free plastic to find it is not what a counter does; so the drawer has its own
 * UID field, and searching it narrows the shelf to that one row. What the field reaches is a *read*.
 * The write still carries the id of the row on the screen, because the two paths differ exactly where
 * it matters: a mistyped number in a search box shows the office nothing, while a mistyped number in a
 * write puts somebody else's credential on the wrong piece of plastic. The server normalises the
 * spelling, so separators, a `UID:` prefix and lower case all find the same card.
 *
 * Two screens hand work here, and both arrive as a fresh read rather than as a panel the office has to
 * scroll to find: a printed card from the *awaiting a tag* list types its holder's number, and an
 * in-stock row from the register filters the shelf to that one UID (owner's ruling of 2026-11-28),
 * because a register of nearly two thousand free cards cannot be turned to the right page by hand. The
 * filter is named on the screen and one button from gone - a drawer that can be narrowed and not
 * widened again is a drawer the office has to reload the page to leave.
 *
 * A tag made over a printed row writes the credential and then that row's own readiness, as two
 * requests: the card desk's route stays the only writer of the status, and a failed second request
 * leaves a tag the desk can finish, since that write is idempotent.
 */

export function AssignPanel({
  seed,
  setNotice,
}: {
  readonly seed: AssignSeed;
  readonly setNotice: (notice: string | null) => void;
}): ReactNode {
  const [holderInput, setHolderInput] = useState(seed.holder);
  const [holderAttempted, setHolderAttempted] = useState(false);
  const [shelfPage, setShelfPage] = useState(1);
  // What is in the box and what the shelf is cut by are two values: an un-Searchable edit of a long
  // number must not silently turn the office's list into one row.
  const [uidQuery, setUidQuery] = useState(seed.uid);
  const [shelfUid, setShelfUid] = useState(seed.uid);
  // The printed card this hand-off was opened over, when there was one: it prefills the number and,
  // once the credential lands, is the card whose readiness the desk is told about.
  const [printedCard, setPrintedCard] = useState(seed.printed);

  const panel = useRef<HTMLElement>(null);
  // The hand-off lands the office on this screen with the decision already made above it, so the
  // keyboard goes where the next one is: the shelf below the holder's number.
  useEffect(() => {
    panel.current?.focus();
  }, []);

  const shelf = useRfidCardInventory({
    page: shelfPage,
    stockStatus: 'in_stock',
    ...(shelfUid ? { uid: shelfUid } : {}),
  });

  // Whether the cut the shelf is under actually found the plastic. The query for a new number has no
  // data of its own until it answers, so an unproven filter reads as no match and says nothing.
  const cardFound = shelf.data ? shelf.data.items.length > 0 : false;

  const assign = useAssignRfid();
  const markReady = useMarkReady();

  /** Hand the plastic this row names to the holder typed beside it. */
  function submitAssign(card: WireRfidCard): void {
    const studentNumber = holderInput.trim();
    if (holderError(studentNumber)) {
      setHolderAttempted(true);
      return;
    }
    // A printed card may have filled the number in; the write only ever carries the number itself.
    const printed = printedCard;

    assign.mutate(
      { studentNumber, cardId: card.id },
      {
        onSuccess: (result) => {
          assign.reset();
          setPrintedCard(null);
          setShelfPage(1);
          setShelfUid('');
          setUidQuery('');
          setHolderInput('');
          setHolderAttempted(false);
          const assigned = `Assigned ${result.assignment.uidDisplay} to ${studentNumber}.`;
          if (!printed) {
            // Plastic drawn off the stock shelf for a name, with no card standing over it: the register
            // wrote a credential and the plastic keeps whatever status the print desk left it at.
            setNotice(assigned);
            return;
          }
          // The owner's ruling of 2026-11-24, restoring the 2026-11-23 one it withdrew: a card opened
          // here is tagged because it is finished plastic, so the tag is the office saying the card is
          // in hand. Two requests, not one server-side move - the credential is already written when
          // this second one goes out, and the write is idempotent, so a failed readiness leaves a tag
          // that the card desk can restate rather than a card that has to be tagged twice.
          markReady.mutate(
            { recordId: printed.id },
            {
              onSuccess: () =>
                setNotice(
                  `${assigned} Card ${printed.idNumber} is tagged and on the release shelf.`,
                ),
              onError: () =>
                setNotice(
                  `${assigned} Card ${printed.idNumber} is tagged, but marking it ready failed - do that from the card desk.`,
                ),
            },
          );
        },
      },
    );
  }

  return (
    <section
      ref={panel}
      // Focusable only so that a hand-off from either of the other screens can bring this panel to the
      // office; it is a stop on the way, not a control, so it takes no ring.
      tabIndex={-1}
      aria-labelledby="rfid-assign-heading"
      className="flex flex-col gap-3 outline-none"
    >
      <h2 id="rfid-assign-heading" className="text-lg font-semibold text-ink">
        Assign a card
      </h2>
      <p className="text-sm text-ink-muted">
        Type the student number of the holder, then choose the plastic. The drawer lists in-stock
        cards only - a pass belongs to the front desk and anything written off stays in the register
        - so every row here is ready to go out to a name. Turn the shelf with the pager, or type the
        number printed on the card in your hand and find it. Tag this card, on the screen of printed
        cards, opens here with the number filled in from the card being served. Either way the
        server reads the locked rows and refuses a number that answers to nobody, to an account that
        is not verified, or to a student already wearing a credential, and says so in its own
        sentence. A student who holds one is replaced from the Assignments screen rather than given
        a second card.
      </p>

      <div className="rounded-md border border-hairline bg-brand-50/40 p-3">
        <label className="text-sm text-ink" htmlFor="rfid-holder-number">
          Student number of the holder
          <input
            id="rfid-holder-number"
            value={holderInput}
            onChange={(event) => setHolderInput(event.target.value)}
            placeholder="2026-00001"
            maxLength={16}
            className="mt-1 block w-64 rounded-md border border-hairline bg-surface px-2 py-1.5 font-mono text-sm"
          />
        </label>
        {holderAttempted && holderError(holderInput) ? (
          <p role="alert" className="mt-1 text-xs text-danger">
            {holderError(holderInput)}
          </p>
        ) : null}

        {printedCard ? (
          <p className="mt-2 rounded-md border border-hairline bg-surface p-2 text-xs text-ink">
            Card {printedCard.idNumber}, printed for {printedCard.fullName} (
            {printedCard.studentNumber}). Choose the plastic that goes into it.
          </p>
        ) : (
          <p className="mt-2 rounded-md border border-hairline bg-surface p-2 text-xs text-ink-muted">
            The number is what names the holder; nothing below is gated on a printed card. Choosing
            one on the printed-cards screen opens here with its student filled in.
          </p>
        )}

        {/* The owner's ruling of 2026-11-29: the number goes in by hand, and what it opens is the
            shelf cut to that card - not a write. The row it finds is what the assign is made from. */}
        <form
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setShelfUid(uidQuery.trim());
            setShelfPage(1);
          }}
        >
          <label className="text-sm text-ink" htmlFor="rfid-assign-uid">
            Or type the RFID number
            <input
              id="rfid-assign-uid"
              value={uidQuery}
              onChange={(event) => setUidQuery(event.target.value)}
              placeholder="Any spelling; the server normalises it"
              maxLength={128}
              className="mt-1 block w-64 rounded-md border border-hairline bg-surface px-2 py-1.5 font-mono text-sm"
            />
          </label>
          <button
            type="submit"
            disabled={uidQuery.trim().length === 0 || uidQuery.trim() === shelfUid}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-brand-50 disabled:opacity-50"
          >
            Find the card
          </button>
        </form>

        {/* The piece of plastic the drawer was opened over - by the register's row or by the number
            typed just above - named on the screen so the office reads the UID in its hand back
            against the row it is about to click, and one button away from the whole shelf again,
            since the filter is a read and not a decision.
            The owner's ruling of 2026-11-29, after the browser pass: only the sentence is conditional.
            A cut that found nothing may not claim "one card" above a panel saying no card answers to
            it, so the empty state below carries that case alone - while the way back to the whole
            shelf stays on the screen, because the filter is still what the drawer is showing. */}
        {shelfUid ? (
          <p className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-hairline bg-surface p-2 text-xs text-ink">
            {cardFound ? (
              <span>
                Filtered to one card: <span className="font-mono font-semibold">{shelfUid}</span>.
                Check it against the plastic in your hand, assign it below, or show the whole shelf.
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setUidQuery('');
                setShelfUid('');
                setShelfPage(1);
              }}
              className="rounded-md border border-hairline bg-surface px-2 py-1 font-medium text-ink transition-colors hover:bg-slate-50"
            >
              Show all in-stock cards
            </button>
          </p>
        ) : null}

        <div className="mt-2 max-h-72 overflow-y-auto rounded-md border border-hairline bg-surface/70 p-2">
          {shelf.isPending ? (
            <LoadingPanel label="Loading the in-stock cards." />
          ) : shelf.error ? (
            <ErrorPanel error={shelf.error} context="the in-stock cards" />
          ) : shelf.data && shelf.data.items.length === 0 ? (
            <EmptyPanel>
              {shelfUid
                ? `No in-stock card answers to ${shelfUid}. It may already carry a credential, be written off, or be registered under a different UID - the Card inventory screen searches the whole register.`
                : 'Nothing is in stock. Register a card on the inventory screen, or mark a lost one found, to put plastic back in the drawer.'}
            </EmptyPanel>
          ) : (
            <ul className="flex flex-col gap-2">
              {shelf.data?.items.map((card) => (
                <li
                  key={card.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-surface p-2.5"
                >
                  <p className="text-sm text-ink">
                    <span className="font-mono font-semibold">{card.uidDisplay}</span>{' '}
                    <span className="text-ink-muted">
                      {stockStatusLabel(card.stockStatus)} &middot; registered{' '}
                      {formatDateTime(card.registeredAt)}
                    </span>
                  </p>
                  <button
                    type="button"
                    disabled={assign.isPending}
                    onClick={() => submitAssign(card)}
                    aria-label={`Assign card ${card.uidDisplay} to ${holderInput.trim() || 'the typed student'}`}
                    className={actionButton('success')}
                  >
                    {assign.isPending ? 'Working…' : 'Assign'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {shelf.data && shelf.data.totalPages > 1 ? (
          <div className="mt-2">
            <Pager
              label="In-stock card pages"
              page={shelf.data.page}
              totalPages={shelf.data.totalPages}
              total={shelf.data.total}
              noun="in-stock cards"
              onPage={setShelfPage}
            />
          </div>
        ) : null}

        {assign.error ? (
          <div className="mt-2">
            <ErrorPanel error={assign.error} context="the assignment" />
          </div>
        ) : null}

        <div className="mt-2">
          <button
            type="button"
            onClick={() => {
              setPrintedCard(null);
              setHolderInput('');
              setHolderAttempted(false);
              setShelfUid('');
              setUidQuery('');
              assign.reset();
            }}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
          >
            Clear
          </button>
        </div>
      </div>
    </section>
  );
}
