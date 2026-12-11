import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MAX_DOCUMENT_BYTES } from '@rh-sti/shared';

import {
  CROP_LADDER,
  MAX_INPUT_BYTES,
  MAX_INPUT_PIXELS,
  MIN_PRINT_WIDTH_PX,
  PORTRAIT_CROP_ASPECT,
  SQUARE_CROP_ASPECT,
  cornerAt,
  cornerCropBox,
  cropHeight,
  cropKeyStepPx,
  cropWidthForHeight,
  describeCropAspect,
  displayBox,
  fitCropBox,
  imageLayout,
  initialCropBox,
  inputByteRefusal,
  inputRefusal,
  isBelowPrintFloor,
  largestCropWidth,
  makeCropBox,
  nextLadderStep,
  outputSize,
  toSourcePoint,
  translateCropBox,
  zoomCropBox,
  type CropAspect,
  type CropBox,
  type CropCorner,
  type SourceSize,
} from './photo-crop';

/**
 * The half of the cropper that a canvas is not needed to think about.
 *
 * What these tests can prove is that the numbers agree with the rules written beside them: the frame
 * keeps the shape the page asked for and cannot escape the picture, the export is never bigger than
 * the crop, and the ladder of encodings is bounded and honest about running out. What they can never
 * prove is that a browser draws the picture or encodes a JPEG - that is the component, and the
 * component is proved by hand.
 *
 * Two shapes are exercised because two surfaces call this model: the student's square and the card
 * desk's 3:4 portrait. Most cases run against the square and say so in a comment; where a rule is
 * shape-blind (the hit test, the export size, the letterboxing) the same `it` covers both, and where
 * one shape makes a test meaningless the other one is where it bites - the corner handle is the
 * standing example, because at 1:1 `cropWidthForHeight` is the identity and a drag that reads the
 * height as a width still lands on the right answer by luck.
 *
 * Every expected number here is arithmetic you can do at the desk: a square frame is width x width
 * and a 3:4 frame is width x width x 4/3, the card's photo slot is 22 x 28 mm at 300 dpi, and the
 * ceilings are in `shared/src/uploads.ts`.
 */

/** The student's frame. Named `SQ` so a hundred call sites stay readable. */
const SQ = SQUARE_CROP_ASPECT;

/** The card desk's frame. */
const PT = PORTRAIT_CROP_ASPECT;

const ASPECTS: readonly [string, CropAspect][] = [
  ['a square', SQ],
  ['a 3:4 portrait', PT],
];

const SOURCE = source(1600, 1200);

function source(width: number, height: number): SourceSize {
  return { width, height };
}

/** A frame of the given shape, width by height - square unless told otherwise. */
function box(x: number, y: number, width: number, aspect: CropAspect = SQ): CropBox {
  return makeCropBox(x, y, width, aspect);
}

function expectClose(actual: number, expected: number): void {
  expect(actual).toBeCloseTo(expected, 6);
}

function corners(): CropCorner[] {
  return ['nw', 'ne', 'sw', 'se'];
}

describe('the shape of the frame', () => {
  it('derives the height from the width, so the aspect is not a field that can drift', () => {
    expect(cropHeight(600, SQ)).toBe(600); // one across, one down
    expect(cropHeight(600, PT)).toBe(800); // three across, four down
    expect(makeCropBox(10, 20, 300, SQ)).toEqual({ x: 10, y: 20, width: 300, height: 300 });
    expect(makeCropBox(10, 20, 300, PT)).toEqual({ x: 10, y: 20, width: 300, height: 400 });
  });

  it('reads the width back out of a height, because a pointer arrives as two numbers', () => {
    // The identity at 1:1, and the reason the student's square cannot catch a mistake the desk's
    // portrait does - see `the corner handles` for the case that only bites at 3:4.
    expect(cropWidthForHeight(800, SQ)).toBe(800);
    expect(cropWidthForHeight(800, PT)).toBe(600);
    expect(cropWidthForHeight(1200, PT)).toBe(900);
    expect(cropWidthForHeight(cropHeight(1383.75, PT), PT)).toBeCloseTo(1383.75, 9);
    expect(cropWidthForHeight(0, PT)).toBe(0);
  });

  it('tells a person the shape in the words the page shows them', () => {
    // The sentence under the frame promises that the frame keeps its shape while it is dragged, and
    // this is the only place that shape is written down - so the copy cannot disagree with the model.
    expect(describeCropAspect(SQ)).toBe('square');
    expect(describeCropAspect(PT)).toBe('3:4');
  });
});

