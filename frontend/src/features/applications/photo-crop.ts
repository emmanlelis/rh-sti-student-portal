import { MAX_DOCUMENT_BYTES } from '@rh-sti/shared';

/**
 * The geometry behind cropping a photograph, kept away from the canvas on purpose.
 *
 * A `CanvasRenderingContext2D` cannot be constructed in Node, so this feature is split the way the
 * signature pad and the upload checks are: everything that decides *which rectangle of the student's
 * photo is sent* lives here as plain numbers in and plain numbers out, and the component is left with
 * `createImageBitmap`, pointer listeners and a `toBlob`. That is what makes the parts that could
 * quietly ruin a card photo - how big the frame is, whether a drag has pushed it off the picture,
 * whether the export is a blur or a smudge - arguable in a test instead of by clicking.
 *
 * Four rules shape the whole file:
 *
 * - The frame has one shape at a time, and that shape is an argument. The student page frames a face
 *   in a square; the card desk frames one in the 3:4 ID portrait. A surface cannot make an unlawful
 *   shape for itself, because it does not get to draw a rectangle - it picks an aspect and the model
 *   decides every number that follows from it.
 * - The contract does not move. 5 MiB and 20 megapixels stay exactly as the API, the multer limit and
 *   the `size_bytes` CHECK state them; what changes is only what the *browser* will read off the
 *   student's device. Cropping is the re-encoding that makes a phone's 8 MB file lawful, so the
 *   ceiling on the way in rises and the ceiling on the way out does not.
 * - Nothing is upscaled. Exporting a 180-pixel crop at 750 makes the file bigger and the card softer;
 *   the arithmetic refuses to invent pixels the camera never took.
 * - The ladder is bounded and says so. Five tries, measured honestly, and when they run out the
 *   student is told the picture is still too heavy rather than left with a spinner.
 *
 * The aspect is the last argument of every function that needs one, which is what makes it impossible
 * to half-thread: a call site that forgets it does not compile rather than quietly drawing a square.
 */

/** How many units across a frame is for every unit down. */
export type CropAspect = { readonly width: number; readonly height: number };

/**
 * The student's frame: one across, one down.
 *
 * Ruled on 2026-11-20, reversing the portrait shape the feature was built with a day earlier. What a
 * square costs on a 22 x 28 mm card slot - about a fifth of the width, rather than a twentieth of the
 * height - is measured in `docs/architecture.md` rather than discovered on a printed batch.
 */
export const SQUARE_CROP_ASPECT: CropAspect = { width: 1, height: 1 };

/** The card desk's frame: three across, four down, the shape an ID photographer works in. */
export const PORTRAIT_CROP_ASPECT: CropAspect = { width: 3, height: 4 };

/**
 * How to say a frame's shape to a person.
 *
 * The copy under the cropper promises the student that the frame keeps its shape while they drag, and
 * the shape it promises has to be the shape the page asked for - so the sentence is built from the
 * same object the geometry is, rather than from a word typed next to one of the two call sites.
 */
export function describeCropAspect(aspect: CropAspect): string {
  return aspect.width === aspect.height ? 'square' : `${aspect.width}:${aspect.height}`;
}

/**
 * What the browser will read from the student's device.
 *
 * Both numbers are above the upload contract on purpose, and neither is a lie about it: nothing here
 * ever reaches the server without being cropped and re-encoded first, so the bytes that arrive are
 * still under `MAX_DOCUMENT_BYTES`. A 12-megapixel phone snapshot in JPEG is routinely 6-8 MB, which
 * is the file this whole feature exists to accept.
 */
export const MAX_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_INPUT_PIXELS = 50_000_000;

