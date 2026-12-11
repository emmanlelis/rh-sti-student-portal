import {
  DEFAULT_OIC_SIGNATURE_CELLS,
  MAX_SIGNATURE_STROKES,
  OIC_SIGNABLE_COLUMNS,
  quantizeUnit,
  sameOicCell,
  type CardBackDefaults,
  type CardStampRow,
  type OicSignatureCell,
  type PrincipalSignature,
  type SignaturePoint,
  type SignatureStroke,
} from '@rh-sti/shared';

import type { WireCardBack, WireIdRecordQueueItem } from '../id-records/types';
import {
  CARD_BACK,
  type CardFaceData,
  DEFAULT_STAMP_ROWS,
  PRINCIPAL_SIGNATURE_INK_MM,
} from './print-layout';

/**
 * The desk's half of the back of the card: what a pointer, a keystroke or a Clear button does to the
 * things the office writes there.
 *
 * `print-layout.ts` resolves *what the card shows* (the row's answer, the desk's unsaved answer, or the
 * school's standing card). This module answers the two questions the screen cannot decide on its own -
 * how a drag on a pad becomes ink the columns can hold, and what body a save must carry so that the
 * back on screen is the back on paper - and does it with plain data rather than with events, so the
 * arithmetic a mis-measured pad would get wrong is the part under test.
 *
 * The rule that holds it together is the one the framing already follows: **a value equal to the
 * school's standing card is stored as nothing at all**. A name typed exactly as the standing Principal
 * reads, and a grid nobody overtyped, both save as `null`, so the row says "this card has no decisions
 * on it" and a later change to the school's default reaches every card that never overrode it.
 */

/** The `viewBox` of a signature drawn at its printed size: millimetres, so the pen is in real units. */
export function signatureViewBox(): string {
  return `0 0 ${PRINCIPAL_SIGNATURE_INK_MM.width} ${PRINCIPAL_SIGNATURE_INK_MM.height}`;
}

/**
 * The strokes as the path data that draws them.
 *
 * Each stored point is a fraction of the pad that drew it, so the mapping is a multiply by the box -
 * and the reason it happens here instead of by scaling the `<svg>` is the pen. A stroke width written
 * in user units would be scaled by that same viewBox, and a signature drawn on a wide pad would print
 * with a brush on the card. Measuring the points into millimetres first leaves one number for the pen,
 * and it means the same on both faces of the seam.
 */
export function signaturePathData(strokes: PrincipalSignature): string {
  const { width, height } = PRINCIPAL_SIGNATURE_INK_MM;

  return strokes
    .map(
      (stroke) =>
        `M ${stroke.map((point) => `${round(point.x * width)} ${round(point.y * height)}`).join(' L ')}`,
    )
    .join(' ');
}

/** Three decimals of a millimetre - a micron, which is finer than the pad can resolve and than any printer places. */
function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

/**
 * One pointer position on the pad, as a stored point.
 *
 * Fractions of the pad's own box, clamped into it and quantized on the way in. The clamp is what keeps
 * a finger that slid off the edge from writing a coordinate the columns would refuse, and the quantizing
 * is what makes the desk's preview and the card's replay read the same numbers - the service rounds
 * again, and rounding a rounded value is the identity, so the two cannot disagree.
 */
