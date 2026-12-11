import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';

import { MAX_DOCUMENT_BYTES_DESCRIPTION } from '@rh-sti/shared';

import { ApiRequestError } from '../../lib/api';
import { checkDimensions, checkSelection } from '../../features/applications/document-selection';
import { useUploadDocument } from '../../features/applications/use-application-form';
import { useUploadOfficeDocument } from '../../features/applications/use-office-documents';
import type { WireDocumentMetadata } from '../../features/applications/types';
import {
  PAD_FILE_MIME,
  PAD_FILE_NAME,
  PAD_SIZE,
  PAD_STROKE_WIDTH_PX,
  backingBounds,
  backingSize,
  curveSegments,
  hasSignatureInk,
  inkBounds,
  toPadPoint,
  type PadBox,
  type PadPoint,
  type PadStrokes,
} from '../../features/applications/signature-pad';
import { DocumentImage } from './DocumentImage';

/**
 * Signing with a mouse, a finger or a stylus instead of photographing a piece of paper.
 *
 * What changed is the moment the student is asked to commit. A scanned signature means a printer,
 * a pen, and a camera or scanner good enough that the server will accept the result; this asks for
 * the signature they already use, once, on the screen they are already looking at. What did not
 * change is what leaves the browser: the drawing becomes a PNG, the PNG travels through the same
 * multipart upload the photograph uses, and the server judges those bytes exactly as it judges a
 * file from a disk. The pad is a different way of making an image, not a different kind of image,
 * which is why there is no new route, column or migration anywhere behind this component.
 *
 * The rules with consequences live in `signature-pad.ts`, so this file has three jobs: listen for a
 * pointer, draw what the model says to draw, and turn the finished drawing into bytes. The ink the
 * student sees and the ink that gets stored are the same numbers, because both come from one list
 * of strokes - a discrepancy between the two would be the bug nobody notices until the card comes
 * back, so the drawing and the export read the same state and nothing else.
 *
 * Passing `officeStudentId` sends the same drawing to the card desk's route instead of the student's,
 * which is what lets the counter's manual form ask a walk-in to sign rather than to produce a
 * photograph of a signature. Ruled on 2026-11-24, and it overturned this component's own original
 * framing: the pad was written as a student sitting at a screen, and the person signing at a desk is
 * still a person signing on a screen. Nothing else about the drawing changes.
 */

/** A few bytes of the drawing, so the pad refuses its own output for the same reasons the API would. */
const HEADER_BYTES = 12;

/** The ruled line a signature is written along, in pad pixels. */
const BASELINE_Y = 150;

/** Ink is black: the one colour a thermal printer can put on a card and a scanner can read. */
const INK_COLOR = '#111827';

function sentenceFor(error: unknown): string {
  if (error instanceof ApiRequestError) {
    // The server's own words, because it is the one that decided.
    return error.details.length > 0 ? error.details[0]!.message : error.message;
  }
  if (error instanceof Error && error.message.length > 0) return error.message;
  return 'The signature could not reach the server. Check your connection and try again.';
}

/**
 * The trimmed rectangle of the drawing, as an opaque PNG.
 *
 * `drawImage` crops from the live canvas rather than redrawing the strokes at a second scale,
 * because a second rendering path is a second chance to disagree with the first. The background is
 * filled deliberately: a transparent PNG would be accepted here and turn up on the card as whatever
 * colour the printer makes paper, and nobody would know until the cards came back.
 */
async function toPng(source: HTMLCanvasElement, box: PadBox): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = box.width;
  canvas.height = box.height;

  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot draw an image.');

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, box.width, box.height);
  context.drawImage(source, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(new Error('The browser would not make an image of the drawing.')),
      PAD_FILE_MIME,
    );
  });
}

