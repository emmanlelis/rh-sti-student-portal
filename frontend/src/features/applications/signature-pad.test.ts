import { describe, expect, it } from 'vitest';

import {
  PAD_MIN_INK_PX,
  PAD_SIZE,
  backingBounds,
  backingSize,
  curveSegments,
  hasSignatureInk,
  inkBounds,
  strokeLength,
  toPadPoint,
  totalInkLength,
  type PadPoint,
  type PadStrokes,
} from './signature-pad';

/**
 * The half of the signature pad that a canvas is not needed to think about.
 *
 * What these tests can prove is that the numbers agree with the rules written down beside them:
 * where a touch lands, how much travel makes a signature, and what rectangle of pixels leaves the
 * browser. What they can never prove is that a browser draws the curves - that is the component,
 * and the component is proved by the hand.
 */

const RECT = { left: 100, top: 50, width: 300, height: 100 };

function line(from: PadPoint, to: PadPoint): PadPoint[] {
  return [from, to];
}

function point(x: number, y: number): PadPoint {
  return { x, y };
}

const ONE_STROKE: PadStrokes = [[point(0, 0), point(100, 0)]];

describe('where a touch lands', () => {
  it('maps a rendered box onto the pad, whatever size the grid gave it', () => {
    // Half the pad's width on screen, so a quarter of the way in is a quarter of 600.
    expect(toPadPoint(RECT, 175, 50)).toEqual({ x: 150, y: 0 });
    expect(toPadPoint(RECT, 100, 150)).toEqual({ x: 0, y: 200 });
  });

  it('is the identity when the box is already the pad', () => {
    const full = { left: 0, top: 0, width: PAD_SIZE.width, height: PAD_SIZE.height };

    // Close enough, because dividing by 600 and multiplying by 600 is not free in floating point.
    expect(toPadPoint(full, 42, 17).x).toBeCloseTo(42, 10);
    expect(toPadPoint(full, 42, 17).y).toBeCloseTo(17, 10);
  });

  it('keeps a pointer that slid off the canvas inside the drawing box', () => {
    // A stroke that leaves the element still reports coordinates, and a negative one would push
    // the export beyond the pad and crop the signature that survives.
    expect(toPadPoint(RECT, 90, 160)).toEqual({ x: 0, y: 200 });
    expect(toPadPoint(RECT, 420, 40)).toEqual({ x: 600, y: 0 });
  });

  it('has an answer for a box the browser has not laid out yet', () => {
    expect(toPadPoint({ left: 0, top: 0, width: 0, height: 0 }, 12, 34)).toEqual({ x: 0, y: 0 });
  });
});

describe('how much of a mark this is', () => {
  it('measures travel, not points', () => {
    expect(strokeLength(line(point(0, 0), point(3, 4)))).toBe(5);
    expect(strokeLength([point(0, 0), point(10, 0), point(10, 10)])).toBe(20);
  });

  it('calls a tap nothing at all', () => {
    expect(strokeLength([point(30, 40)])).toBe(0);
    expect(strokeLength([])).toBe(0);
  });

  it('adds the strokes up, because a signature is usually more than one pen-down', () => {
    expect(totalInkLength(ONE_STROKE)).toBe(100);
    expect(totalInkLength([ONE_STROKE[0]!, line(point(0, 0), point(20, 0))])).toBe(120);
  });

  it('refuses to call a short scribble a signature', () => {
    expect(hasSignatureInk([])).toBe(false);
    expect(hasSignatureInk([[point(50, 50)]])).toBe(false);
    expect(hasSignatureInk(ONE_STROKE)).toBe(false);

    // The exact floor, and one pixel past it: a student who drew this much is not told to draw
    // again for want of a rounding error.
    expect(hasSignatureInk([line(point(0, 0), point(PAD_MIN_INK_PX, 0))])).toBe(true);
    expect(hasSignatureInk([line(point(0, 0), point(PAD_MIN_INK_PX - 1, 0))])).toBe(false);
  });
});

