/**
 * The geometry behind drawing a signature, kept away from the canvas on purpose.
 *
 * A `CanvasRenderingContext2D` cannot be constructed in Node, so the two halves of this feature
 * are separated the way the upload checks are: everything that decides *what* gets drawn lives
 * here as plain numbers in and plain numbers out, and the component is left with nothing but
 * `moveTo` and `quadraticCurveTo` calls it is handed. That is what makes the parts that could
 * quietly ruin a signature - where a line actually goes, whether a mark is big enough to be a
 * signature at all, and what rectangle of pixels is sent to the server - arguable in a test.
 *
 * Three rules shape the whole file:
 *
 * - The pad has one fixed coordinate space, `PAD_SIZE`, no matter how wide the browser draws it.
 *   Pointer positions are mapped into it, so a stroke recorded on a phone and the same stroke
 *   replayed on a desktop are the same numbers, and the exported image is the same size whatever
 *   the screen that made it was.
 * - Nothing is uploaded until the ink has length. A tap is a point, and a point is what a student
 *   who mistook the pad for a button leaves behind; that is not a signature, and storing it would
 *   cost them a submission they have to come back for.
 * - The exported rectangle is trimmed to the ink plus a margin. A signature twelve characters wide
 *   in a box made for a long one would print as a smudge on the card, and the card is the only
 *   place anybody looks at this image.
 */

/** The drawing box, in CSS pixels. Everything below is measured against it. */
export const PAD_SIZE = { width: 600, height: 200 } as const;

/** How thick the pen draws, in the pad's own pixels. A ballpoint, not a pencil. */
export const PAD_STROKE_WIDTH_PX = 3;

/**
 * The least total travel that counts as a signature.
 *
 * Deliberately low: a person entitled to initial rather than sign still crosses the pad, and a
 * threshold high enough to reject a short initials is high enough to frustrate somebody whose
 * signature is small. One hundred and twenty pixels is a dot, a tick or an accidental press, and
 * nothing else.
 */
export const PAD_MIN_INK_PX = 120;

/** Ink sits this far inside the exported image, so the trim never clips a flourish. */
export const PAD_EXPORT_PADDING_PX = 8;

export type PadPoint = { readonly x: number; readonly y: number };

/** One pen-down-to-pen-up movement. Points arrive in the order they were touched. */
export type PadStroke = readonly PadPoint[];

export type PadStrokes = readonly PadStroke[];

/** A quadratic curve: where it starts, what it bends towards, where it ends. */
export type CurveSegment = {
  readonly from: PadPoint;
  readonly control: PadPoint;
  readonly end: PadPoint;
};

export type PadBox = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** Enough of a `DOMRect` to map a pointer position; a test can hand over a plain object. */
export type PadRect = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

function midpoint(a: PadPoint, b: PadPoint): PadPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * Where a touch happened, in pad pixels.
 *
 * The dividing factor is the rendered width, not the backing store: a pointer event speaks about
 * the box the student sees, and the box the student sees is whatever the grid gave this card.
 * Clamped because a pointer can leave the canvas mid-stroke, and a point at minus forty would
 * stretch the export far beyond the pad.
 */
export function toPadPoint(rect: PadRect, clientX: number, clientY: number): PadPoint {
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };

  const x = ((clientX - rect.left) / rect.width) * PAD_SIZE.width;
  const y = ((clientY - rect.top) / rect.height) * PAD_SIZE.height;

  return {
    x: Math.min(PAD_SIZE.width, Math.max(0, x)),
    y: Math.min(PAD_SIZE.height, Math.max(0, y)),
  };
}

/** Straight-line distance travelled by one stroke; the pad never lifts the pen inside it. */
export function strokeLength(points: PadStroke): number {
  let total = 0;
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1]!;
    const b = points[index]!;
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return total;
}

export function totalInkLength(strokes: PadStrokes): number {
  return strokes.reduce((sum, stroke) => sum + strokeLength(stroke), 0);
}

