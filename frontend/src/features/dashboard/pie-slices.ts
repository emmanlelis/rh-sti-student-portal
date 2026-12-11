/**
 * The arithmetic a pie needs, kept apart from the SVG that draws it.
 *
 * A pie is only ever two things: how much of the circle each part owns, and where its wedge starts
 * and ends. Angles are measured in degrees **clockwise from the top**, because that is where a
 * reader's eye starts on a circle and where a clock face already is; the component turns them into
 * coordinates.
 *
 * A zero is not a wedge. Dropping it here rather than drawing a collapsed path keeps the renderer
 * honest and lets the legend still print the label with its `0`, which is the part the reader is
 * actually asking about.
 */

export type PieDatum = { readonly label: string; readonly value: number };

export type PieSlice = {
  readonly label: string;
  readonly value: number;
  readonly startDeg: number;
  readonly endDeg: number;
  /** The same number the wedge's angle encodes, for a legend that says it outright. */
  readonly share: number;
};

/** Everything counted, including the zeros that draw no wedge. */
export function totalOf(data: readonly PieDatum[]): number {
  return data.reduce((sum, datum) => sum + (datum.value > 0 ? datum.value : 0), 0);
}

export function slicesOf(data: readonly PieDatum[]): PieSlice[] {
  const drawn = data.filter((datum) => datum.value > 0);
  const total = drawn.reduce((sum, datum) => sum + datum.value, 0);
  if (total === 0) return [];

  let swept = 0;
  return drawn.map((datum, index) => {
    const startDeg = swept;
    const share = datum.value / total;
    swept += share * 360;
    return {
      label: datum.label,
      value: datum.value,
      startDeg,
      // The last wedge closes on the top of the circle exactly. Summing float ratios drifts on the
      // shapes a status pie does not warn you about - eleven tied buckets overshoot to
      // 360.00000000000006 and five tied buckets beside a double stop at 359.99999999999994 - which
      // reads as a hairline of background, or as a wedge laid over the first one.
      endDeg: index === drawn.length - 1 ? 360 : swept,
      share,
    };
  });
}