describe('the curves a stroke is drawn with', () => {
  it('draws nothing for fewer than two points', () => {
    expect(curveSegments([])).toEqual([]);
    expect(curveSegments([point(1, 1)])).toEqual([]);
  });

  it('makes a straight line out of two points', () => {
    // A quadratic whose control is its endpoint does not bend, which is the whole point here.
    expect(curveSegments(line(point(0, 0), point(10, 4)))).toEqual([
      { from: point(0, 0), control: point(10, 4), end: point(10, 4) },
    ]);
  });

  it('leans on the recorded points and passes through the midpoints', () => {
    const segments = curveSegments([point(0, 0), point(10, 0), point(20, 10)]);

    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ from: point(0, 0), control: point(10, 0), end: point(15, 5) });
    expect(segments[1]).toEqual({ from: point(15, 5), control: point(20, 10), end: point(20, 10) });
  });

  it('leaves no gap between one segment and the next', () => {
    const segments = curveSegments([
      point(0, 0),
      point(5, 8),
      point(12, 3),
      point(20, 9),
      point(31, 1),
    ]);

    // One segment per turn, plus the run into the last point.
    expect(segments).toHaveLength(4);
    for (let index = 1; index < segments.length; index++) {
      expect(segments[index]!.from).toEqual(segments[index - 1]!.end);
    }
    expect(segments[0]!.from).toEqual(point(0, 0));
    expect(segments.at(-1)!.end).toEqual(point(31, 1));
  });
});

describe('what gets exported', () => {
  it('has no answer when the pad is blank', () => {
    // Null is the refusal: a blank PNG is an image the server accepts, and the student only
    // finds out on the card.
    expect(inkBounds([])).toBeNull();
    expect(inkBounds([[], []])).toBeNull();
  });

  it('wraps the ink in a margin instead of sending the whole pad', () => {
    const bounds = inkBounds([[point(100, 50), point(200, 120)]]);

    // Eight pixels of air plus half the pen, which is ink the recorded points do not report.
    expect(bounds).toEqual({ x: 90.5, y: 40.5, width: 119, height: 89 });
    expect(bounds!.width).toBeLessThan(PAD_SIZE.width);
  });

  it('cannot be pushed outside the pad by a stroke against an edge', () => {
    const bounds = inkBounds([[point(0, 0), point(PAD_SIZE.width, PAD_SIZE.height)]]);
    expect(bounds).toEqual({ x: 0, y: 0, width: PAD_SIZE.width, height: PAD_SIZE.height });
  });

  it('turns pad pixels into backing-store pixels without shaving the ink', () => {
    const box = { x: 10.4, y: 5.2, width: 100.1, height: 50.3 };

    // Left and top round in, right and bottom round out: a fractional ratio must cost a hair of
    // background, never a hair of signature.
    expect(backingBounds(box, 2, 1200, 400)).toEqual({ x: 20, y: 10, width: 201, height: 101 });
    expect(backingBounds(box, 1, 600, 200)).toEqual({ x: 10, y: 5, width: 101, height: 51 });
  });

  it('stays inside the canvas it is cropping', () => {
    const whole = { x: 0, y: 0, width: PAD_SIZE.width, height: PAD_SIZE.height };
    expect(backingBounds(whole, 2, 1200, 400)).toEqual({ x: 0, y: 0, width: 1200, height: 400 });
    expect(backingBounds(whole, 2, 900, 300)).toEqual({ x: 0, y: 0, width: 900, height: 300 });
  });

  it('sizes the canvas for the device, and for a browser that reports nothing', () => {
    expect(backingSize(1)).toEqual({ width: 600, height: 200 });
    expect(backingSize(2)).toEqual({ width: 1200, height: 400 });
    expect(backingSize(1.5)).toEqual({ width: 900, height: 300 });
    expect(backingSize(0)).toEqual({ width: 600, height: 200 });
    expect(backingSize(Number.NaN)).toEqual({ width: 600, height: 200 });
  });

  it('exports something the shared ceilings cannot object to', () => {
    // The worst case is the full pad at the highest ratio any common screen offers.
    const worst = backingSize(3);
    expect(worst.width * worst.height).toBeLessThan(20_000_000);
  });
});
