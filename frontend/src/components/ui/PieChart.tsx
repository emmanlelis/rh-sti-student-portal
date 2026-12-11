import type { ReactNode } from 'react';

import { slicesOf, totalOf, type PieDatum } from '../../features/dashboard/pie-slices';

/**
 * A pie drawn from the counts it is handed: no chart library, no canvas, one `<svg>`.
 *
 * The legend is not decoration next to the drawing. A wedge tells a reader that something is the
 * biggest slice; only the legend tells them it is 37 students, and it is the reason a colour-blind
 * one and a printed-in-greyscale one get the same answer. So every row carries its label, its
 * number and its share, and the circle is the shape of that same table rather than a rival of it.
 *
 * Zeros stay in the legend and leave the circle. A panel for a school that has cut no cards should
 * read "Pending print 0" beside an empty ring, because the number is the news and the ring only
 * shows where the numbers sit.
 */

const CENTER = 50;
const RADIUS = 45;

/** Distinguishable in greyscale and in any of the repo's two accessible palettes. */
const PALETTE = ['#2f6690', '#a15c07', '#1c7a4a', '#a92c2c', '#5a6774', '#235274'];

/** Degrees clockwise from the top, which is where a reader starts on a circle. */
function pointAt(degrees: number): { x: number; y: number } {
  const radians = (degrees * Math.PI) / 180;
  return {
    x: CENTER + RADIUS * Math.sin(radians),
    y: CENTER - RADIUS * Math.cos(radians),
  };
}

function wedge(startDeg: number, endDeg: number): string {
  const start = pointAt(startDeg);
  const end = pointAt(endDeg);
  const largeArc = endDeg - startDeg > 180 ? 1 : 0;
  return [
    `M ${CENTER} ${CENTER}`,
    `L ${start.x.toFixed(3)} ${start.y.toFixed(3)}`,
    `A ${RADIUS} ${RADIUS} 0 ${largeArc} 1 ${end.x.toFixed(3)} ${end.y.toFixed(3)}`,
    'Z',
  ].join(' ');
}

export type PieChartProps = {
  /** Every bucket the panel has, zero included: the legend prints all of them, the circle draws some. */
  data: readonly PieDatum[];
  /** What the circle is about, for the reader who never sees it. */
  caption: string;
  /** The counts the pie cannot place, said in words rather than drawn. */
  footnote?: string;
};

export function PieChart({ data, caption, footnote }: PieChartProps): ReactNode {
  const slices = slicesOf(data);
  const total = totalOf(data);
  // A swatch has to be the colour of the wedge it names, and zeros leave the circle, so the legend
  // reads its colour off the slice list rather than counting rows of its own.
  const colorOf = new Map(
    slices.map((slice, index) => [slice.label, PALETTE[index % PALETTE.length]]),
  );

  return (
    <div>
      <div className="flex items-start gap-4">
        <svg
          viewBox="0 0 100 100"
          role="img"
          aria-label={caption}
          className="size-28 shrink-0 sm:size-32"
        >
          {slices.length === 0 ? (
            <circle
              cx={CENTER}
              cy={CENTER}
              r={RADIUS}
              fill="none"
              stroke="var(--color-hairline)"
              strokeWidth="2"
              strokeDasharray="4 4"
            />
          ) : slices.length === 1 ? (
            // One bucket owns the whole circle, and an arc between two identical points draws
            // nothing at all. The full disc is the same answer, spelled the way SVG accepts it.
            <circle cx={CENTER} cy={CENTER} r={RADIUS} fill={PALETTE[0]} />
          ) : (
            slices.map((slice) => (
              <path
                key={slice.label}
                d={wedge(slice.startDeg, slice.endDeg)}
                fill={colorOf.get(slice.label)}
                stroke="var(--color-surface)"
                strokeWidth="0.75"
              />
            ))
          )}
        </svg>

        <ul className="min-w-0 flex-1 space-y-1">
          {data.map((datum) => (
            <li key={datum.label} className="flex items-center gap-2 text-sm">
              <span
                aria-hidden
                className="size-2.5 shrink-0 rounded-[2px]"
                style={{
                  backgroundColor: colorOf.get(datum.label) ?? 'var(--color-hairline)',
                }}
              />
              <span className="truncate text-ink">{datum.label}</span>
              <span className="ml-auto font-semibold tabular-nums text-ink">{datum.value}</span>
              <span className="w-11 text-right tabular-nums text-ink-muted">
                {total === 0 ? 0 : Math.round((datum.value / total) * 100)}%
              </span>
            </li>
          ))}
        </ul>
      </div>

      {footnote ? <p className="mt-3 text-xs text-ink-muted">{footnote}</p> : null}
    </div>
  );
}