describe('the largest frame of a given shape a picture can hold', () => {
  it('is the width of a tall shot at 1:1, centred in the height it leaves over', () => {
    // 900 wide, 1200 tall: min(900, 1200) = 900 across and down, so (1200 - 900) / 2 = 150 from the
    // top. A portrait snapshot keeps its whole width and loses a band at the crown and the chin.
    expect(initialCropBox(source(900, 1200), SQ)).toEqual(box(0, 150, 900));
  });

  it('is the width of a tall shot at 3:4 too, because a picture that shape wants is already taller', () => {
    // min(900, 1200 x 3/4 = 900) = 900 across, 1200 down - the frame is the whole photograph and
    // there is nothing to centre in either direction.
    expect(initialCropBox(source(900, 1200), PT)).toEqual(box(0, 0, 900, PT));
  });

  it('is the height of a landscape snapshot at 1:1, because the frame cannot be taller than the picture', () => {
    // 1600 wide, 1200 tall: min(1600, 1200) = 1200 across, the full 1200 down.
    // The window is (1600 - 1200) / 2 = 200 from the left - a landscape photo loses both sides.
    expect(initialCropBox(SOURCE, SQ)).toEqual(box(200, 0, 1200));
  });

  it('is a narrower slice of the same landscape at 3:4, because the shape demands more down', () => {
    // min(1600, 1200 x 3/4 = 900) = 900 across and the full 1200 down: (1600 - 900) / 2 = 350 from
    // the left. The desk throws away 700 px of width where the student throws away 400.
    expect(largestCropWidth(SOURCE, PT)).toBe(900);
    expect(initialCropBox(SOURCE, PT)).toEqual(box(350, 0, 900, PT));
  });

  it('fills a square picture from edge to edge at 1:1, with nothing to centre', () => {
    // 1000 x 1000: min(1000, 1000) = 1000, so the frame is the photograph.
    expect(initialCropBox(source(1000, 1000), SQ)).toEqual(box(0, 0, 1000));
  });

  it('still cuts both sides off a square picture at 3:4', () => {
    // min(1000, 1000 x 3/4 = 750) = 750 across, the full 1000 down, so 125 px from the left.
    expect(initialCropBox(source(1000, 1000), PT)).toEqual(box(125, 0, 750, PT));
  });

  it('reports no frame at all for a picture with no size', () => {
    for (const [, aspect] of ASPECTS) {
      expect(largestCropWidth(source(0, 0), aspect)).toBe(0);
      expect(largestCropWidth(source(-100, 200), aspect)).toBe(0);
    }
  });
});

describe('the frame cannot be taken outside the picture', () => {
  it('shrinks a frame wider than the picture can supply', () => {
    // 1:1 in 1600 x 1200 caps the side at 1200; 3:4 caps it at 900, and the request of 2000 comes
    // back as the biggest frame of that shape the photograph holds.
    const square = fitCropBox(box(0, 0, 2000), SOURCE, SQ)!;
    expect(square).toEqual({ x: 0, y: 0, width: 1200, height: 1200 });

    const portrait = fitCropBox(box(0, 0, 2000, PT), SOURCE, PT);
    expect(portrait).not.toBeNull();
    expect(portrait!.width).toBe(900);
    expect(portrait!.height).toBe(1200);
  });

  it('imposes the shape on a rectangle it was handed rather than tracking it', () => {
    // The frame's shape is re-derived from the width on every clamp, which is what makes it
    // impossible for a drag to leave the frame in a shape the page did not ask for. Both directions
    // are checked because the two surfaces share this one function.
    expect(fitCropBox({ x: 0, y: 0, width: 600, height: 600 }, SOURCE, PT)).toEqual(
      box(0, 0, 600, PT),
    );
    expect(fitCropBox({ x: 0, y: 0, width: 600, height: 800 }, SOURCE, SQ)).toEqual(box(0, 0, 600));
  });

  it('pulls a frame back when it hangs off the right or the bottom', () => {
    // A 600-wide frame in a 1600-wide picture ends at x = 1000, whatever its shape.
    expect(fitCropBox(box(1200, 0, 600), SOURCE, SQ)!.x).toBe(1000);
    expect(fitCropBox(box(1200, 0, 600, PT), SOURCE, PT)!.x).toBe(1000);

    // The last legal top depends on the height, and the height depends on the shape: 600 down leaves
    // 600 of room at 1:1, while 800 down leaves 400 at 3:4.
    expect(fitCropBox(box(0, 900, 600), SOURCE, SQ)!.y).toBe(600);
    expect(fitCropBox(box(0, 900, 600, PT), SOURCE, PT)!.y).toBe(400);
  });

  it('treats a negative position as the edge rather than as an error', () => {
    expect(fitCropBox(box(-500, -200, 600), SOURCE, SQ)).toEqual(box(0, 0, 600));
    expect(fitCropBox(box(-500, -200, 600, PT), SOURCE, PT)).toEqual(box(0, 0, 600, PT));
  });

  it('refuses a frame with no width, which is what a released pointer outside the canvas reports', () => {
    for (const [, aspect] of ASPECTS) {
      expect(fitCropBox(box(0, 0, 0, aspect), SOURCE, aspect)).toBeNull();
      expect(fitCropBox(box(0, 0, -600, aspect), SOURCE, aspect)).toBeNull();
      expect(fitCropBox(box(0, 0, Number.NaN, aspect), SOURCE, aspect)).toBeNull();
      expect(fitCropBox(box(0, 0, 600, aspect), source(0, 0), aspect)).toBeNull();
    }
  });

  it('stays the shape it was given through every clamp', () => {
    for (const [name, aspect] of ASPECTS) {
      const fitted = fitCropBox(box(1200, 900, 2000, aspect), SOURCE, aspect)!;
      expect(fitted.height, name).toBe(cropHeight(fitted.width, aspect));
    }
  });
});