export function SignaturePad({
  applicationId,
  document: stored,
  officeStudentId,
}: {
  applicationId: string | undefined;
  /** The signature the school already holds, shown until the pad has a new one. */
  document: WireDocumentMetadata | null;
  /**
   * Present when the counter is filing at the desk, since no student session carries these bytes.
   * The drawing, the checks and the upload shape are identical - only the route differs.
   */
  officeStudentId?: string;
}): ReactNode {
  // Both mutations exist on every render - a hook cannot be chosen conditionally - and one of them
  // is the one this instance is allowed to call. The other never sees a request, because the switch
  // below is what the send goes through.
  const studentUpload = useUploadDocument(
    officeStudentId === undefined ? applicationId : undefined,
  );
  const officeUpload = useUploadOfficeDocument(officeStudentId, applicationId);
  const upload = officeStudentId === undefined ? studentUpload : officeUpload;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // The stroke in progress is authoritative here, not in state. Pointer moves arrive faster than
  // React commits a render, so a handler that read the previous event's `live` would drop points,
  // and one that wrote through a state updater would be a side effect inside an updater - which
  // StrictMode runs twice, and a double-committed stroke leaves an ink line nobody drew. State is
  // only ever the shadow that the redraw reads.
  const strokeRef = useRef<PadPoint[]>([]);
  const pointerRef = useRef<number | null>(null);

  const [strokes, setStrokes] = useState<PadStrokes>([]);
  const [live, setLive] = useState<readonly PadPoint[]>([]);
  const [backing, setBacking] = useState(() => backingSize(1));
  const [fraction, setFraction] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [uploadedVersion, setUploadedVersion] = useState<number | null>(null);

  const drawn: PadStrokes = live.length > 0 ? [...strokes, live] : strokes;
  const busy = upload.isPending;
  const enoughInk = hasSignatureInk(drawn);

  useEffect(() => {
    // Reading the ratio in an effect rather than during render keeps a server render, or a window
    // that has not been measured yet, from sizing the canvas to nothing.
    setBacking(backingSize(window.devicePixelRatio));
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Assigning the width is also what clears the canvas and resets the transform, which is the
    // only way to be sure the previous frame is not still underneath this one.
    canvas.width = backing.width;
    canvas.height = backing.height;

    const context = canvas.getContext('2d');
    if (!context) return;

    const ratio = canvas.width / PAD_SIZE.width;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, PAD_SIZE.width, PAD_SIZE.height);

    context.strokeStyle = '#d7dbe2';
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(24, BASELINE_Y);
    context.lineTo(PAD_SIZE.width - 24, BASELINE_Y);
    context.stroke();

    context.strokeStyle = INK_COLOR;
    context.lineWidth = PAD_STROKE_WIDTH_PX;
    context.lineCap = 'round';
    context.lineJoin = 'round';

    for (const stroke of drawn) {
      for (const segment of curveSegments(stroke)) {
        context.beginPath();
        context.moveTo(segment.from.x, segment.from.y);
        context.quadraticCurveTo(
          segment.control.x,
          segment.control.y,
          segment.end.x,
          segment.end.y,
        );
        context.stroke();
      }
    }
  }, [drawn, backing]);

  function position(event: ReactPointerEvent<HTMLCanvasElement>): PadPoint | null {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    return toPadPoint(canvas.getBoundingClientRect(), event.clientX, event.clientY);
  }

  function start(event: ReactPointerEvent<HTMLCanvasElement>): void {
    if (busy || pointerRef.current !== null) return;

    const point = position(event);
    const canvas = canvasRef.current;
    if (!point || !canvas) return;

    // Holding the pointer means a stroke that wanders off the canvas still ends here, and a second
    // finger cannot start a second line the model would have to guess an order for.
    canvas.setPointerCapture(event.pointerId);
    pointerRef.current = event.pointerId;

    setProblem(null);
    setUploadedVersion(null);
    strokeRef.current = [point];
    setLive([point]);
  }

  function extend(event: ReactPointerEvent<HTMLCanvasElement>): void {
    if (pointerRef.current !== event.pointerId) return;

    const point = position(event);
    if (!point) return;

    const last = strokeRef.current.at(-1);
    // A pointer that has not moved still fires moves. Repeating a point costs a curve that draws
    // nothing and makes the stroke grow for no reason.
    if (last && last.x === point.x && last.y === point.y) return;

    strokeRef.current = [...strokeRef.current, point];
    setLive(strokeRef.current);
  }

  function finish(event: ReactPointerEvent<HTMLCanvasElement>): void {
    if (pointerRef.current !== event.pointerId) return;

    const canvas = canvasRef.current;
    // Guarded rather than called blind: a cancelled touch has usually released its capture before
    // this handler runs, and a throw here would strand the stroke in the ref with nothing committed.
    if (canvas?.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    pointerRef.current = null;

    const stroke = strokeRef.current;
    strokeRef.current = [];
    setLive([]);

    // The updater is pure: the stroke it appends was already taken out of the ref above, so a
    // second call from StrictMode appends the same stroke to the same previous list.
    if (stroke.length > 0) setStrokes((current) => [...current, stroke]);
  }

  function reset(): void {
    // Dropping the id is enough: capture goes with the pointer, and the browser releases it when
    // that finger lifts, so an undo mid-stroke cannot strand a handle.
    pointerRef.current = null;
    strokeRef.current = [];
    setLive([]);
  }

  function undo(): void {
    reset();
    setProblem(null);
    setStrokes((current) => current.slice(0, -1));
  }

  function clear(): void {
    reset();
    setProblem(null);
    setUploadedVersion(null);
    setStrokes([]);
  }

  async function send(): Promise<void> {
    const canvas = canvasRef.current;
    if (!canvas || busy) return;

    setProblem(null);
    setFraction(0);

    const box = inkBounds(drawn);
    if (!box) {
      setFraction(null);
      setProblem('Nothing was drawn on the pad.');
      return;
    }

    const crop = backingBounds(box, canvas.width / PAD_SIZE.width, canvas.width, canvas.height);

    let bytes: Blob;
    try {
      bytes = await toPng(canvas, crop);
    } catch (error) {
      setFraction(null);
      setProblem(sentenceFor(error));
      return;
    }

    // The pad's own output, checked as though it came from somewhere else. It should always pass,
    // and that is precisely why it is worth checking: if a browser ever hands back a JPEG or a
    // zero-byte nothing, the student hears it here rather than reading a server's sentence for it.
    const head = new Uint8Array(await bytes.slice(0, HEADER_BYTES).arrayBuffer());
    const rejected = checkSelection('signature', { sizeBytes: bytes.size, firstBytes: head });
    if (rejected) {
      setFraction(null);
      setProblem(rejected.message);
      return;
    }

    const tooBig = checkDimensions('signature', crop.width, crop.height);
    if (tooBig) {
      setFraction(null);
      setProblem(tooBig.message);
      return;
    }

    // A File rather than a Blob, because a multipart body without a filename is a thing worth
    // avoiding and the mutation takes what an upload has: a name it will not trust.
    const file = new File([bytes], PAD_FILE_NAME, { type: PAD_FILE_MIME });

    upload.mutate(
      { kind: 'signature', file, onProgress: setFraction },
      {
        onSuccess: (uploaded) => {
          setFraction(null);
          // Back to blank, so the stored signature is what the student sees next and a second
          // press cannot send the same drawing twice by accident.
          reset();
          setStrokes([]);
          setUploadedVersion(uploaded.version);
        },
        onError: (error) => {
          setFraction(null);
          setProblem(sentenceFor(error));
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <p id="signature-pad-label" className="text-sm font-semibold text-ink">
            Your signature
          </p>
          {stored ? (
            <span className="text-xs text-ink-muted">v{stored.version} is on file</span>
          ) : null}
        </div>

        <canvas
          ref={canvasRef}
          onPointerDown={start}
          onPointerMove={extend}
          onPointerUp={finish}
          onPointerCancel={finish}
          aria-labelledby="signature-pad-label"
          aria-describedby="signature-pad-help"
          className={`w-full touch-none select-none rounded-md border border-hairline bg-white ${
            busy ? 'pointer-events-none opacity-60' : 'cursor-crosshair'
          }`}
          style={{ aspectRatio: `${PAD_SIZE.width} / ${PAD_SIZE.height}` }}
        />

        <p id="signature-pad-help" className="text-xs text-ink-muted">
          {enoughInk
            ? 'Drawn. It stays on your screen until you press the button below.'
            : 'Sign inside the box with a mouse, a finger or a stylus.'}
        </p>
      </div>

      {drawn.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            id="signature-undo"
            onClick={undo}
            disabled={busy}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-60"
          >
            Undo
          </button>
          <button
            type="button"
            id="signature-clear"
            onClick={clear}
            disabled={busy}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-60"
          >
            Clear
          </button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          id="use-signature"
          onClick={() => void send()}
          disabled={busy || !enoughInk}
          className="rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy ? 'Saving...' : stored ? 'Replace with this signature' : 'Use this signature'}
        </button>
        <p className="text-xs text-ink-muted">
          Saved as a PNG, up to {MAX_DOCUMENT_BYTES_DESCRIPTION}.
        </p>
      </div>

      {fraction !== null ? (
        <div className="flex flex-col gap-1">
          <div
            role="progressbar"
            aria-label="Saving the signature"
            aria-valuenow={Math.round(fraction * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
            className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted"
          >
            <div
              className="h-full rounded-full bg-brand-600 transition-[width] duration-150"
              style={{ width: `${Math.max(2, Math.round(fraction * 100))}%` }}
            />
          </div>
          <p className="text-xs text-ink-muted">Saving your signature...</p>
        </div>
      ) : null}

      {problem ? (
        <p
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-danger"
        >
          {problem}
        </p>
      ) : null}

      {!problem && uploadedVersion !== null ? (
        <p
          role="status"
          className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-success"
        >
          Signature saved - version {uploadedVersion} is now on file.
        </p>
      ) : null}

      {drawn.length === 0 ? <DocumentImage document={stored} kind="signature" /> : null}

      {officeStudentId === undefined ? (
        <p className="text-xs text-ink-muted">
          A mouse, a finger or a stylus is not something you can use? The ID card desk can attach a
          scanned signature to your application instead.
        </p>
      ) : null}
    </div>
  );
}