export function unitPointFromDrag(
  pad: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  },
  client: { readonly clientX: number; readonly clientY: number },
): SignaturePoint | null {
  if (!(pad.width > 0) || !(pad.height > 0)) return null;

  const x = (client.clientX - pad.left) / pad.width;
  const y = (client.clientY - pad.top) / pad.height;

  return { x: quantizeUnit(clamp01(x)), y: quantizeUnit(clamp01(y)) };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Is this stroke worth keeping? One point is a tap, and a tap is not a line. */
export function isDrawableStroke(stroke: readonly SignaturePoint[]): stroke is SignatureStroke {
  return stroke.length >= 2;
}

/**
 * Add a stroke to the ink, or hand the same ink back when the pad is full.
 *
 * Sixty strokes is the ceiling the route enforces and the column's CHECK restates, and a pad that let
 * the desk draw a sixty-first would be offering an edit that cannot be saved. Refusing the extra stroke
 * silently is the honest answer at a touch screen - the office has to press Undo before it can sign
 * another flourish, and the ink on the card is the ink it drew.
 */
export function appendStroke(ink: PrincipalSignature, stroke: SignatureStroke): PrincipalSignature {
  return ink.length >= MAX_SIGNATURE_STROKES ? ink : [...ink, stroke];
}

/** Undo, in the only sense a signature has: the last stroke was a mistake, take it back. */
export function dropLastStroke(ink: PrincipalSignature): PrincipalSignature {
  return ink.slice(0, -1);
}

/** The cell of the grid the desk is typing into. */
export type StampCell = keyof CardStampRow;

/** The three cells of one row, in the order the table prints them. */
export const STAMP_CELLS: readonly StampCell[] = ['schoolYear', 'firstInitials', 'secondInitials'];

/**
 * One row, with one cell replaced.
 *
 * The whole grid comes back because the grid is what saves: the desk edits a cell, and every other row
 * travels unchanged in the same body. Copying the row rather than mutating it is what keeps React's
 * state honest, and keeping the cell keyed by name is what stops a keystroke in an initials box from
 * overwriting the school year beside it.
 */
export function stampRowWith(
  rows: readonly CardStampRow[],
  index: number,
  cell: StampCell,
  value: string,
): readonly CardStampRow[] {
  return rows.map((row, at) => (at === index ? { ...row, [cell]: value } : row));
}

/**
 * The name to store: what the desk shows, or nothing when it is the school's standing Principal.
 *
 * A blank box is `null` rather than `''`, because the route refuses an empty name and the card has
 * something better to print with it: the standing name, which is exactly what an empty box means.
 */
export function principalNameToStore(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed === CARD_BACK.signatory) return null;
  return trimmed;
}

/**
 * The grid to store, on the same rule: an overtyped row is a decision, the standing term is not.
 *
 * The comparison is against the school's own grid rather than against the two years this file was
 * written with, because the office now types a term once for every card. A desk that re-typed the
 * standing years into one card's box gets `null` back, which is the same card with one fewer thing
 * stored on it - and the reason a whole year's queue can be re-term-ed without touching a card.
 */
export function stampRowsToStore(
  rows: readonly CardStampRow[],
  standing: CardBackDefaults,
): readonly CardStampRow[] | null {
  return sameRows(rows, standingRows(standing)) ? null : rows;
}

/**
 * The ink to store: what the desk drew, or nothing when it is the school's own hand.
 *
 * The same rule as the name and the grid, and it earns its keep hardest here. The card the desk edits
 * shows the standing signature when its row holds none, so a panel that stored whatever it displays
 * would bake the school's hand onto every card it ever saved - and each of those cards would keep the
 * old Principal's signature the year the school signs a new one. Reducing standing ink to `null` is
 * what lets the preview and the save body be the same object.
 */
export function signatureToStore(
  ink: PrincipalSignature | null,
  standing: CardBackDefaults,
): PrincipalSignature | null {
  if (ink === null || ink.length === 0) return null;
  return sameSignature(ink, standing.principalSignature) ? null : ink;
}

/**
 * The body the route wants: all three fields, always.
 *
 * A key left out and a key set to `null` are different answers to this API, and the desk knows which one
 * it means for each field, so it sends all three every time and the card cannot end up with the name
 * from this save and the ink from a save three minutes ago.
 *
 * The standing record goes in beside the card because every one of these three answers is measured
 * against it. It is a parameter rather than a fetch here for the reason the module keeps to plain data:
 * the question "is this card's back the school's back?" has one answer per save, and it is the answer
 * the screen already had when it drew the preview.
 */
export function cardBackRequestBody(card: CardFaceData, standing: CardBackDefaults): WireCardBack {
  return {
    principalName: principalNameToStore(card.principalName),
    principalSignature: signatureToStore(card.principalSignature, standing),
    stampRows: stampRowsToStore(card.stampRows, standing),
  };
}