describe('dragging the frame', () => {
  it('moves by exactly what the pointer moved', () => {
    expect(translateCropBox(box(350, 0, 900), 50, 20, source(1600, 1400), SQ)).toEqual(
      box(400, 20, 900),
    );
    expect(translateCropBox(box(350, 0, 900, PT), 50, 20, source(1600, 1400), PT)).toEqual(
      box(400, 20, 900, PT),
    );
  });

  it('stops at the edge and keeps the size it had', () => {
    // The whole point of a translate: a shove right must not quietly resize the student's framing,
    // and must not bend a 900 x 1200 portrait into a 900 x 900 square on the way past the wall.
    const square = translateCropBox(box(350, 0, 900), 500, 0, SOURCE, SQ)!;
    expect(square.x).toBe(700); // 1600 - 900
    expect(square.width).toBe(900);

    const portrait = translateCropBox(box(350, 0, 900, PT), 500, 0, SOURCE, PT)!;
    expect(portrait.x).toBe(700);
    expect(portrait).toEqual(box(700, 0, 900, PT));
  });

  it('survives a delta that is not a number', () => {
    expect(translateCropBox(box(350, 0, 900), Number.NaN, 0, SOURCE, SQ)!.x).toBe(350);
    expect(translateCropBox(box(350, 0, 900, PT), Number.NaN, 0, SOURCE, PT)).toEqual(
      box(350, 0, 900, PT),
    );
  });
});

