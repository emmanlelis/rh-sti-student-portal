import { useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../../components/ui/feedback';
import { VerifiedMark } from '../../../components/ui/VerifiedMark';
import type { WireIdRecordQueueItem } from '../../../features/id-records/types';
import { useIdRecordQueue } from '../../../features/id-records/use-id-records';
import { isVerifiedAccount } from '../../../lib/status-presentation';
import { Pager, actionButton } from './rfid-parts';

/**
 * The physical cards that arrive here for a tag.
 *
 * This is the print desk's own read, held to the one status this screen cares about and to the cards
 * nobody has tagged: a holder already wearing a credential has answered the question the list asks. It
 * sits under `idRecordKeys.list`, so the print that moves a card to *printed* lands it here on the same
 * refresh - and so does the tag that takes it away. Nothing carries a tagged card away server-side, so
 * the client's two lists are joined only by the invalidation in the RFID hooks.
 *
 * The list is a lead, not a second workflow. The owner's ruling of 2026-11-23, in its fourth form:
 * choosing a printed card no longer seeks the holder in a student picker and no longer *is* the holder
 * either - it opens Assign a card with the student's own number typed in, which is what the write
 * carries. Before the screens were split the click could only move the office down the page to a panel
 * that had opened off-screen, which is the report of 2026-11-24 ("Tag this card is not working"); now it
 * changes the screen, so the effect of the click is the whole screen.
 *
 * Marking ready, printing, releasing and deactivating belong to the card's own screens, which say so on
 * the row - with the one exception the owner ruled on 2026-11-24: tagging a card that was opened from
 * this list also fires that card's own readiness write, so the plastic lands on the release shelf
 * instead of sitting at *printed*, where no screen lists it any more.
 */

export function ToTagPanel({
  onTag,
}: {
  readonly onTag: (item: WireIdRecordQueueItem) => void;
}): ReactNode {
  const [printedPage, setPrintedPage] = useState(1);

  const printedCards = useIdRecordQueue({
    page: printedPage,
    status: 'printed',
    rfid: 'untagged',
  });

  return (
    <section aria-labelledby="rfid-printed-heading" className="flex flex-col gap-3">
      <h2 id="rfid-printed-heading" className="text-lg font-semibold text-ink">
        Printed cards awaiting a tag
      </h2>
      <p className="text-sm text-ink-muted">
        The physical cards the print desk has cut, reported as printed, and not yet tagged. They
        come here for a credential: choosing one opens Assign a card with its holder's number filled
        in, and the tag takes the row off this list and onto the release shelf, since the card is in
        the office's hand by then. Printing, releasing and deactivating stay on the card desk.
      </p>

      {printedCards.isLoading ? (
        <LoadingPanel label="Loading the printed cards." />
      ) : printedCards.isError ? (
        <ErrorPanel error={printedCards.error} context="the printed cards" />
      ) : printedCards.data && printedCards.data.items.length === 0 ? (
        <EmptyPanel>
          No printed card is waiting on a credential. Cards arrive here when the print desk records
          a successful print for them, and leave when one is tagged onto the holder.
        </EmptyPanel>
      ) : (
        <ul className="flex flex-col gap-2">
          {printedCards.data?.items.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-surface p-3"
            >
              <span className="flex flex-col">
                <span className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                  {item.fullName}
                  {isVerifiedAccount(item.accountStatus) ? <VerifiedMark /> : null}
                </span>
                <span className="text-xs text-ink-muted">
                  {item.studentNumber} &middot; card {item.idNumber} &middot;{' '}
                  {item.issueType === 'replacement' ? 'replacement' : 'first issue'}
                </span>
              </span>
              <button type="button" onClick={() => onTag(item)} className={actionButton('success')}>
                Tag this card
              </button>
            </li>
          ))}
        </ul>
      )}

      {printedCards.data && printedCards.data.totalPages > 1 ? (
        <Pager
          label="Printed card pages"
          page={printedCards.data.page}
          totalPages={printedCards.data.totalPages}
          total={printedCards.data.total}
          noun="printed cards"
          onPage={setPrintedPage}
        />
      ) : null}
    </section>
  );
}
