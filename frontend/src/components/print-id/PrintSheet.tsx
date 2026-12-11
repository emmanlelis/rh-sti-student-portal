import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';

import {
  facesFor,
  PRINT_SHEET_CLASS,
  type CardFaceData,
  type PrintTarget,
} from '../../features/print-id/print-layout';
import { IdCardFace } from './IdCardFace';

/**
 * The pages the printer gets.
 *
 * The sheet is portalled into `document.body`, outside the application's own tree, and the print
 * rule in `src/index.css` hides everything that is *not* the sheet. That is the whole trick behind
 * "print the ID design only": the navigation, the dashboard and every button on the screen are on
 * the far side of that boundary, so no amount of `display:none` bookkeeping inside the page can
 * leave a toolbar at the bottom of a student's card.
 *
 * It stays mounted, and hidden, while the desk works. A sheet built only at the moment of printing
 * would have to wait for two photographs to download inside the click, which is exactly how a card
 * with a blank face gets made; mounted early, its images have settled long before the button is
 * pressed, and the settle check is a confirmation rather than a race.
 */
export function PrintSheet({
  card,
  target,
  sheetRef,
}: {
  readonly card: CardFaceData;
  readonly target: PrintTarget;
  readonly sheetRef: RefObject<HTMLDivElement | null>;
}): ReactNode {
  const faces = facesFor(target);

  return createPortal(
    // Nothing to choose here for someone using a screen reader: this is a second copy of the card
    // they can already see, made for a printer rather than for them.
    <div ref={sheetRef} className={PRINT_SHEET_CLASS} aria-hidden>
      {faces.map((face, index) => (
        <IdCardFace key={face} face={face} card={card} breakAfter={index < faces.length - 1} />
      ))}
    </div>,
    document.body,
  );
}