/**
 * The smallest crop worth printing, in source pixels, across.
 *
 * 22 / 25.4 x 300 = 259.8, so 260 across the card's photo slot ([print-layout.ts](../print-id/
 * print-layout.ts) is 22 x 28 mm). There is no separate height floor because the frame's shape is
 * locked, whatever it is: 260 across is 347 down at 3:4 and 260 down at 1:1, and a second constant
 * would be the same rule written twice, free to disagree. Below this the card is not merely soft,
 * and the student is told - as a warning, not a refusal, because a small scan is still a better
 * picture than no picture.
 *
 * It is measured against the slot's 22 mm width, which suits the desk's 3:4 frame exactly: that shape
 * fills the slot's width first, so a crop at the floor really is 300 dpi. The student's square fills
 * the 28 mm edge first instead, and the same threshold means 260 / (28 / 25.4) = 236 dpi. The number
 * was deliberately left alone when the student's aspect changed - one threshold, two surfaces, the
 * looser one accepted - see the 2026-11-20 entry in `docs/decisions.md`.
 */
export const MIN_PRINT_WIDTH_PX = 260;

/**
 * The encodings the component may try, best first.
 *
 * `longestEdgePx` caps whichever side of the crop is longer, so the first step exports either a
 * 750 x 1000 portrait or a 1000 x 1000 square - both far more than 300 dpi needs on a 22 mm slot,
 * enough headroom that quality, not resolution, is what decides whether a step is accepted. A JPEG of
 * either size at 0.9 is a few hundred kilobytes, so the ladder is insurance for a crop of extraordinary
 * detail rather than the normal path.
 */
export const CROP_LADDER = [
  { quality: 0.9, longestEdgePx: 1000 },
  { quality: 0.82, longestEdgePx: 1000 },
  { quality: 0.75, longestEdgePx: 900 },
  { quality: 0.7, longestEdgePx: 800 },
  { quality: 0.62, longestEdgePx: 700 },
] as const;

export type CropBox = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type SourceSize = { readonly width: number; readonly height: number };

/** A rectangle in CSS pixels - the box the student sees, not the picture behind it. */
export type DisplayRect = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

export type CropCorner = 'nw' | 'ne' | 'sw' | 'se';

export type LadderOutcome =
  | { readonly kind: 'accepted'; readonly step: (typeof CROP_LADDER)[number] }
  | { readonly kind: 'again'; readonly step: (typeof CROP_LADDER)[number] }
  | { readonly kind: 'exhausted' };

/** Height follows from the width, so a locked frame cannot be assembled with a drift in it. */
export function cropHeight(width: number, aspect: CropAspect): number {
  return (width * aspect.height) / aspect.width;
}

/**
 * The width a locked frame has when its height is known - `cropHeight` run backwards.
 *
 * It exists because a pointer is two numbers and the frame is one: a drag that moves the handle
 * down by 400 px asks for a 400 px taller window, not a 400 px wider one, and comparing the two
 * spans without converting first is the difference between a handle that follows the finger and one
 * that answers only when both axes agree. It is the identity at 1:1, and that is not the same as
 * being unnecessary - it is what lets the student's frame and the desk's frame share every function
 * in this file.
 */
export function cropWidthForHeight(height: number, aspect: CropAspect): number {
  return (height * aspect.width) / aspect.height;
}

export function makeCropBox(x: number, y: number, width: number, aspect: CropAspect): CropBox {
  return { x, y, width, height: cropHeight(width, aspect) };
}

/**
 * The widest frame of this shape the picture can hold.
 *
 * A tall shot is limited by its own width; a landscape snapshot - which is what a phone held
 * sideways actually gives you - is limited by its height once the shape demands more down than the
 * picture has. This is the whole arithmetic of turning a wide shot into a framed one, and everything
 * below clamps to it.
 */
export function largestCropWidth(source: SourceSize, aspect: CropAspect): number {
  if (source.width <= 0 || source.height <= 0) return 0;
  return Math.min(source.width, (source.height * aspect.width) / aspect.height);
}

/** The largest frame, centred: the starting point every student then moves. */
export function initialCropBox(source: SourceSize, aspect: CropAspect): CropBox {
  const width = largestCropWidth(source, aspect);
  const height = cropHeight(width, aspect);
  return makeCropBox((source.width - width) / 2, (source.height - height) / 2, width, aspect);
}

