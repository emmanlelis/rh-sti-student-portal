import { useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';

import type { WireIdRecordQueueItem } from '../../features/id-records/types';
import type { WireRfidCard } from '../../features/rfid/types';
import { AssignPanel, EMPTY_SEED } from './rfid/AssignPanel';
import type { AssignSeed } from './rfid/AssignPanel';
import { AssignmentsPanel } from './rfid/AssignmentsPanel';
import { InventoryPanel } from './rfid/InventoryPanel';
import { ToTagPanel } from './rfid/ToTagPanel';

/**
 * The office's RFID register, split into the four screens the work moves between.
 *
 * Until the owner's ruling of 2026-11-29 this was one page with four stacked panels, and the office
 * scrolled: a register of nearly two thousand pieces of plastic, the printed cards waiting for a tag,
 * the drawer that names a holder and the credential ledger all stood on one scroll, so the register
 * pushed the drawer off the bottom of it. The four are one screen each now, reached from the bar below,
 * and only the open one is read - a screen that lists the stock no longer asks for the ledger that used
 * to stand under it.
 *
 * What the split keeps is the three joins the owner ruled between the panels:
 *
 * - The *awaiting a tag* screen hands a card to the drawer with its holder's number typed in. Choosing
 *   one used to be a click whose only effect was off-screen, which is the report of 2026-11-24 ("Tag
 *   this card is not working"); a screen change cannot be missed the way a scroll could.
 * - An in-stock row of the register hands its UID to the drawer, which opens over that one card
 *   (owner's ruling of 2026-11-28), with the whole shelf one button away again.
 * - A card opened from the printed list also fires that card's own readiness write once the credential
 *   lands, so the plastic reaches the release shelf instead of sitting at *printed*, where no screen
 *   lists it. That stays a choreography of two requests, owned by the assign screen.
 *
 * The open screen rides in the URL (`?tab=`, one of `inventory`, `to-tag`, `assign`, `assignments`),
 * because the office bookmarks what it uses and reloads during a demo: a section that came back to the
 * register after a refresh would be the same dead page the panels were. The path itself is untouched,
 * so `/admin/rfid`, the rail's tagging counter and every bookmark keep pointing here. Only the hand-off
 * values are component state, so a refresh returns the screen and not the card that was being served -
 * which is what the panels did before, when the scroll position was all that carried it.
 */

export const RFID_TABS = [
  { value: 'inventory', label: 'Card inventory' },
  { value: 'to-tag', label: 'Awaiting a tag' },
  { value: 'assign', label: 'Assign a card' },
  { value: 'assignments', label: 'Assignments' },
] as const;

export type RfidTab = (typeof RFID_TABS)[number]['value'];

const TAB_PARAM = 'tab';

const TAB_VALUES: readonly string[] = RFID_TABS.map((candidate) => candidate.value);

/** An unknown or missing value opens the register, which is where the office starts. */
function tabFromSearch(raw: string | null): RfidTab {
  return TAB_VALUES.includes(raw ?? '') ? (raw as RfidTab) : 'inventory';
}

export function RfidPage(): ReactNode {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = tabFromSearch(searchParams.get(TAB_PARAM));

  // The card or the piece of plastic the office arrived over, from one of the other two screens. The
  // assign panel is mounted fresh by every hand-off, so this is its opening state, not a channel.
  const [seed, setSeed] = useState<AssignSeed>(EMPTY_SEED);
  const [notice, setNotice] = useState<string | null>(null);

  function openTab(next: RfidTab): void {
    const params = new URLSearchParams(searchParams);
    params.set(TAB_PARAM, next);
    setSearchParams(params);
  }

  /** Pressed from the bar, so nothing is being handed over: the next screen opens clean. */
  function goTab(next: RfidTab): void {
    setSeed(EMPTY_SEED);
    setNotice(null);
    openTab(next);
  }

  /** Open the drawer over the card the printer last reported, with its holder filled in. */
  function tagPrintedCard(item: WireIdRecordQueueItem): void {
    setNotice(null);
    setSeed({ printed: item, holder: item.studentNumber, uid: '' });
    openTab('assign');
  }

  /**
   * Open the drawer over the plastic this inventory row names. The owner's ruling of 2026-11-28: the
   * office searches the register for the card in its hand, and the row it finds has to be assignable.
   * The write still carries the row's id, so nothing here retypes a UID - the filter is a read of the
   * same shelf the drawer would otherwise list in full.
   */
  function assignFromInventory(card: WireRfidCard): void {
    setNotice(null);
    setSeed({ printed: null, holder: '', uid: card.uidDisplay });
    openTab('assign');
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">RFID cards</h1>
          <p className="mt-1 text-sm text-ink-muted">
            The credential register: stock, assignments and endings. A card shows its full number,
            so the office can find one by typing the digits it is holding.
          </p>
        </div>

        <nav aria-label="RFID sections" className="flex flex-wrap gap-2">
          {RFID_TABS.map((candidate) => (
            <button
              key={candidate.value}
              type="button"
              aria-current={candidate.value === tab ? 'page' : undefined}
              onClick={() => goTab(candidate.value)}
              className={`rounded-md border px-3.5 py-2 text-sm font-medium transition-colors ${
                candidate.value === tab
                  ? 'border-brand-700 bg-brand-700 text-white'
                  : 'border-hairline bg-surface text-ink hover:bg-surface-muted'
              }`}
            >
              {candidate.label}
            </button>
          ))}
        </nav>

        {notice ? (
          <p
            role="status"
            className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-success"
          >
            {notice}
          </p>
        ) : null}
      </header>

      {tab === 'inventory' ? (
        <InventoryPanel setNotice={setNotice} onAssign={assignFromInventory} />
      ) : tab === 'to-tag' ? (
        <ToTagPanel onTag={tagPrintedCard} />
      ) : tab === 'assign' ? (
        <AssignPanel seed={seed} setNotice={setNotice} />
      ) : (
        <AssignmentsPanel setNotice={setNotice} />
      )}
    </div>
  );
}
