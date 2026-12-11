import {
  clampCardFraming,
  type CardFraming,
  DEFAULT_CARD_FRAMING,
  type FramingFit,
  isDefaultCardFraming,
  maxPanForZoom,
} from '@rh-sti/shared';

import type { WireCardFraming, WireIdRecordQueueItem } from '../id-records/types';
import type { CardFaceData, CardFramingDraft } from './print-layout';

/**
 * The desk's half of the framing: the two boxes a card has, and what a drag or a slider does to one.
 *
 * `print-layout.ts` resolves *what the card shows* (stored framing, or the desk's unsaved answer, or
 * the student's own crop). This module answers the two questions the screen cannot decide on its own
 * - how far a picture may be pushed before the card has nothing left to show there, and what body a
 * save must carry so that the face on screen is the face on paper - and does it with numbers rather
 * than with events, so the arithmetic a mis-measured drag would get wrong is the part under test.
 *
 * The one rule that holds the whole thing together is that every value leaves through
 * {@link clampCardFraming} with the fit of the box it belongs to. The preview draws the clamped
 * number, the save sends the clamped number, and the database's two CHECKs restate the same bounds,
 * so a card cannot be framed into a state the office then cannot print.
 */

export type FramingBox = 'photo' | 'signature';

/** The order the desk is offered the boxes in: top of the card first. */
export const FRAMING_BOXES: readonly FramingBox[] = ['photo', 'signature'];

export const FRAMING_BOX_LABELS: Record<FramingBox, string> = {
  photo: 'Photograph',
  signature: 'Signature',
};

/**
 * How each picture is laid into its box, and therefore how far it may go.
 *
 * A photograph fills its slot (`cover`), so the slack it has is whatever the zoom bought and no more:
 * push past that and a bare corner of the card rides onto the plastic. A signature is letterboxed
 * (`contain`) inside a strip wider than the ink, so the margin is already printed there and half a
 * box in any direction is still ink on card.
 */
export const FRAMING_FIT: Record<FramingBox, FramingFit> = {
  photo: 'cover',
  signature: 'contain',
};

/** Where this box's picture sits right now - stored value, desk's answer, or the student's crop. */
export function framingInEffect(card: CardFaceData, box: FramingBox): CardFraming {
  return box === 'photo' ? card.photoFraming : card.signatureFraming;
}

/** How far one axis of this box may be panned at this zoom, in box fractions. */
export function panLimit(zoom: number, box: FramingBox): number {
  return maxPanForZoom(zoom, FRAMING_FIT[box]);
}

/**
 * A drag, in screen pixels, answered as a framing.
 *
 * The division is the whole trick. The dimensions arrive from `getBoundingClientRect()`, which
 * reports the element *after* its own transform - so at 2x the box the desk dragged across is twice
 * the box the framing is measured in, and the raw pixel distance would send the picture twice as far
 * as the pointer. Dividing by the zoom the drag started from makes one inch of mouse one inch of
 * card at every point on the slider, which is what makes the drag worth having at all.
 *
 * A zero or negative box means the face is not being painted (`display: none` on a print-only sheet,
 * or a measure taken between removals). The framing it would produce is a division by nothing, so
 * the drag is refused rather than guessed: the picture stays where it was.
 */
export function framingFromPixelDrag(
  from: CardFraming,
  box: FramingBox,
  drag: {
    readonly dxPx: number;
    readonly dyPx: number;
    readonly widthPx: number;
    readonly heightPx: number;
  },
): CardFraming {
  const { dxPx, dyPx, widthPx, heightPx } = drag;
  const boxWidth = widthPx / from.zoom;
  const boxHeight = heightPx / from.zoom;
  if (!(boxWidth > 0) || !(boxHeight > 0)) return from;

  return clampCardFraming(
    {
      zoom: from.zoom,
      offsetX: from.offsetX + dxPx / boxWidth,
      offsetY: from.offsetY + dyPx / boxHeight,
    },
    FRAMING_FIT[box],
  );
}

/**
 * The same picture at a new zoom, with the pan the new zoom can still afford.
 *
 * Zooming out is where this matters: the slack a `cover` photograph has shrinks with it, and a
 * face pushed to the edge at 3x would be off the card at 1.2x. The clamp pulls it back to the
 * nearest place that still prints, which is also the place the desk was already looking at.
 */
export function framingFromZoom(from: CardFraming, box: FramingBox, zoom: number): CardFraming {
  return clampCardFraming({ ...from, zoom }, FRAMING_FIT[box]);
}

/**
 * What the row should hold for this box: a framing, or nothing at all.
 *
 * A framing at zoom 1 with no pan says the same thing about the card as a `null` column does, and
 * `null` is the better spelling - it is what "the student's own crop, untouched" means to every
 * later reader, including the Reset button. So a defaulted framing saves as `null` rather than as
 * six numbers that happen to describe the default.
 */
export function framingToStore(card: CardFaceData, box: FramingBox): CardFraming | null {
  const framing = framingInEffect(card, box);
  return isDefaultCardFraming(framing) ? null : framing;
}

/** Both halves, always: the route reads a missing key as an omission and a `null` as an unframe. */
export function framingRequestBody(card: CardFaceData): WireCardFraming {
  return {
    photo: framingToStore(card, 'photo'),
    signature: framingToStore(card, 'signature'),
  };
}

/**
 * Is there anything this card does not already store?
 *
 * `null` and the default framing mean the same card, so they compare equal here even though they are
 * different values in the body - otherwise a desk that dragged a photograph one pixel and back would
 * be offered a Save for a save that changes nothing, and a button that lies about having saved is a
 * worse thing at a printing counter than one that is disabled.
 */
export function framingIsDirty(
  record: WireIdRecordQueueItem,
  card: CardFaceData,
  box?: FramingBox,
): boolean {
  const boxes: readonly FramingBox[] = box ? [box] : FRAMING_BOXES;
  return boxes.some((one) => !meansSameCard(record.framing[one], framingToStore(card, one)));
}

function meansSameCard(stored: CardFraming | null, requested: CardFraming | null): boolean {
  const a = stored ?? DEFAULT_CARD_FRAMING;
  const b = requested ?? DEFAULT_CARD_FRAMING;
  return a.zoom === b.zoom && a.offsetX === b.offsetX && a.offsetY === b.offsetY;
}

/**
 * The box a face's `data-card-picture` value names, or `null` for anything that is not a picture.
 *
 * The pointer lands on a card, on a caption, on the gap between two bands - all of which mean *the
 * desk is looking at the card, not at something to move*. Only a value one of the two boxes actually
 * prints with is an answer here, so an unknown attribute is refused rather than guessed at.
 */
export function framingBoxFor(value: string | null | undefined): FramingBox | null {
  return value === 'photo' || value === 'signature' ? value : null;
}

/**
 * A draft with one box's answer replaced.
 *
 * Two boxes, three ways to change one of them (a drag, a slider, a reset), and a draft that says
 * nothing about the box it does not name: spread-by-box is the one operation all six agree on, and
 * the one where writing `{ photo: x, signature: x }` by mistake would frame the signature with the
 * photograph's numbers.
 */
export function withFraming(
  draft: CardFramingDraft,
  box: FramingBox,
  framing: CardFraming | null,
): CardFramingDraft {
  return box === 'photo' ? { ...draft, photo: framing } : { ...draft, signature: framing };
}