/**
 * Pull a frame back inside the picture without letting it lose its shape.
 *
 * The width is clamped first, because a frame dragged past an edge would otherwise report a size the
 * picture cannot supply, and the position is then clamped against that width. Zero and negative
 * dimensions answer with `null` rather than a frame of width NaN, which is how a released pointer
 * outside a canvas would otherwise poison the export.
 */
export function fitCropBox(box: CropBox, source: SourceSize, aspect: CropAspect): CropBox | null {
  const limit = largestCropWidth(source, aspect);
  if (limit <= 0 || !Number.isFinite(box.width) || box.width <= 0) return null;

  const width = Math.min(box.width, limit);
  const height = cropHeight(width, aspect);
  const x = Number.isFinite(box.x) ? box.x : 0;
  const y = Number.isFinite(box.y) ? box.y : 0;

  return makeCropBox(
    Math.min(Math.max(0, x), source.width - width),
    Math.min(Math.max(0, y), source.height - height),
    width,
    aspect,
  );
}

/**
 * Drag the frame by a delta in source pixels.
 *
 * Movement is a translation of the *pointer*, not of the frame's own size: a student who shoves the
 * picture right expects the window to stop at the edge and stay the size it was, and a resize hidden
 * inside a move is the confusing half of most crop tools.
 */
export function translateCropBox(
  box: CropBox,
  dx: number,
  dy: number,
  source: SourceSize,
  aspect: CropAspect,
): CropBox {
  // A delta that is not a number is not a drag - it is a pointer whose start was already gone - and
  // the framing the student set is worth more than a frame moved to the top-left corner by a NaN.
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return fitCropBox(box, source, aspect) ?? box;

  return fitCropBox({ ...box, x: box.x + dx, y: box.y + dy }, source, aspect) ?? box;
}

/**
 * Grow or shrink the frame from one corner, holding the opposite corner still.
 *
 * The anchor stays exactly where it was, which is what a corner handle means to a person: the face
 * they framed stays framed and the window opens around it. Width is what the pointer distance decides,
 * and the shape is re-imposed from it rather than tracked, so no sequence of drags can walk the frame
 * out of the aspect the page asked for.
 */
export function cornerCropBox(
  box: CropBox,
  corner: CropCorner,
  pointer: { x: number; y: number },
  source: SourceSize,
  aspect: CropAspect,
): CropBox {
  const anchorX = corner === 'nw' || corner === 'sw' ? box.x + box.width : box.x;
  const anchorY = corner === 'nw' || corner === 'ne' ? box.y + box.height : box.y;

  const signX = corner === 'nw' || corner === 'sw' ? -1 : 1;
  const signY = corner === 'nw' || corner === 'ne' ? -1 : 1;

  const spanX = (pointer.x - anchorX) * signX;
  const spanY = (pointer.y - anchorY) * signY;

  // The pointer is 2D but the frame is one number, so the vertical span is converted into width
  // units before the two are compared, and the wider ask wins: the window opens as far as either
  // axis is pulled out, and closes once both are in. Compared raw instead, the height is louder than
  // the width it stands for on any frame taller than it is wide, and a corner drag that should shrink
  // the frame leaves it exactly where it was.
  const width = Math.min(
    Math.max(spanX, cropWidthForHeight(spanY, aspect)),
    largestCropWidth(source, aspect),
  );
  if (width <= 0) return box;

  const height = cropHeight(width, aspect);
  const x = signX < 0 ? anchorX - width : anchorX;
  const y = signY < 0 ? anchorY - height : anchorY;

  return fitCropBox(makeCropBox(x, y, width, aspect), source, aspect) ?? box;
}

/**
 * How far one key press moves or resizes the frame, in source pixels.
 *
 * A tenth of the frame rather than a fixed number of pixels, because on a 6000-pixel scan a
 * twenty-pixel nudge is not visible and on a 700-pixel one is a violent jump. The same step serves
 * panning and zooming so that the two keyboard actions feel like they belong to one control.
 */