/**
 * Is there anything this card does not already store?
 *
 * The comparison is between the back the screen is showing and the back the row describes, with both
 * first reduced to the standing answer for anything they do not say - a `null` name is the standing
 * Principal, an absent grid is the standing two years. That is what makes a name typed and erased, or a
 * flourish drawn and undone, leave the Save button disabled: the card they would write is the card the
 * office is looking at, and a button that lies about having saved is a worse thing at a printing counter
 * than one that is disabled.
 */
export function cardBackIsDirty(
  record: WireIdRecordQueueItem,
  card: CardFaceData,
  standing: CardBackDefaults,
): boolean {
  const stored = record.cardBack;

  // Both sides are asked the same question first - would this name be stored at all? - so the card
  // showing the standing Principal and the row storing nothing are the same answer, and so is a name
  // typed and then erased.
  if (principalNameToStore(card.principalName) !== storedName(stored.principalName)) return true;

  // And the same of the other two, with the standing record filling each absence on both sides. A card
  // that inherits the school's hand and a card whose row repeats it are the same card, and neither is
  // waiting to be saved - which is the whole reason the school can sign once on a Monday and print a
  // hundred cards on a Tuesday without the desk pressing Save a hundred times.
  if (
    !sameSignature(
      card.principalSignature,
      stored.principalSignature ?? standing.principalSignature,
    )
  )
    return true;

  return !sameRows(card.stampRows, stored.stampRows ?? standingRows(standing));
}

/** The grid the school's own back prints, which is the standing one it holds or the two printed years. */
function standingRows(standing: CardBackDefaults): readonly CardStampRow[] {
  return standing.stampRows ?? DEFAULT_STAMP_ROWS;
}

/**
 * The four boxes of the school's standing back, as the desk holds them while it edits.
 *
 * No `null` in sight, because all four are things the office looks at and types into: an unsigned
 * school is an empty pad (`[]`), not an absence, a term nobody has overtyped is the two years the card
 * stock carries, and a school that has never chosen a box prints in the first Initials cell of the first
 * row - the same box the paper has always been signed in. The absences are what the *save* means, and
 * {@link standingBackRequestBody} is where this shape becomes that one.
 *
 * `oicCells` is a list rather than one box, and the order it arrives in is the order the checkboxes were
 * clicked. {@link toggleOicCell} is the only thing the panel uses to change it and keeps it sorted, so
 * the same set of boxes always stores as the same JSON.
 */
export type StandingBackDesk = {
  readonly principalSignature: PrincipalSignature;
  readonly oicSignature: PrincipalSignature;
  readonly stampRows: readonly CardStampRow[];
  readonly oicCells: readonly OicSignatureCell[];
};

/**
 * What the office has said about the school's back that the record does not say yet.
 *
 * An absence means "whatever the record holds", not "nothing" - which is the only way a panel can keep
 * showing the truth while the read underneath it is refreshed. The standing ink is polled like the card
 * queue is, so a colleague's signature can land between one keystroke and the next, and a desk that
 * carried a whole copy of the school's back would quietly print the older of the two hands.
 */
export type StandingBackDraft = {
  readonly principalSignature?: PrincipalSignature;
  readonly oicSignature?: PrincipalSignature;
  readonly stampRows?: readonly CardStampRow[];
  readonly oicCells?: readonly OicSignatureCell[];
};

export const EMPTY_STANDING_BACK_DRAFT: StandingBackDraft = {};

/** What the editor shows for a standing record the school just read back, plus anything typed over it. */
export function standingDeskFrom(
  stored: CardBackDefaults,
  draft: StandingBackDraft,
): StandingBackDesk {
  return {
    principalSignature: draft.principalSignature ?? stored.principalSignature ?? [],
    oicSignature: draft.oicSignature ?? stored.oicSignature ?? [],
    stampRows: draft.stampRows ?? stored.stampRows ?? DEFAULT_STAMP_ROWS,
    oicCells: draft.oicCells ?? stored.oicCells ?? DEFAULT_OIC_SIGNATURE_CELLS,
  };
}

