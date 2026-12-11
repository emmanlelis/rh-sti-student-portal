/**
 * How a picture is positioned inside the box it prints into.
 *
 * A student's photograph is cropped by the student to 3:4, but the crop only fixes the *shape* of
 * the picture. A face can still sit at the edge of it, or fill it so completely that the top of the
 * head is the frame. Only the person at the printing desk sees this card next to the cards already
 * released, so the desk is given the adjustment - and the adjustment has to survive the next
 * reprint, which means it is stored on the card record and replayed here on every face.
 *
 * The model is three numbers - a zoom and a pan along each axis - rather than a crop rectangle.
 * The picture the student submitted is never rewritten: a bad crop is unrecoverable, and the
 * document belongs to the student. The card only stores where to *look* at it. That keeps the
 * values small enough to live in two decimal places, and makes the preview equal to the print,
 * because both apply the same transform the same way.
 *
 * The bounds are restated as CHECK constraints by the migration that adds the columns. They are
 * written here first, so the code that clamps and the database that refuses read one agreement.
 */

/** A zoom, and a pan measured in fractions of the box the picture sits in. */
export type CardFraming = {
  readonly zoom: number;
  /** Left-right shift, in box widths. Negative is left. */
  readonly offsetX: number;
  /** Up-down shift, in box heights. Negative is up. */
  readonly offsetY: number;
};

/**
 * How the picture is laid into its box, which decides how far it may be pushed.
 *
 * `cover` - the photograph - scales the picture until no side of the box is bare, so panning too
 * far drags a blank corner into the card. `contain` - the signature - letterboxes the picture
 * inside the box, so the margin is already there and the pan is only a way of using it.
 */
export type FramingFit = 'cover' | 'contain';

/** Print the picture exactly as the student framed it, at the size the box asks for. */
export const DEFAULT_CARD_FRAMING: CardFraming = { zoom: 1, offsetX: 0, offsetY: 0 };

/** 1x is "no change". Below it the box's own background shows inside the card. */
export const MIN_FRAMING_ZOOM = 1;

/**
 * 4x, because the photographs that need help are the ones taken from across a room, and a slider
 * that stops before the face is large enough is a slider the desk works around by not using it.
 */
export const MAX_FRAMING_ZOOM = 4;

/** Half a box: further than this, and a letterboxed picture has left its frame entirely. */
export const MAX_FRAMING_PAN_CONTAIN = 0.5;

/**
 * The widest pan any fit allows, which is the slack a `cover` picture has at the largest zoom.
 * This is what the stored columns are bounded by; {@link maxPanForZoom} narrows it per framing.
 */
export const MAX_FRAMING_PAN = (MAX_FRAMING_ZOOM - 1) / 2;

/** The slider's granularity, and the precision every stored framing is kept to. */
export const FRAMING_ZOOM_STEP = 0.05;
export const FRAMING_PAN_STEP = 0.01;

/** Two decimals is the finest step either axis uses, so a stored value is always a stepped value. */
const PRECISION = 100;

function quantize(value: number): number {
  return unsigned(Math.round(value * PRECISION) / PRECISION);
}

function bounded(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * A pan of zero has two spellings, and clamping a negative request against a zero bound lands on
 * the wrong one. Nothing reads it differently - the column, the JSON and the CSS all say `0` - but
 * two cards framed by two different drags should compare equal, so the sign is dropped here.
 */
function unsigned(value: number): number {
  return value === 0 ? 0 : value;
}

/**
 * How far one axis may be panned at a given zoom, as a fraction of the box.
 *
 * A `cover` picture is at least as wide and at least as tall as its box, so the slack on one side
 * is half the growth: at 2x there is a box width of slack in total, and a pan may spend half of it.
 * Past that the box has nothing left to show. The bound is the one for the axis where the picture
 * *exactly* fills the box - the tighter of the two, so a picture that can bare one edge cannot
 * bare the other.
 *
 * The result is rounded down to the stored precision. The exact slack is a half-step (a 1.05x zoom
 * leaves 0.025), and a value rounded *up* to it would print a sliver of bare card.
 *
 * The arithmetic is done in hundredths rather than on the floats, because `(1.2 - 1) / 2` is a hair
 * under `0.1` in binary and the floor above would report a 1.2x picture as having 0.09 of slack. The
 * database's `numeric` has no such error - `(photo_zoom - 1) / 2` for `1.20` is exactly `0.10` - and a
 * bound smaller than the CHECK allows is a desk that cannot push the face as far as the card prints it.
 */
export function maxPanForZoom(zoom: number, fit: FramingFit): number {
  if (fit === 'contain') return MAX_FRAMING_PAN_CONTAIN;
  const hundredths = Math.round(bounded(zoom, MIN_FRAMING_ZOOM, MAX_FRAMING_ZOOM) * PRECISION);
  return Math.floor((hundredths - PRECISION) / 2) / PRECISION;
}

/** Bring a requested framing back inside what the card can actually print for that fit. */
export function clampCardFraming(framing: CardFraming, fit: FramingFit): CardFraming {
  const zoom = quantize(bounded(framing.zoom, MIN_FRAMING_ZOOM, MAX_FRAMING_ZOOM));
  const limit = maxPanForZoom(zoom, fit);
  return {
    zoom,
    offsetX: unsigned(bounded(quantize(framing.offsetX), -limit, limit)),
    offsetY: unsigned(bounded(quantize(framing.offsetY), -limit, limit)),
  };
}

/**
 * Whether a value carries a framing the columns can hold.
 *
 * The per-axis slack is not checked here: it belongs to the picture being framed, and the request
 * is clamped against it before it is stored. This answers the weaker question the API needs - is
 * this the shape, in the range, of something worth clamping at all.
 */
export function isCardFraming(value: unknown): value is CardFraming {
  if (typeof value !== 'object' || value === null) return false;
  const candidate: unknown = value;
  const keys = ['zoom', 'offsetX', 'offsetY'] as const;
  const axes: number[] = [];
  for (const key of keys) {
    const axis = (candidate as Record<string, unknown>)[key];
    if (typeof axis !== 'number' || !Number.isFinite(axis)) return false;
    axes.push(axis);
  }
  const [zoom, offsetX, offsetY] = axes as [number, number, number];
  if (zoom < MIN_FRAMING_ZOOM || zoom > MAX_FRAMING_ZOOM) return false;
  return Math.abs(offsetX) <= MAX_FRAMING_PAN && Math.abs(offsetY) <= MAX_FRAMING_PAN;
}

/**
 * The CSS that moves the picture, applied around the centre of its own box.
 *
 * `translate` before `scale` on purpose: the shift is then measured in the box widths the desk sees
 * in the preview, not in those widths multiplied by the zoom, which would make the same drag
 * distance mean something different at every point on the slider.
 */
export function cardFramingTransform(framing: CardFraming): string {
  const asPercent = (offset: number): number => Math.round(offset * 10_000) / 100;
  return `translate(${asPercent(framing.offsetX)}%, ${asPercent(framing.offsetY)}%) scale(${framing.zoom})`;
}

/** Whether the picture prints exactly where its box puts it - which is what "nothing to save" means. */
export function isDefaultCardFraming(framing: CardFraming): boolean {
  return (
    framing.zoom === DEFAULT_CARD_FRAMING.zoom &&
    framing.offsetX === DEFAULT_CARD_FRAMING.offsetX &&
    framing.offsetY === DEFAULT_CARD_FRAMING.offsetY
  );
}