export function cropKeyStepPx(box: CropBox): number {
  return Math.max(1, Math.round(box.width / 10));
}

/**
 * Grow or shrink the frame about its own centre.
 *
 * Centre rather than top-left, because the thing a student has framed is a face and a zoom that
 * slides the face out of the window is a zoom that loses the photograph. A factor below one therefore
 * opens the frame outwards on every side, and a clamped result is still centred on the same point.
 * A zero or non-finite factor answers with `null`: nothing was resized, and the caller says so.
 */
export function zoomCropBox(
  box: CropBox,
  factor: number,
  source: SourceSize,
  aspect: CropAspect,
): CropBox | null {
  if (!Number.isFinite(factor) || factor <= 0) return null;

  const width = box.width * factor;
  const height = cropHeight(width, aspect);

  return fitCropBox(
    makeCropBox(box.x - (width - box.width) / 2, box.y - (height - box.height) / 2, width, aspect),
    source,
    aspect,
  );
}

/**
 * Which corner handle a point is on, or none.
 *
 * The nearest wins, and the order - north-west, north-east, south-west, south-east - settles an
 * exact tie, so two overlapping handles on a very small frame always give the same answer to the
 * same click. A tolerance in CSS pixels is the whole of the hit area: a handle drawn at eight pixels
 * is a target a thumb cannot aim at, and the frame itself is still draggable anywhere else.
 */
export function cornerAt(
  box: CropBox,
  point: { readonly x: number; readonly y: number },
  tolerancePx: number,
): CropCorner | null {
  const corners: readonly [CropCorner, number, number][] = [
    ['nw', box.x, box.y],
    ['ne', box.x + box.width, box.y],
    ['sw', box.x, box.y + box.height],
    ['se', box.x + box.width, box.y + box.height],
  ];

  let best: CropCorner | null = null;
  let bestDistance = Infinity;

  for (const [corner, x, y] of corners) {
    const distance = Math.hypot(point.x - x, point.y - y);
    if (distance <= tolerancePx && distance < bestDistance) {
      best = corner;
      bestDistance = distance;
    }
  }

  return best;
}

/**
 * The export size for a frame, in image pixels.
 *
 * Never larger than the crop itself - scaling up a 300-pixel scan to 750 adds bytes, not detail - and
 * capped by the step's longest edge, whichever side that is. The two numbers are rounded from one
 * scale factor, so a frame whose sides are not whole numbers lands within a pixel of the shape the
 * page asked for, which the card's `object-fit: cover` hides. There is no aspect argument here: the
 * rectangle it is given is the answer, and the shape was decided by whoever drew it.
 */
export function outputSize(box: CropBox, longestEdgePx: number): SourceSize {
  const longest = Math.max(box.width, box.height);
  const scale = longest > longestEdgePx ? longestEdgePx / longest : 1;

  return {
    width: Math.max(1, Math.round(box.width * scale)),
    height: Math.max(1, Math.round(box.height * scale)),
  };
}

/** Whether the crop is too small to print cleanly; a warning, and the export still goes ahead. */
export function isBelowPrintFloor(box: CropBox): boolean {
  return box.width < MIN_PRINT_WIDTH_PX;
}

/**
 * The next encoding to try, decided by the bytes actually measured.
 *
 * The encoder's output size is the only honest input here, so the component encodes, measures and
 * asks. Walking the ladder rather than computing a bitrate is deliberate: JPEG sizes are not a
 * function of pixels alone - a busy background costs more than a face - and a guess would either
 * refuse files that fit or send ones the server declines.
 */
export function nextLadderStep(attempt: number, measuredBytes: number): LadderOutcome {
  if (measuredBytes <= MAX_DOCUMENT_BYTES) {
    return {
      kind: 'accepted',
      step: CROP_LADDER[Math.max(0, Math.min(attempt, CROP_LADDER.length - 1))]!,
    };
  }

  const next = attempt + 1;
  if (next >= CROP_LADDER.length) return { kind: 'exhausted' };

  return { kind: 'again', step: CROP_LADDER[next]! };
}