/** Whether there is enough of a mark that an upload is worth making. */
export function hasSignatureInk(strokes: PadStrokes): boolean {
  return totalInkLength(strokes) >= PAD_MIN_INK_PX;
}

/**
 * The curves a stroke is actually drawn with.
 *
 * Joining raw points with straight lines produces the jagged signature of a mouse, and a mouse is
 * what most of these students have. The fix is the usual one and costs nothing: aim each quadratic
 * at the point the pen turned, but end it at the halfway mark to the next, so the curve passes
 * through the midpoints and merely leans on the recorded points.
 *
 * The segments are continuous by construction - every `end` is the next `from` - which is what
 * lets the component draw a whole stroke as one path instead of a series of separate arcs.
 */
export function curveSegments(points: PadStroke): readonly CurveSegment[] {
  if (points.length < 2) return [];

  if (points.length === 2) {
    const [first, second] = [points[0]!, points[1]!];
    return [{ from: first, control: second, end: second }];
  }

  const segments: CurveSegment[] = [];
  const last = points.length - 1;

  for (let index = 1; index < last; index++) {
    const control = points[index]!;
    const from = index === 1 ? points[0]! : midpoint(points[index - 1]!, control);
    segments.push({ from, control, end: midpoint(control, points[index + 1]!) });
  }

  const final = points[last]!;
  segments.push({ from: midpoint(points[last - 1]!, final), control: final, end: final });

  return segments;
}

/**
 * The rectangle that holds the ink, with margin, clamped to the pad.
 *
 * Null means nothing was drawn - the caller refuses rather than exporting a blank PNG, because a
 * blank PNG is an image the server will accept and the student will not notice until the card
 * comes back without a signature on it.
 */
export function inkBounds(strokes: PadStrokes): PadBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const stroke of strokes) {
    for (const point of stroke) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
  }

  if (!Number.isFinite(minX)) return null;

  // Half the pen is ink the points do not report: a stroke against the edge is thick at the edge.
  const reach = PAD_EXPORT_PADDING_PX + PAD_STROKE_WIDTH_PX / 2;

  const x = Math.max(0, minX - reach);
  const y = Math.max(0, minY - reach);

  return {
    x,
    y,
    width: Math.min(PAD_SIZE.width, maxX + reach) - x,
    height: Math.min(PAD_SIZE.height, maxY + reach) - y,
  };
}

/**
 * The same rectangle in backing-store pixels, which is where `drawImage` crops from.
 *
 * Rounding is asymmetric on purpose - left and top in, right and bottom out - so a fractional
 * device ratio can never shave a hair off a stroke that touched the edge. Clamped to the canvas,
 * because a box of zero width is what `toBlob` answers with a blank image.
 */
export function backingBounds(
  box: PadBox,
  dpr: number,
  backingWidth: number,
  backingHeight: number,
): PadBox {
  const x = Math.max(0, Math.floor(box.x * dpr));
  const y = Math.max(0, Math.floor(box.y * dpr));

  return {
    x,
    y,
    width: Math.min(backingWidth, Math.ceil((box.x + box.width) * dpr)) - x,
    height: Math.min(backingHeight, Math.ceil((box.y + box.height) * dpr)) - y,
  };
}

/** The canvas's own pixel dimensions for a device ratio; fractional ratios round up. */
export function backingSize(dpr: number): { readonly width: number; readonly height: number } {
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return {
    width: Math.round(PAD_SIZE.width * ratio),
    height: Math.round(PAD_SIZE.height * ratio),
  };
}

/**
 * The name the uploaded bytes answer to.
 *
 * It is not a contract - the server decides what a file is from its bytes, never from this - but a
 * multipart body with no filename at all is a thing worth avoiding, and every browser that gets
 * here exports a PNG.
 */
export const PAD_FILE_NAME = 'signature.png';
export const PAD_FILE_MIME = 'image/png';
