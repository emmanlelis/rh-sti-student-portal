import { describe, expect, it } from 'vitest';

import { slicesOf, totalOf } from './pie-slices';

/**
 * The angles a wedge is made of, tested as arithmetic.
 *
 * There is no browser runner in this project, so the geometry is only trustworthy if the numbers
 * behind it are pinned here: which buckets get drawn, in whose order, and whether the wedges
 * actually fill the circle. The renderer cannot fix a wrong sweep, and a gap of a degree between the
 * last slice and the first is a visible hairline of background on a screen nobody tests.
 */

function boundaries(data: { readonly label: string; readonly value: number }[]): string {
  return slicesOf(data)
    .map((slice) => `${slice.label} ${slice.startDeg}-${slice.endDeg}`)
    .join(' | ');
}

describe('totalOf', () => {
  it('is zero for nothing at all', () => {
    expect(totalOf([])).toBe(0);
  });

  it('adds the buckets that have students in them', () => {
    expect(
      totalOf([
        { label: 'Grade 11', value: 4 },
        { label: 'Grade 12', value: 2 },
      ]),
    ).toBe(6);
  });

  it('counts a zero as the nothing it is', () => {
    // The panels hand over their whole vocabulary, zeros included, so an unregistered status has to
    // leave the denominator alone rather than dilute every share beside it.
    expect(
      totalOf([
        { label: 'Pending', value: 3 },
        { label: 'Rejected', value: 0 },
      ]),
    ).toBe(3);
  });

  it('refuses to count a value below zero', () => {
    // Not something the API sends; something a subtraction bug upstream would. A negative bucket
    // would otherwise shrink the total and hand every honest slice a bigger share than it earned.
    expect(
      totalOf([
        { label: 'Pending', value: 3 },
        { label: 'Broken', value: -9 },
      ]),
    ).toBe(3);
  });
});

describe('slicesOf', () => {
  it('draws nothing when nothing has been counted', () => {
    expect(slicesOf([])).toEqual([]);
    expect(slicesOf([{ label: 'Pending', value: 0 }])).toEqual([]);
  });

  it('leaves the empty buckets out of the circle', () => {
    // Two of the four statuses are named in the legend and absent here: a collapsed wedge is not a
    // quieter version of a slice, it is a rendering artefact.
    const slices = slicesOf([
      { label: 'Pending', value: 0 },
      { label: 'Verified', value: 5 },
      { label: 'Rejected', value: 0 },
      { label: 'Disabled', value: 5 },
    ]);

    expect(slices.map((slice) => slice.label)).toEqual(['Verified', 'Disabled']);
  });

  it('hands the whole circle to a single bucket', () => {
    expect(boundaries([{ label: 'Grade 12', value: 7 }])).toBe('Grade 12 0-360');
  });

  it('splits the circle by share, from the top and clockwise', () => {
    // Three to one, so 270 degrees and 90. The order of the answer is the caller's order, which is
    // why the panels hand over the shared vocabulary rather than a sorted copy.
    expect(
      boundaries([
        { label: 'Academic', value: 3 },
        { label: 'TechPro', value: 1 },
      ]),
    ).toBe('Academic 0-270 | TechPro 270-360');
  });

  it('closes the circle on the top for a split whose ratios drift', () => {
    // Five tied buckets beside one double sweep to 359.99999999999994, and eleven tied buckets
    // overshoot to 360.00000000000006 - a hairline of background, or a wedge laid over the first
    // one. Sevenths and elevenths do not add back to a whole circle, so the last wedge is pinned.
    const shapes = [
      [1, 1, 1, 1, 1, 2],
      Array.from({ length: 11 }, () => 1),
      Array.from({ length: 13 }, () => 1),
    ];

    for (const shape of shapes) {
      const slices = slicesOf(shape.map((value, index) => ({ label: `b${index}`, value })));
      expect(slices.at(-1)?.endDeg).toBe(360);
      for (const slice of slices) expect(slice.endDeg).toBeLessThanOrEqual(360);
    }
  });

  it('measures each wedge by its own share', () => {
    // Thirds are the split where the drift above happens to be invisible: 1/3 of 360 rounds
    // straight to 120. What this pins is that a wedge spans its share and starts where the
    // previous one stopped, so the circle is covered once and not twice.
    const slices = slicesOf([
      { label: 'a', value: 1 },
      { label: 'b', value: 2 },
      { label: 'c', value: 4 },
    ]);

    expect(slices[0]?.startDeg).toBe(0);
    expect(slices.map((slice) => slice.share)).toEqual([1 / 7, 2 / 7, 4 / 7]);
    for (const slice of slices.slice(0, -1)) {
      expect(slice.endDeg - slice.startDeg).toBeCloseTo(slice.share * 360);
    }
    expect(slices.reduce((sum, slice) => sum + slice.share, 0)).toBeCloseTo(1);
  });

  it('keeps the value beside the wedge that carries it', () => {
    // The legend prints the number, not the angle, so a slice that lost its value would print a
    // percentage for a bucket nobody can name a count for.
    expect(slicesOf([{ label: 'Pending print', value: 2 }])[0]).toMatchObject({
      label: 'Pending print',
      value: 2,
      share: 1,
    });
  });
});