/**
 * The byte ceiling, on its own, before the file is opened.
 *
 * Split out because the order matters on a phone connection: a three-hundred-megabyte video that
 * somebody mistook for a photo is refused from the file entry's size alone, without the browser
 * decoding it to find out how big it is. `inputRefusal` asks the same question so the sentence a
 * student reads is the same sentence either way.
 */
export function inputByteRefusal(sizeBytes: number): string | null {
  if (sizeBytes > MAX_INPUT_BYTES) {
    return `The photograph is larger than ${Math.round(MAX_INPUT_BYTES / (1024 * 1024))} MB. Take it again, or choose a smaller file.`;
  }
  return null;
}

/**
 * Why the browser will not open this file at all.
 *
 * Only the two ceilings the student's own device can be over - bytes and declared pixels - and a
 * format the header bytes do not recognise is the component's business, because it is the same
 * `sniffImageFormat` the signature and upload paths already use.
 */
export function inputRefusal(sizeBytes: number, source: SourceSize): string | null {
  const tooHeavy = inputByteRefusal(sizeBytes);
  if (tooHeavy) return tooHeavy;

  if (source.width > 0 && source.height > 0 && source.width * source.height > MAX_INPUT_PIXELS) {
    return `The photograph measures ${source.width} x ${source.height} pixels, which this browser cannot preview. Choose a smaller export from your camera.`;
  }
  if (source.width <= 0 || source.height <= 0) {
    return 'The photograph has no size to crop. Choose another file.';
  }
  return null;
}

/**
 * The rectangle the picture is drawn into, inside a frame of CSS pixels.
 *
 * `contain`, not `cover`: the student must be able to see that the frame cannot reach the edge they
 * are aiming for. A frame of zero size answers with nothing drawn rather than a division by zero.
 */
export function imageLayout(source: SourceSize, frame: { width: number; height: number }): CropBox {
  if (source.width <= 0 || source.height <= 0 || frame.width <= 0 || frame.height <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  const scale = Math.min(frame.width / source.width, frame.height / source.height);
  const width = source.width * scale;
  const height = source.height * scale;

  return { x: (frame.width - width) / 2, y: (frame.height - height) / 2, width, height };
}

/** A frame drawn over the layout, so the overlay and the pixels underneath agree. */
export function displayBox(box: CropBox, source: SourceSize, layout: CropBox): CropBox {
  if (source.width <= 0 || source.height <= 0) return { x: 0, y: 0, width: 0, height: 0 };

  const scale = layout.width / source.width;
  return {
    x: layout.x + box.x * scale,
    y: layout.y + box.y * scale,
    width: box.width * scale,
    height: box.height * scale,
  };
}

/**
 * Where a pointer landed, in source pixels.
 *
 * The dividing factor is the drawn image, never the backing store: a pointer event speaks about the
 * picture on the screen, and the crop has to be in the picture's own units to survive being dragged
 * on a phone and on a desktop. Clamped to the source, because a pointer that leaves the canvas
 * mid-drag would otherwise report a frame partly outside the photo.
 */
export function toSourcePoint(
  rect: DisplayRect,
  source: SourceSize,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };

  const x = ((clientX - rect.left) / rect.width) * source.width;
  const y = ((clientY - rect.top) / rect.height) * source.height;

  return {
    x: Math.min(source.width, Math.max(0, x)),
    y: Math.min(source.height, Math.max(0, y)),
  };
}

/**
 * The name and type the uploaded bytes answer to.
 *
 * Not a contract - the server decides what a file is from its bytes - but a cropped photo is a JPEG
 * whatever the phone sent, and saying so keeps the multipart body ordinary.
 */
export const CROP_FILE_NAME = 'photo.jpg';
export const CROP_FILE_MIME = 'image/jpeg';