describe('the corner handles', () => {
  it('hold the opposite corner still, whatever the corner pulled', () => {
    for (const [shape, aspect] of ASPECTS) {
      for (const corner of corners()) {
        const start = box(200, 200, 600, aspect);
        const anchor = {
          nw: { x: start.x + start.width, y: start.y + start.height },
          ne: { x: start.x, y: start.y + start.height },
          sw: { x: start.x + start.width, y: start.y },
          se: { x: start.x, y: start.y },
        }[corner]!;

        // Drags that stay inside the picture's own limit (1500 wide at 3:4 in 2000 x 2000) so
        // nothing is clamped away and the anchor is the only thing moving the frame.
        const grown = cornerCropBox(
          start,
          corner,
          { x: anchor.x + 400, y: anchor.y + 400 },
          source(2000, 2000),
          aspect,
        );
        const dragged = cornerCropBox(
          start,
          corner,
          { x: anchor.x - 100, y: anchor.y - 100 },
          source(2000, 2000),
          aspect,
        );

        for (const result of [grown, dragged]) {
          const where = `${shape} ${corner}`;
          expect(result.height, where).toBe(cropHeight(result.width, aspect));
          expect(result.x, where).toBeLessThanOrEqual(anchor.x + 1);
          if (corner === 'ne' || corner === 'se') expect(result.x, where).toBe(anchor.x);
          if (corner === 'nw' || corner === 'sw') {
            expect(result.x + result.width, where).toBe(anchor.x);
          }
        }
      }
    }
  });

  it('follows the pointer on the axis that asks for more, and stops short on the other', () => {
    // Every drag above moves x and y by the same number of pixels, and that is the one case where a
    // height compared as if it were a width still lands on the right answer. A 3000 x 2250 picture
    // holds a 2250 square, centred at 375 from the left, and a locked frame answers one number: the
    // longer ask sets the side, so the corner under the finger belongs to that axis only.
    const start = box(375, 0, 2250);

    const across = cornerCropBox(start, 'se', { x: 2040, y: 900 }, source(3000, 2250), SQ);
    expect(across.width).toBe(1665); // the 1665 px horizontal ask, the taller of the two
    expect(across.x + across.width).toBe(2040);
    expect(across.y + across.height).toBe(1665); // short of the finger's 900, because it is square

    const down = cornerCropBox(start, 'se', { x: 1200, y: 1800 }, source(3000, 2250), SQ);
    expect(down.width).toBe(1800);
    expect(down.y + down.height).toBe(1800);
    expect(down.x + down.width).toBe(2175);
  });

  it('lets the horizontal ask decide the frame at 3:4, and overshoots the finger downward', () => {
    // The same rule with a shape that is not the identity. A 3000 x 2000 picture holds a 1500 x 2000
    // portrait centred at 750, and a finger at (2040, 900) asks for 1290 across against 900 down -
    // which at 3:4 is 675 across - so the width wins and the frame's bottom lands at 1720, well
    // below the pointer. Compare the case above, where the vertical ask won instead: converting
    // before comparing is what decides which of the two axes is the louder one.
    const start = box(750, 0, 1500, PT);

    const across = cornerCropBox(start, 'se', { x: 2040, y: 900 }, source(3000, 2000), PT);
    expect(across.width).toBe(1290);
    expect(across.height).toBe(1720);
    expect(across.x + across.width).toBe(2040);
    expect(across.y + across.height).toBe(1720);

    // And with the vertical ask the louder of the two: 1800 down is 1350 across, so the frame's
    // right edge runs past the finger's x while its bottom meets the finger exactly.
    const down = cornerCropBox(start, 'se', { x: 1200, y: 1800 }, source(3000, 2000), PT);
    expect(down.width).toBe(1350);
    expect(down.y + down.height).toBe(1800);
    expect(down.x + down.width).toBe(2100);
  });

  it('reads a vertical pull as the width it asks for', () => {
    // A pointer that moves only down is still an ask about the frame's size, and the frame is one
    // number: 700 px of vertical span is a 700 px side at 1:1, and the 675 px side that 900 px of
    // span stands for at 3:4.
    expect(
      cornerCropBox(box(200, 200, 600), 'se', { x: 200, y: 900 }, source(2000, 2000), SQ),
    ).toEqual(box(200, 200, 700));
    expect(
      cornerCropBox(box(200, 200, 600, PT), 'se', { x: 200, y: 1100 }, source(2000, 2000), PT),
    ).toEqual(box(200, 200, 675, PT));
  });

  it('waits for both axes before it closes', () => {
    // One axis still out at the full width is a student asking for the full width.
    expect(
      cornerCropBox(box(0, 0, 1200), 'se', { x: 1200, y: 900 }, source(2000, 2000), SQ),
    ).toEqual(box(0, 0, 1200));

    // This is the case the 2026-11-19 fix was made for, and the one the square cannot catch: a
    // 600 x 800 portrait whose south-east corner is dragged straight left, to a point the frame
    // already covers in height. The horizontal ask is 300, the vertical ask is the 800 px the frame
    // already has, and 800 px of height *is* 600 px of width at 3:4 - so nothing moves. Compared raw
    // instead, the 800 reads as a request to widen the frame to 800 and the corner jumps out from
    // under the finger on a drag that asked for the opposite.
    const start = box(200, 200, 600, PT);
    expect(start.height).toBe(800);
    expect(
      cornerCropBox(start, 'se', { x: start.x + 300, y: start.y + start.height }, SOURCE, PT),
    ).toEqual(start);
  });

  it('opens the frame to the biggest window the picture holds when the pointer is flung far', () => {
    // 1600 x 1200 caps the side at 1200 at 1:1; the anchor (nw at 100,100) then leaves no room
    // below, so the frame is clamped to the picture and still reports the shape it started with.
    expect(cornerCropBox(box(100, 100, 600), 'se', { x: 1200, y: 1600 }, SOURCE, SQ)).toEqual(
      box(100, 0, 1200),
    );

    // At 3:4 the same flung pointer asks for more height than the picture has, so the 900 x 1200
    // portrait is clamped to the top edge in exactly the same way.
    expect(cornerCropBox(box(100, 100, 600, PT), 'se', { x: 1200, y: 1600 }, SOURCE, PT)).toEqual(
      box(100, 0, 900, PT),
    );
  });

  it('shrinks towards the anchor and never past nothing', () => {
    const start = box(200, 200, 600);
    // Pointer on the anchor itself: span is zero, so the frame is left alone rather than folded.
    expect(cornerCropBox(start, 'se', { x: 200, y: 200 }, source(2000, 2000), SQ)).toEqual(start);
    expect(cornerCropBox(start, 'se', { x: 100, y: 100 }, source(2000, 2000), SQ)).toEqual(start);

    const portrait = box(200, 200, 600, PT);
    expect(cornerCropBox(portrait, 'se', { x: 200, y: 200 }, source(2000, 2000), PT)).toEqual(
      portrait,
    );
    expect(cornerCropBox(portrait, 'se', { x: 100, y: 100 }, source(2000, 2000), PT)).toEqual(
      portrait,
    );
  });

  it('cannot be walked out of its shape by a sequence of drags', () => {
    for (const [name, aspect] of ASPECTS) {
      let current = initialCropBox(source(3000, 2000), aspect);
      for (const corner of [...corners(), ...corners()]) {
        current = cornerCropBox(
          current,
          corner,
          { x: current.x + 137, y: current.y + 91 },
          source(3000, 2000),
          aspect,
        );
        expect(current.height, `${name} after ${corner}`).toBeCloseTo(
          cropHeight(current.width, aspect),
          9,
        );
        expect(current.x).toBeGreaterThanOrEqual(0);
        expect(current.y).toBeGreaterThanOrEqual(0);
        expect(current.x + current.width).toBeLessThanOrEqual(3000);
        expect(current.y + current.height).toBeLessThanOrEqual(2000);
      }
    }
  });
});

