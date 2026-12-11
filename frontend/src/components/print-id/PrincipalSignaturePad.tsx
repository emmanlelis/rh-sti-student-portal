import { useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';

import type { PrincipalSignature, SignaturePoint } from '@rh-sti/shared';

import {
  appendStroke,
  dropLastStroke,
  isDrawableStroke,
  signaturePathData,
  signatureViewBox,
  unitPointFromDrag,
} from '../../features/print-id/card-back-desk';
import {
  PRINCIPAL_SIGNATURE_INK_MM,
  PRINCIPAL_SIGNATURE_PEN_MM,
} from '../../features/print-id/print-layout';

/**
 * A signature drawn on the print desk instead of photographed - the Principal's, or the Officer in
 * Charge's, whichever hand the panel beside it asks for.
 *
 * The student signs their application in `SignaturePad`, which turns the drawing into a PNG and sends
 * it through the upload route. This one does the opposite and the same thing at once: it keeps the
 * strokes as strokes - a list of points that are fractions of the pad - and hands them over as the
 * data the card's own column holds. Nothing is rasterised anywhere, so the writing on the printed card
 * is the writing the desk made, at whatever resolution the printer has rather than whatever the pad
 * happened to be when the button was pressed.
 *
 * The pad is the printed box. It is 30mm by 5.5mm because that is the ink's measure on the card, and
 * it is drawn with `signaturePathData` and `signatureViewBox` - the two functions the card itself
 * renders with - because a second copy of the geometry is a second answer to what the signature looks
 * like, and this one would be the answer the desk approved on screen while the card printed the other.
 * The aspect ratio is carried in a CSS `aspect-ratio` rather than in fixed pixels for the same reason:
 * a pad stretched wider than the box it stands for stores fractions that print a flattened hand.
 *
 * The strokes live here, not in the page. The desk signs, undoes, signs again, and none of it touches
 * the card until the button below is pressed - which is the same promise the student's pad makes, and
 * the reason a wiped pad cannot accidentally leave a card unsigned.
 */

/** The ruled line a signature is written along, in the pad's own millimetres. */
const BASELINE_MM = PRINCIPAL_SIGNATURE_INK_MM.height - 1.1;

export function PrincipalSignaturePad({
  /** What the card this pad belongs to already stores. The pad starts there and never reaches further. */
  initialInk,
  /** Whether the card has ink on it now, which decides what the button below the pad is called. */
  hasStoredInk,
  /** The desk pressed the button: these strokes are the card's signature from now until it is saved. */
  onApply,
  disabled = false,
  /** Whose hand the pad asks for. Two people sign this card's back, and the box is the same shape. */
  whose = 'the Principal’s',
  id,
}: {
  readonly initialInk: PrincipalSignature;
  readonly hasStoredInk: boolean;
  readonly onApply: (ink: PrincipalSignature) => void;
  readonly disabled?: boolean;
  readonly whose?: string;
  readonly id: string;
}): ReactNode {
  const svgRef = useRef<SVGSVGElement | null>(null);
  // The stroke in progress is a ref, not state: pointer moves arrive faster than React commits, and
  // an updater that appended to state would run twice under StrictMode and leave a doubled line.
  const strokeRef = useRef<SignaturePoint[]>([]);
  const pointerRef = useRef<number | null>(null);

  const [ink, setInk] = useState<PrincipalSignature>(initialInk);
  const [live, setLive] = useState<readonly SignaturePoint[]>([]);

  const drawn: PrincipalSignature = live.length > 0 ? [...ink, live] : ink;

  function pointOf(event: ReactPointerEvent<SVGSVGElement>): SignaturePoint | null {
    const pad = svgRef.current;
    if (!pad) return null;

    return unitPointFromDrag(pad.getBoundingClientRect(), {
      clientX: event.clientX,
      clientY: event.clientY,
    });
  }

  function start(event: ReactPointerEvent<SVGSVGElement>): void {
    if (disabled || pointerRef.current !== null) return;

    const point = pointOf(event);
    if (!point) return;

    // Held for the whole gesture: a stroke that wanders off the pad still ends here, and a second
    // finger cannot start a second line the pad would have to guess an order for.
    event.currentTarget.setPointerCapture(event.pointerId);
    pointerRef.current = event.pointerId;

    strokeRef.current = [point];
    setLive([point]);
  }

  function extend(event: ReactPointerEvent<SVGSVGElement>): void {
    if (pointerRef.current !== event.pointerId) return;

    const point = pointOf(event);
    if (!point) return;

    const last = strokeRef.current.at(-1);
    // A pointer resting on one spot still fires moves, and a repeated point is a stroke that grows
    // for no reason and costs the card a byte budget it needs for the next flourish.
    if (last && last.x === point.x && last.y === point.y) return;

    strokeRef.current = [...strokeRef.current, point];
    setLive(strokeRef.current);
  }

  function finish(event: ReactPointerEvent<SVGSVGElement>): void {
    if (pointerRef.current !== event.pointerId) return;

    const pad = svgRef.current;
    // Guarded rather than called blind: a cancelled touch has usually released its capture before this
    // runs, and a throw here would strand the stroke in the ref with nothing committed.
    if (pad?.hasPointerCapture(event.pointerId)) pad.releasePointerCapture(event.pointerId);
    pointerRef.current = null;

    const stroke = strokeRef.current;
    strokeRef.current = [];
    setLive([]);

    if (isDrawableStroke(stroke)) setInk((current) => appendStroke(current, stroke));
  }

  function abandon(): void {
    // Dropping the id is enough - capture goes with the pointer, and the browser releases it when the
    // finger lifts - so an Undo mid-stroke cannot strand a handle.
    pointerRef.current = null;
    strokeRef.current = [];
    setLive([]);
  }

  function undo(): void {
    abandon();
    setInk((current) => dropLastStroke(current));
  }

  function clear(): void {
    abandon();
    setInk([]);
  }

  function apply(): void {
    abandon();
    onApply(ink);
  }

  return (
    <div className="flex flex-col gap-2">
      <svg
        ref={svgRef}
        id={`${id}-pad`}
        viewBox={signatureViewBox()}
        // Stretched to the element rather than letterboxed inside it, because the pointer model measures
        // the element: with `meet`, a box a hair off the 60:11 ratio would leave a margin the strokes
        // know nothing about, and the pad would store the point beside the one the desk touched.
        preserveAspectRatio="none"
        onPointerDown={start}
        onPointerMove={extend}
        onPointerUp={finish}
        onPointerCancel={finish}
        role="img"
        aria-label={`Pad for drawing ${whose} signature`}
        className={`w-full touch-none select-none rounded-md border border-hairline bg-white ${
          disabled ? 'pointer-events-none opacity-60' : 'cursor-crosshair'
        }`}
        style={{
          aspectRatio: `${PRINCIPAL_SIGNATURE_INK_MM.width} / ${PRINCIPAL_SIGNATURE_INK_MM.height}`,
        }}
      >
        {/* A rule to sign along. It is paint on the pad and nothing else - the strokes are what the
            card stores, and a baseline in that list would print as a line through the writing. */}
        <line
          x1="0"
          y1={BASELINE_MM}
          x2={PRINCIPAL_SIGNATURE_INK_MM.width}
          y2={BASELINE_MM}
          stroke="#d7dbe2"
          strokeWidth={0.1}
        />
        {drawn.length > 0 ? (
          <path
            d={signaturePathData(drawn)}
            fill="none"
            stroke="var(--color-ink)"
            strokeWidth={PRINCIPAL_SIGNATURE_PEN_MM}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
      </svg>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          id={`${id}-undo`}
          onClick={undo}
          disabled={disabled || drawn.length === 0}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-xs font-semibold text-ink transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          Undo
        </button>
        <button
          type="button"
          id={`${id}-clear`}
          onClick={clear}
          disabled={disabled || drawn.length === 0}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-xs font-semibold text-ink transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          Clear
        </button>
        <button
          type="button"
          id={`${id}-apply`}
          onClick={apply}
          disabled={disabled}
          className="rounded-md border border-brand-100 bg-surface px-3 py-1.5 text-xs font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {hasStoredInk ? `Replace ${whose} signature` : 'Use this signature'}
        </button>
        {/* Only the invitation, and only while the box is empty: the count of what is on the pad and
        the promise about the button went on the owner's ruling of 2026-11-23, which wanted the desk's
        space back. */}
        {ink.length === 0 ? (
          <span className="text-xs text-ink-muted">
            Sign inside the box with a mouse, a trackpad, a finger or a stylus.
          </span>
        ) : null}
      </div>
    </div>
  );
}