/** The body the defaults route wants: an empty pad and the two printed years are stored as nothing. */
export function standingBackRequestBody(desk: StandingBackDesk): CardBackDefaults {
  return {
    principalSignature: desk.principalSignature.length > 0 ? desk.principalSignature : null,
    oicSignature: desk.oicSignature.length > 0 ? desk.oicSignature : null,
    stampRows: sameRows(desk.stampRows, DEFAULT_STAMP_ROWS) ? null : desk.stampRows,
    // An empty list is *not* folded into `null` the way an empty pad is: nothing checked is the office
    // having said "print this ink nowhere", while `null` is the school never having said anything at all.
    oicCells: sameCells(desk.oicCells, DEFAULT_OIC_SIGNATURE_CELLS) ? null : desk.oicCells,
  };
}

/**
 * Has the office changed the school's own back?
 *
 * The two sides are met at the same middle: the desk's strokes are reduced to what would be stored, and
 * the stored record is expanded to what it prints, before they are compared. That is what leaves Save
 * disabled for a term typed and deleted and for a flourish drawn and undone - and what keeps it enabled
 * for the one case the card-level check cannot see, an ink the school has never held.
 */
export function standingBackIsDirty(desk: StandingBackDesk, stored: CardBackDefaults): boolean {
  const body = standingBackRequestBody(desk);

  if (!sameSignature(body.principalSignature, stored.principalSignature)) return true;
  if (!sameSignature(body.oicSignature, stored.oicSignature)) return true;
  if (
    !sameCells(
      body.oicCells ?? DEFAULT_OIC_SIGNATURE_CELLS,
      stored.oicCells ?? DEFAULT_OIC_SIGNATURE_CELLS,
    )
  )
    return true;

  return !sameRows(body.stampRows ?? DEFAULT_STAMP_ROWS, stored.stampRows ?? DEFAULT_STAMP_ROWS);
}

/** What the row would hold for this name once the standing-default rule is applied to it. */
function storedName(principalName: string | null): string | null {
  return principalNameToStore(principalName ?? CARD_BACK.signatory);
}

function sameSignature(a: PrincipalSignature | null, b: PrincipalSignature | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;

  return a.every(
    (stroke, at) =>
      stroke.length === b[at]!.length &&
      stroke.every((point, index) => {
        const other = b[at]![index]!;
        return point.x === other.x && point.y === other.y;
      }),
  );
}

function sameRows(a: readonly CardStampRow[], b: readonly CardStampRow[]): boolean {
  if (a.length !== b.length) return false;

  return a.every((row, at) => STAMP_CELLS.every((cell) => row[cell] === b[at]![cell]));
}

/** One box of the grid against another - the same row and the same column, or it is a different box. */
function sameCells(a: readonly OicSignatureCell[], b: readonly OicSignatureCell[]): boolean {
  return a.length === b.length && a.every((cell, at) => sameOicCell(cell, b[at]!));
}

/**
 * The list of boxes after the office clicks one of them - the one place the panel is allowed to reorder.
 *
 * A click adds a box that was not checked and removes one that was, which is what a checkbox does. What
 * it cannot do is leave the list in the order of the clicks: the same set checked one way and then another
 * would otherwise save as two different JSON arrays, and the desk would call the second save a change to
 * the school's back when nothing on the card moved. Row first, then the column the paper reads left to
 * right, so the list is the order the boxes are printed in.
 */
export function toggleOicCell(
  cells: readonly OicSignatureCell[],
  cell: OicSignatureCell,
): readonly OicSignatureCell[] {
  const next = cells.some((other) => sameOicCell(other, cell))
    ? cells.filter((other) => !sameOicCell(other, cell))
    : [...cells, cell];

  return [...next].sort(compareCells);
}

function compareCells(a: OicSignatureCell, b: OicSignatureCell): number {
  return (
    a.row - b.row || OIC_SIGNABLE_COLUMNS.indexOf(a.column) - OIC_SIGNABLE_COLUMNS.indexOf(b.column)
  );
}