describe('a click that lands on a handle', () => {
  // `cornerAt` reads the box it is given and nothing else, so this is where the two shapes meet: a
  // 3:4 frame has its south handles 800 px below its north ones, and a hit test written against the
  // square's geometry would miss them by two hundred pixels.
  const square = box(100, 200, 600); // 600 x 600, corners (100,200) (700,200) (100,800) (700,800)
  const portrait = box(100, 200, 600, PT); // 600 x 800, corners (100,200) (700,200) (100,1000) (700,1000)

  it('names the corner you touched', () => {
    expect(cornerAt(square, { x: 100, y: 200 }, 14)).toBe('nw');
    expect(cornerAt(square, { x: 700, y: 200 }, 14)).toBe('ne');
    expect(cornerAt(square, { x: 100, y: 800 }, 14)).toBe('sw');
    expect(cornerAt(square, { x: 700, y: 800 }, 14)).toBe('se');
  });

  it('names the corners of a portrait where a portrait puts them', () => {
    expect(cornerAt(portrait, { x: 100, y: 200 }, 14)).toBe('nw');
    expect(cornerAt(portrait, { x: 100, y: 1000 }, 14)).toBe('sw');
    expect(cornerAt(portrait, { x: 700, y: 1000 }, 14)).toBe('se');
    // The same point that is the south-east corner of the square is the middle of the frame's right
    // edge on the taller one, and belongs to the drag rather than to a handle.
    expect(cornerAt(portrait, { x: 700, y: 800 }, 14)).toBeNull();
  });

  it('reaches a little past the dot, because a thumb is not a stylus', () => {
    expect(cornerAt(square, { x: 710, y: 808 }, 14)).toBe('se');
    expect(cornerAt(square, { x: 720, y: 815 }, 14)).toBeNull();
    expect(cornerAt(portrait, { x: 710, y: 1008 }, 14)).toBe('se');
    expect(cornerAt(portrait, { x: 720, y: 1015 }, 14)).toBeNull();
  });

  it('gives the middle of the frame back to the drag, not to a handle', () => {
    expect(cornerAt(square, { x: 400, y: 500 }, 14)).toBeNull();
    expect(cornerAt(portrait, { x: 400, y: 600 }, 14)).toBeNull();
  });

  it('settles a tie on the same side every time', () => {
    // A frame smaller than the tolerance has all four corners inside one click. The answer must be
    // the first in the list rather than whichever the loop happened to reach, or the same click
    // would grab a different handle on a different-sized frame. On the frame's own horizontal
    // midline the two upper corners are exactly 2.062 px away from the point and tie.
    expect(cornerAt(box(0, 0, 4), { x: 2, y: 0.5 }, 14)).toBe('nw');

    const far = box(0, 0, 4000); // 4000 x 4000 - a square's south-east is (4000, 4000)
    expect(cornerAt(far, { x: 0, y: 0 }, 5)).toBe('nw');
    expect(cornerAt(far, { x: far.width, y: far.height }, 5)).toBe('se');
    expect(cornerAt(far, { x: far.width, y: 3000 }, 5)).toBeNull();

    const tall = box(0, 0, 4000, PT); // the same width, 5333.33 down
    expect(cornerAt(tall, { x: tall.width, y: 4000 }, 5)).toBeNull();
    expect(cornerAt(tall, { x: tall.width, y: tall.height }, 5)).toBe('se');
  });
});

describe('the keyboard, for a student who cannot drag', () => {
  it('steps by a tenth of the frame, in the picture’s own pixels', () => {
    expect(cropKeyStepPx(box(0, 0, 600))).toBe(60);
    expect(cropKeyStepPx(box(0, 0, 250))).toBe(25);
    // The width is the one number of the frame, so the step is the same whichever shape it belongs
    // to: 600 across is 800 down at 3:4, and the key still moves by 60.
    expect(cropKeyStepPx(box(0, 0, 600, PT))).toBe(60);
    // A frame that small has no tenth to speak of, and a step of zero is a key that does nothing.
    expect(cropKeyStepPx(box(0, 0, 0.4))).toBe(1);
  });

  it('grows about the centre, so the face stays in the window', () => {
    // 900 -> 990 on both sides, so 45 px on every side. The centre of both frames is (750, 550),
    // which is what keeps the face framed while the window opens.
    //
    // Within a fraction of a pixel rather than exactly: 900 x 1.1 is 990.0000000000001 in binary, and
    // a crop rectangle is allowed to carry that - `drawImage` samples sub-pixel source rectangles, and
    // snapping here would slide the face by half a pixel on every key press.
    const grown = zoomCropBox(box(300, 100, 900), 1.1, source(1600, 1400), SQ)!;
    expectClose(grown.x, 255);
    expectClose(grown.y, 55);
    expectClose(grown.width, 990);
    expectClose(grown.height, 990);
    expectClose(grown.x + grown.width / 2, 750);
    expectClose(grown.y + grown.height / 2, 550);
  });

  it('grows a portrait about its centre by the same rule', () => {
    // 900 x 1200 -> 990 x 1320: 45 px on the left and right, 60 on top and bottom, and the centre
    // stays at (750, 700) because the extra height is taken off both ends. In a 1600 x 1400 picture
    // there is exactly 80 px of room below the grown frame, so the clamp does not move it.
    const grown = zoomCropBox(box(300, 100, 900, PT), 1.1, source(1600, 1400), PT)!;
    expectClose(grown.x, 255);
    expectClose(grown.y, 40);
    expectClose(grown.width, 990);
    expectClose(grown.height, 1320);
    expectClose(grown.x + grown.width / 2, 750);
    expectClose(grown.y + grown.height / 2, 700);
  });

  it('shrinks back to the same centre it left', () => {
    const start = box(350, 0, 900); // 900 x 900 in a 1600 x 1200 picture, centred at (800, 450)
    const shrunk = zoomCropBox(start, 0.5, SOURCE, SQ)!; // 450 x 450

    expect(shrunk).toEqual(box(575, 225, 450));
    expect(shrunk.x + shrunk.width / 2).toBe(800);
    expect(shrunk.y + shrunk.height / 2).toBe(450);
  });

  it('cannot zoom past the biggest frame the picture holds', () => {
    // At 3:4 the ceiling is reachable from a centred frame and the test says so: 1.2 of 900 across
    // asks for 1080 x 1440 in a picture that holds 900 x 1200, so the width clamps to 900, the height
    // to the full 1200, and the top - which would have been -60 - clamps to the edge.
    expect(zoomCropBox(box(350, 0, 900, PT), 1.2, SOURCE, PT)).toEqual(box(260, 0, 900, PT));

    // At 1:1 the same 1.2 fits (1600 x 1200 holds a 1200 square), so the clamped case has to be
    // asked for explicitly rather than assumed.
    const fits = zoomCropBox(box(350, 0, 900), 1.1, SOURCE, SQ)!;
    expectClose(fits.x, 305);
    expectClose(fits.width, 990);
    expect(zoomCropBox(box(350, 0, 900), 1.5, SOURCE, SQ)).toEqual(box(125, 0, 1200));
  });

  it('stays the shape it was given through a sequence of key presses', () => {
    for (const [name, aspect] of ASPECTS) {
      let current = initialCropBox(source(3000, 2000), aspect);
      for (const factor of [1.1, 1.1, 0.9, 0.9, 1.5, 0.7]) {
        current = zoomCropBox(current, factor, source(3000, 2000), aspect)!;
        expect(current.height, `${name} at ${factor}`).toBeCloseTo(
          cropHeight(current.width, aspect),
          9,
        );
        expect(current.width).toBeGreaterThan(0);
        expect(current.x).toBeGreaterThanOrEqual(0);
        expect(current.y).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('refuses a factor that is not a size', () => {
    expect(zoomCropBox(box(0, 0, 600), 0, SOURCE, SQ)).toBeNull();
    expect(zoomCropBox(box(0, 0, 600), -2, SOURCE, SQ)).toBeNull();
    expect(zoomCropBox(box(0, 0, 600, PT), Number.NaN, SOURCE, PT)).toBeNull();
  });
});

describe('the export size', () => {
  // `outputSize` takes the rectangle it is handed and no aspect: whoever drew the rectangle decided
  // the shape, and the export's job is only to scale it without inventing pixels.
  it('scales a big crop down to the step’s longest edge', () => {
    // 3000 across and 3000 down, cap 1000: scale 1/3, so the export is 1000 x 1000.
    expect(outputSize(box(0, 0, 3000), 1000)).toEqual({ width: 1000, height: 1000 });

    // The same width at 3:4 is 3000 x 4000, where the longest edge is the height: scale 1/4, and the
    // first rung of the ladder exports the 750 x 1000 portrait the card was cut for.
    expect(outputSize(box(0, 0, 3000, PT), 1000)).toEqual({ width: 750, height: 1000 });
  });

  it('never invents pixels the camera did not take', () => {
    // 300 is under the 1000 cap, so the crop is exported at its own size. Upscaling would add
    // bytes and softness, and a 1000 px claim about a 300 px scan is a lie to the printer.
    expect(outputSize(box(0, 0, 300), 1000)).toEqual({ width: 300, height: 300 });
    expect(outputSize(box(0, 0, 300, PT), 1000)).toEqual({ width: 300, height: 400 });
  });

  it('rounds from one scale, so a frame that is not a whole pixel lands within a pixel', () => {
    for (const [name, aspect] of ASPECTS) {
      const crop = box(0, 0, 1001, aspect);
      const size = outputSize(crop, 1000);
      expect(Math.abs(size.height - cropHeight(size.width, aspect)), name).toBeLessThanOrEqual(1);
    }
  });

  it('is at least one pixel, and nowhere near the server’s pixel ceiling', () => {
    expect(outputSize(box(0, 0, 0.4), 1000)).toEqual({ width: 1, height: 1 });
    // The largest export the ladder can produce: 750 x 1000 = 750_000 pixels at 3:4 and a million at
    // 1:1, against the 20 million in shared/src/uploads.ts. The ceiling cannot be tripped by a crop,
    // which is the point.
    for (const [name, aspect] of ASPECTS) {
      const biggest = outputSize(box(0, 0, 100_000, aspect), CROP_LADDER[0]!.longestEdgePx);
      expect(biggest.width * biggest.height, name).toBeLessThan(20_000_000);
    }
  });
});

describe('the floor a card can actually be printed from', () => {
  it('sits at 300 dpi in the card’s own 22 mm photo width', () => {
    // 22 / 25.4 x 300 = 259.8. The height needs no second number: the frame's shape is locked, so
    // 260 across is 346.7 down at 3:4 and 260 down at 1:1.
    expect(MIN_PRINT_WIDTH_PX).toBe(260);
    expect(cropHeight(MIN_PRINT_WIDTH_PX, PT)).toBeCloseTo(346.7, 1);
    expect(cropHeight(MIN_PRINT_WIDTH_PX, SQ)).toBe(260);
  });

  it('is exactly 300 dpi at the desk and 236 dpi for the student, on purpose', () => {
    // The 22 mm measure, not the slot's taller 28 mm edge, is the one still in force. A 3:4 crop
    // fills the slot's width first, so 260 across really is 300 dpi there. A square is scaled to
    // cover the 28 mm edge instead, and the same 260 px is 260 / (28 / 25.4) = 235.9 dpi - softer,
    // and deliberately accepted rather than silently raised when the student's aspect changed.
    // See the 2026-11-20 entry in `docs/decisions.md`.
    expect(MIN_PRINT_WIDTH_PX / (22 / 25.4)).toBeCloseTo(300.18, 1);
    expect(MIN_PRINT_WIDTH_PX / (28 / 25.4)).toBeCloseTo(235.86, 1);
  });

  it('flags a crop that will print soft and accepts one that will not', () => {
    for (const [name, aspect] of ASPECTS) {
      expect(isBelowPrintFloor(box(0, 0, 600, aspect)), name).toBe(false);
      expect(isBelowPrintFloor(box(0, 0, 260, aspect)), name).toBe(false);
      expect(isBelowPrintFloor(box(0, 0, 259, aspect)), name).toBe(true);
      expect(isBelowPrintFloor(box(0, 0, 240, aspect)), name).toBe(true);
    }
  });

  it('warns rather than refuses a small scan, which is still better than no photograph', () => {
    // A 200 x 200 picture gives the student the whole photograph (200 across) and the desk a 150 x 200
    // portrait out of it. Both frames exist, both are below the floor, and both still upload.
    for (const [name, aspect] of ASPECTS) {
      const small = initialCropBox(source(200, 200), aspect);
      expect(fitCropBox(small, source(200, 200), aspect), name).not.toBeNull();
      expect(isBelowPrintFloor(small), name).toBe(true);
    }
    expect(initialCropBox(source(200, 200), SQ).width).toBe(200);
    expect(initialCropBox(source(200, 200), PT)).toEqual(box(25, 0, 150, PT));
    expect(inputRefusal(200_000, source(200, 200))).toBeNull();
  });
});

describe('the ladder of encodings', () => {
  it('accepts what already fits the contract, at the step that measured it', () => {
    expect(nextLadderStep(0, 300_000)).toEqual({ kind: 'accepted', step: CROP_LADDER[0] });
    expect(nextLadderStep(3, MAX_DOCUMENT_BYTES)).toEqual({
      kind: 'accepted',
      step: CROP_LADDER[3],
    });
  });

  it('walks down the steps when the bytes say so', () => {
    const heavy = MAX_DOCUMENT_BYTES + 1;
    expect(nextLadderStep(0, heavy)).toEqual({ kind: 'again', step: CROP_LADDER[1] });
    expect(nextLadderStep(2, heavy)).toEqual({ kind: 'again', step: CROP_LADDER[3] });
  });

  it('runs out, and says so instead of encoding forever', () => {
    expect(nextLadderStep(CROP_LADDER.length - 1, MAX_DOCUMENT_BYTES + 1)).toEqual({
      kind: 'exhausted',
    });
    expect(CROP_LADDER).toHaveLength(5);
  });

  it('only ever gets cheaper as it goes', () => {
    const qualities = CROP_LADDER.map((step) => step.quality);
    const edges = CROP_LADDER.map((step) => step.longestEdgePx);
    expect(qualities).toEqual([...qualities].sort((a, b) => b - a));
    expect(edges).toEqual([...edges].sort((a, b) => b - a));
  });
});

describe('what the browser will read off the student’s device', () => {
  it('takes a six megabyte phone photo that the upload contract itself would refuse', () => {
    // A 4000 x 3000 snapshot is 12 megapixels - under the server's 20 million - and 6 MB, over the
    // server's 5 MB. The crop and re-encode is what makes it lawful, so the file must get in first.
    const phone = source(4000, 3000);
    expect(12_000_000).toBeLessThan(20_000_000);
    expect(6 * 1024 * 1024).toBeGreaterThan(MAX_DOCUMENT_BYTES);
    expect(inputRefusal(6 * 1024 * 1024, phone)).toBeNull();
  });

  it('is generous on bytes and pixels, and both ceilings are inclusive', () => {
    expect(MAX_INPUT_BYTES).toBeGreaterThan(MAX_DOCUMENT_BYTES);
    expect(inputRefusal(MAX_INPUT_BYTES, source(4000, 3000))).toBeNull();
    expect(inputRefusal(MAX_INPUT_BYTES + 1, source(4000, 3000))).toContain('25 MB');
    expect(inputRefusal(8_000_000, source(10_000, 5_000))).toBeNull(); // exactly 50 MP
    expect(inputRefusal(8_000_000, source(10_000, 5_001))).toContain('10000 x 5001');
    expect(MAX_INPUT_PIXELS).toBe(50_000_000);
  });

  it('refuses a file too heavy to open, from the directory entry alone', () => {
    // The order the component has to work in: a video mistook for a photo is refused on the size
    // the picker reports, before any bytes are decoded. Same sentence as the full check, so the
    // student cannot tell which of the two caught them - and the ceiling is not stated twice.
    expect(inputByteRefusal(MAX_INPUT_BYTES)).toBeNull();
    expect(inputByteRefusal(300 * 1024 * 1024)).toContain('25 MB');
    expect(inputByteRefusal(300 * 1024 * 1024)).toBe(inputRefusal(300 * 1024 * 1024, source(0, 0)));
  });

  it('names the reason a file cannot be opened at all', () => {
    // Aspect-free on purpose: a picture with no pixels has no frame in any shape, and the sentence
    // the student reads does not depend on which page they are on.
    expect(inputRefusal(100_000, source(0, 0))).toBe(
      'The photograph has no size to crop. Choose another file.',
    );
    expect(inputRefusal(100_000, source(0, 1200))).toBe(
      'The photograph has no size to crop. Choose another file.',
    );
  });

  it('never mentions a limit the student can act on less than the file in front of them', () => {
    const message = inputRefusal(30 * 1024 * 1024, source(4000, 3000))!;
    expect(message).toContain('Take it again');
  });
});

describe('the pointer, the drawn picture, and the overlay', () => {
  const layout = imageLayout(source(1200, 1600), { width: 600, height: 600 });

  it('contain-fits the picture into the frame it is given', () => {
    // min(600/1200 = 0.5, 600/1600 = 0.375) = 0.375, so 450 x 600 centred in 600 wide.
    expect(layout).toEqual({ x: 75, y: 0, width: 450, height: 600 });
  });

  it('draws nothing when either number is not a size', () => {
    expect(imageLayout(source(0, 100), { width: 600, height: 600 })).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    });
    expect(imageLayout(source(1200, 1600), { width: 0, height: 600 })).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    });
  });

  it('maps a touch on the drawn picture back to the picture’s own pixels', () => {
    const rect = { left: 75, top: 0, width: 450, height: 600 };
    expect(toSourcePoint(rect, source(1200, 1600), 300, 300)).toEqual({ x: 600, y: 800 });
    expect(toSourcePoint(rect, source(1200, 1600), 75, 0)).toEqual({ x: 0, y: 0 });
  });

  it('clamps a pointer that left the canvas mid-drag', () => {
    const rect = { left: 75, top: 0, width: 450, height: 600 };
    expect(toSourcePoint(rect, source(1200, 1600), 2000, -400)).toEqual({ x: 1200, y: 0 });
    expect(
      toSourcePoint({ left: 0, top: 0, width: 0, height: 0 }, source(1200, 1600), 10, 10),
    ).toEqual({ x: 0, y: 0 });
  });

  it('puts the frame where the picture is, not where the canvas is', () => {
    // scale 450/1200 = 0.375, plus the 75 px of letterboxing on the left. The width of the drawn
    // picture is the only factor, so a taller frame is scaled down the same way and keeps its shape
    // on screen - 600 x 600 becomes 225 x 225, 600 x 800 becomes 225 x 300.
    expect(displayBox(box(300, 400, 600), source(1200, 1600), layout)).toEqual({
      x: 187.5,
      y: 150,
      width: 225,
      height: 225,
    });
    expect(displayBox(box(300, 400, 600, PT), source(1200, 1600), layout)).toEqual({
      x: 187.5,
      y: 150,
      width: 225,
      height: 300,
    });
    expect(displayBox(box(0, 0, 100), source(0, 0), layout)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    });
  });
});

describe('what this module is allowed to know about', () => {
  const own = readFileSync(new URL('./photo-crop.ts', import.meta.url), 'utf8');
  // Comments stripped first, because the prose of this file is deliberately about the canvas it
  // refuses to touch - and a test that matched its own documentation would pass either way.
  const code = own.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('is arithmetic, not a canvas', () => {
    // The reason the rules can be tested at all: nothing here needs a browser, so every number above
    // is one a test can argue with instead of a click that has to be watched.
    for (const forbidden of [
      'CanvasRenderingContext2D',
      'createImageBitmap',
      'toBlob',
      'document.',
      'window.',
      'getElementById',
    ]) {
      expect(code).not.toContain(forbidden);
    }
  });

  it('imports nothing but the upload contract it is measuring against', () => {
    expect(code).toContain("from '@rh-sti/shared'");
    expect(code).not.toContain('react');
    expect(code.match(/^import /gm)).toHaveLength(1);
  });

  it('holds the two shapes in constants, and hard-codes neither in the arithmetic', () => {
    // Both surfaces' frames come from one of these two constants, and every function that needs a
    // shape reads `aspect.width` / `aspect.height`. A ratio typed into a function body would give one
    // surface a third, undocumented shape while still passing every test written against the wrong one.
    expect(code).toContain('SQUARE_CROP_ASPECT: CropAspect');
    expect(code).toContain('PORTRAIT_CROP_ASPECT: CropAspect');
    expect(code.match(/width: 3, height: 4/gu)).toHaveLength(1);
    expect(code.match(/width: 1, height: 1/gu)).toHaveLength(1);

    for (const forbidden of ['* 4 / 3', '* 3 / 4', '/ 4 * 3', '/ 3 * 4']) {
      expect(code).not.toContain(forbidden);
    }
    expect(code).toContain('aspect.height');
    expect(code).toContain('aspect.width');
  });
});
