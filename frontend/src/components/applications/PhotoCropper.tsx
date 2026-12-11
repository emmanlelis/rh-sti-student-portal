import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';

import { MAX_DOCUMENT_BYTES_DESCRIPTION } from '@rh-sti/shared';

import { ApiRequestError } from '../../lib/api';
import {
  checkDimensions,
  checkSelection,
  sniffImageFormat,
} from '../../features/applications/document-selection';
import { useUploadDocument } from '../../features/applications/use-application-form';
import { useUploadOfficeDocument } from '../../features/applications/use-office-documents';
import type { WireDocumentMetadata } from '../../features/applications/types';
import {
  CROP_FILE_MIME,
  CROP_FILE_NAME,
  CROP_LADDER,
  MAX_INPUT_BYTES,
  MIN_PRINT_WIDTH_PX,
  cornerAt,
  cornerCropBox,
  cropKeyStepPx,
  describeCropAspect,
  displayBox,
  imageLayout,
  initialCropBox,
  inputByteRefusal,
  inputRefusal,
  isBelowPrintFloor,
  nextLadderStep,
  outputSize,
  toSourcePoint,
  translateCropBox,
  zoomCropBox,
  type CropAspect,
  type CropBox,
  type CropCorner,
  type SourceSize,
} from '../../features/applications/photo-crop';
import { DocumentImage } from './DocumentImage';

/**
 * Choosing a photograph, framing the part of it that becomes the card, and sending only that.
 *
 * A phone camera does not make ID photographs. It makes four-megabyte rectangles of whatever the
 * student was standing in front of, and until now the response of this system was to refuse the file
 * and ask for a smaller one - a request most students could not have carried out if they had wanted
 * to. What happens here instead is what an office worker would do for them: open the picture, cut out
 * the face, and hand over the piece that fits. Nothing behind this component changed to make that
 * possible. The crop is re-encoded on the device, so the bytes that arrive are still a JPEG under
 * `MAX_DOCUMENT_BYTES`, still judged by the same server checks, stored in the same versioned row.
 * The upload contract did not move; only what the browser is willing to look at got bigger.
 *
 * Every rule with a consequence lives in `photo-crop.ts`, so this file has four jobs: decode a file,
 * draw what the model says, turn a pointer into a frame, and encode the result. The picture the
 * student sees and the picture that gets sent are framed by the same `CropBox` numbers, which is the
 * same discipline the signature pad runs on: a disagreement between the preview and the export is the
 * bug nobody sees until the card comes back.
 *
 * Three deliberate omissions: the frame cannot leave the aspect the page handed in (an office must
 * never receive a landscape group shot as somebody's portrait, and the student's square and the desk's
 * portrait are the same rule about a different shape), the crop cannot be skipped (a photo that has not
 * been framed is a photo of somebody's kitchen), and nothing here is upscaled (a 300-pixel scan sent
 * as 750 pixels is a bigger file of the same blur).
 */

/** Enough bytes to tell a photo from a video or a PDF, without decoding either. */
const HEADER_BYTES = 12;

/** The cropping stage, in CSS pixels: the picture is contain-fitted inside this box. */
const STAGE_HEIGHT_PX = 420;

/** How close a pointer has to land to a corner to be treated as grabbing it, not dragging. */
const HANDLE_HIT_CSS_PX = 16;

/** The visual length of one corner arm, clamped by the frame so a tiny crop still looks sane. */
const HANDLE_ARM_CSS_PX = 16;

const KEY_ZOOM_IN = 1.1;
const KEY_ZOOM_OUT = 0.9;

const INPUT_BYTES_LABEL = `${Math.round(MAX_INPUT_BYTES / (1024 * 1024))} MB`;

const EXHAUSTED_COPY = `Even the lightest image this browser could make of that crop is larger than ${MAX_DOCUMENT_BYTES_DESCRIPTION}. Move the frame over the face only, or choose a less detailed photo.`;

type LadderStep = { readonly quality: number; readonly longestEdgePx: number };

type Encoded = { readonly blob: Blob; readonly out: SourceSize };

/** One drag: where the frame was when the pointer went down, and which handle is holding it. */
type Drag = {
  readonly pointerId: number;
  readonly start: CropBox;
  readonly origin: { readonly x: number; readonly y: number };
  readonly corner: CropCorner | null;
};

function sentenceFor(error: unknown): string {
  if (error instanceof ApiRequestError) {
    // The server's own words, because it is the one that decided.
    return error.details.length > 0 ? error.details[0]!.message : error.message;
  }
  if (error instanceof Error && error.message.length > 0) return error.message;
  return 'The photograph could not reach the server. Check your connection and try again.';
}

function backing(canvas: HTMLCanvasElement, width: number, height: number, ratio: number): void {
  // Assigning the size is also what clears the canvas, which is the only way to be sure the previous
  // frame is not still underneath this one.
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
}

/** The photograph, drawn into the stage at the size the model gave it. */
function drawPicture(
  canvas: HTMLCanvasElement,
  bitmap: ImageBitmap,
  stage: SourceSize,
  ratio: number,
): void {
  backing(canvas, stage.width, stage.height, ratio);

  const context = canvas.getContext('2d');
  if (!context) return;

  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
}

/**
 * Everything that is not the photograph: the dim outside the frame, and the frame itself.
 *
 * A second canvas rather than one, because a pointer move must not redraw a forty-megapixel
 * decode. This layer costs a handful of rectangles and is the only thing that changes while a
 * student drags.
 */
function drawOverlay(
  canvas: HTMLCanvasElement,
  stage: SourceSize,
  frame: CropBox,
  ratio: number,
): void {
  backing(canvas, stage.width, stage.height, ratio);

  const context = canvas.getContext('2d');
  if (!context) return;

  const { x, y, width, height } = frame;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, stage.width, stage.height);

  // Four rectangles rather than a fill with a hole cut out of it: compositing is the kind of thing
  // each engine does slightly differently, and this is legible as what it means.
  context.fillStyle = 'rgba(17, 24, 39, 0.58)';
  context.fillRect(0, 0, stage.width, y);
  context.fillRect(0, y + height, stage.width, Math.max(0, stage.height - y - height));
  context.fillRect(0, y, x, height);
  context.fillRect(x + width, y, Math.max(0, stage.width - x - width), height);

  context.strokeStyle = '#ffffff';
  context.lineWidth = 1.5;
  context.strokeRect(x, y, width, height);

  // Thirds, because a face is framed by eye and these lines say where the eye goes.
  context.strokeStyle = 'rgba(255, 255, 255, 0.42)';
  context.lineWidth = 1;
  context.beginPath();
  for (const part of [1, 2]) {
    context.moveTo(x + (width * part) / 3, y);
    context.lineTo(x + (width * part) / 3, y + height);
    context.moveTo(x, y + (height * part) / 3);
    context.lineTo(x + width, y + (height * part) / 3);
  }
  context.stroke();

  const reach = Math.min(HANDLE_ARM_CSS_PX, width / 3, height / 3);
  context.strokeStyle = '#ffffff';
  context.lineWidth = 3;
  context.lineCap = 'round';
  context.beginPath();
  for (const [cornerX, cornerY, rightward, downward] of [
    [x, y, 1, 1],
    [x + width, y, -1, 1],
    [x, y + height, 1, -1],
    [x + width, y + height, -1, -1],
  ] as const) {
    context.moveTo(cornerX + rightward * reach, cornerY);
    context.lineTo(cornerX, cornerY);
    context.lineTo(cornerX, cornerY + downward * reach);
  }
  context.stroke();
}

/**
 * The crop as JPEG bytes, at one rung of the ladder.
 *
 * `drawImage` crops from the decoded picture rather than repainting it through the preview canvas,
 * because the preview is a scaled-down approximation and the export must not inherit its softness.
 * The source rectangle is the crop box in the picture's own pixels, which is exactly what
 * `photo-crop.ts` is written in.
 */
async function encodeJpeg(bitmap: ImageBitmap, crop: CropBox, step: LadderStep): Promise<Encoded> {
  const out = outputSize(crop, step.longestEdgePx);

  const canvas = document.createElement('canvas');
  canvas.width = out.width;
  canvas.height = out.height;

  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot draw an image.');

  context.drawImage(bitmap, crop.x, crop.y, crop.width, crop.height, 0, 0, out.width, out.height);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) =>
        result
          ? resolve(result)
          : reject(new Error('The browser would not make an image of the crop.')),
      CROP_FILE_MIME,
      step.quality,
    );
  });

  return { blob, out };
}

/**
 * Down the ladder until the bytes fit, and no further.
 *
 * An encoder's output size cannot be predicted - a busy background costs more than a face - so each
 * rung is measured rather than guessed, and the fifth failure stops the walk and tells the student
 * instead of encoding until the tab runs out of memory.
 */
async function encodeToContract(bitmap: ImageBitmap, crop: CropBox): Promise<Encoded> {
  let attempt = 0;

  for (;;) {
    const encoded = await encodeJpeg(bitmap, crop, CROP_LADDER[attempt]!);
    const outcome = nextLadderStep(attempt, encoded.blob.size);
    if (outcome.kind === 'accepted') return encoded;
    if (outcome.kind === 'exhausted') throw new Error(EXHAUSTED_COPY);
    attempt += 1;
  }
}

export function PhotoCropper({
  applicationId,
  document: stored,
  officeStudentId,
  aspect,
  picker = true,
}: {
  applicationId: string | undefined;
  /** The photograph the school already holds, shown until a new one has been framed. */
  document: WireDocumentMetadata | null;
  /** Present when the card desk is preparing the picture on a card it is about to print. */
  officeStudentId?: string;
  /**
   * The shape this surface frames a face in, and the only number the component is told.
   *
   * Required rather than defaulted: the student's square and the desk's portrait are both legitimate
   * and a page that forgot to say which it is would silently borrow the other one's shape.
   */
  aspect: CropAspect;
  /**
   * Offer the picker that starts a fresh crop, and the header line above the picture.
   *
   * Off on the print desk, which ruled on 2026-11-23 that it frames what is already filed and takes no
   * file of its own - the photograph arrives from the student's page or the counter form, and the
   * desk's window onto it is the zoom and the drag it has always had.
   */
  picker?: boolean;
}): ReactNode {
  // Both mutations exist on every render - a hook cannot be chosen conditionally - and one of them is
  // the one this instance is allowed to call. The other never sees a request.
  const studentUpload = useUploadDocument(
    officeStudentId === undefined ? applicationId : undefined,
  );
  const officeUpload = useUploadOfficeDocument(officeStudentId, applicationId);
  const upload = officeStudentId === undefined ? studentUpload : officeUpload;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const pictureRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);

  // The decoded picture is an OS-level handle, not a value: it is authoritative in a ref so that a
  // re-render cannot duplicate it, and it is closed the moment the crop is finished with. State only
  // ever carries its size, which is what the geometry is measured against.
  const bitmapRef = useRef<ImageBitmap | null>(null);
  const dragRef = useRef<Drag | null>(null);

  const [source, setSource] = useState<SourceSize | null>(null);
  const [box, setBox] = useState<CropBox | null>(null);
  const [frame, setFrame] = useState<SourceSize>({ width: 0, height: 0 });
  const [ratio, setRatio] = useState(1);
  const [opening, setOpening] = useState(false);
  const [encoding, setEncoding] = useState(false);
  const [fraction, setFraction] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [uploadedVersion, setUploadedVersion] = useState<number | null>(null);

  const busy = upload.isPending || encoding || opening;
  const stage = useMemo(
    () => (source && frame.width > 0 && frame.height > 0 ? imageLayout(source, frame) : null),
    [source, frame],
  );
  const shown = useMemo(
    () =>
      box && stage && source && stage.width > 0
        ? displayBox(box, source, { x: 0, y: 0, width: stage.width, height: stage.height })
        : null,
    [box, stage, source],
  );
  const planned = useMemo(
    () => (box ? outputSize(box, CROP_LADDER[0]!.longestEdgePx) : null),
    [box],
  );

  useEffect(() => {
    // Read in an effect rather than during render, so a window that has not been measured yet cannot
    // size the canvases to nothing.
    const device = window.devicePixelRatio;
    setRatio(Number.isFinite(device) && device > 0 ? device : 1);
  }, []);

  useEffect(() => {
    const element = wrapRef.current;
    if (!element || !source) return;

    const measure = (): void =>
      setFrame({ width: element.clientWidth, height: element.clientHeight });

    // The stage's size is what everything else is derived from, so it is measured, never assumed:
    // the same file has to frame the same way on a phone held sideways and on a desktop window.
    measure();
    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [source]);

  useEffect(() => {
    const canvas = pictureRef.current;
    const bitmap = bitmapRef.current;
    if (!canvas || !bitmap || !stage || stage.width <= 0) return;

    drawPicture(canvas, bitmap, stage, ratio);
  }, [stage, ratio]);

  useEffect(() => {
    const canvas = overlayRef.current;
    if (!canvas || !stage || !shown || stage.width <= 0) return;

    drawOverlay(canvas, stage, shown, ratio);
  }, [stage, shown, ratio]);

  useEffect(
    () => () => {
      // Unmounting with a bitmap still open strands a decoded copy of somebody's photograph in the
      // browser's memory until the garbage collector decides otherwise, which is not a thing to
      // delegate when the tab is a phone with 2 GB of it.
      bitmapRef.current?.close();
      bitmapRef.current = null;
    },
    [],
  );

  function discard(): void {
    dragRef.current = null;
    bitmapRef.current?.close();
    bitmapRef.current = null;
    setSource(null);
    setBox(null);
    setFrame({ width: 0, height: 0 });
    setProblem(null);
  }

  async function choose(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.target;
    const file = input.files?.[0];
    // Cleared before anything else, so choosing the same corrected file a second time is still a
    // change event rather than silence.
    input.value = '';

    if (!file) return;

    setProblem(null);
    setUploadedVersion(null);
    setOpening(true);

    // The byte ceiling runs off the directory entry alone, before a single pixel is decoded: a
    // three-hundred-megabyte video somebody mistook for a photo is refused without opening it.
    const tooHeavy = inputByteRefusal(file.size);
    if (tooHeavy) {
      setOpening(false);
      setProblem(tooHeavy);
      return;
    }

    const head = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
    if (sniffImageFormat(head) === null) {
      setOpening(false);
      setProblem('The photograph must be a JPG or PNG image to crop.');
      return;
    }

    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      setOpening(false);
      setProblem('This browser could not open the photograph. Try a different file.');
      return;
    }

    const size = { width: bitmap.width, height: bitmap.height };
    const refused = inputRefusal(file.size, size);
    if (refused) {
      bitmap.close();
      setOpening(false);
      setProblem(refused);
      return;
    }

    bitmapRef.current?.close();
    bitmapRef.current = bitmap;
    setSource(size);
    // The largest window of this page's shape, centred: a student who does nothing at all gets the
    // framing an office would have chosen for them, and can then improve it.
    setBox(initialCropBox(size, aspect));
    setOpening(false);
  }

  function grab(event: ReactPointerEvent<HTMLCanvasElement>): void {
    if (!source || !box || !shown || busy || dragRef.current) return;

    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    // The handle is found in the pixels the student sees, the frame is moved in the pixels the camera
    // took, and `photo-crop.ts` is what keeps the two of them telling the same story.
    const local = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const corner = cornerAt(shown, local, HANDLE_HIT_CSS_PX);

    dragRef.current = {
      pointerId: event.pointerId,
      start: box,
      origin: toSourcePoint(rect, source, event.clientX, event.clientY),
      corner,
    };

    // Held means a finger that slides off the canvas still moves the frame rather than abandoning it
    // halfway, and a second finger cannot start a second drag the model has no order for.
    canvas.setPointerCapture(event.pointerId);
    setProblem(null);
  }

  function drag(event: ReactPointerEvent<HTMLCanvasElement>): void {
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId || !source) return;

    const rect = event.currentTarget.getBoundingClientRect();
    const point = toSourcePoint(rect, source, event.clientX, event.clientY);

    setBox(
      state.corner
        ? cornerCropBox(state.start, state.corner, point, source, aspect)
        : translateCropBox(
            state.start,
            point.x - state.origin.x,
            point.y - state.origin.y,
            source,
            aspect,
          ),
    );
  }

  function drop(event: ReactPointerEvent<HTMLCanvasElement>): void {
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId) return;

    const canvas = event.currentTarget;
    // Guarded rather than called blind: a cancelled touch has usually released its capture before this
    // handler runs, and a throw here would strand the drag.
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    dragRef.current = null;
  }

  /**
   * The same frame, without a pointer.
   *
   * A mouse drag is not available to everybody who has to submit an application, and the frame is
   * four numbers - so the numbers get keys. Arrows move it, plus and minus resize it about its centre,
   * and zero puts it back the way the picture arrived.
   */
  function keys(event: ReactKeyboardEvent<HTMLCanvasElement>): void {
    if (!source || !box || busy) return;

    const step = cropKeyStepPx(box);
    const pan: Record<string, readonly [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };

    if (event.key in pan) {
      const [dx, dy] = pan[event.key]!;
      setBox(translateCropBox(box, dx, dy, source, aspect));
    } else if (event.key === '+' || event.key === '=') {
      setBox(zoomCropBox(box, KEY_ZOOM_IN, source, aspect) ?? box);
    } else if (event.key === '-' || event.key === '_') {
      setBox(zoomCropBox(box, KEY_ZOOM_OUT, source, aspect) ?? box);
    } else if (event.key === '0') {
      setBox(initialCropBox(source, aspect));
    } else {
      return;
    }

    // Only a key this control understands stops the page: Tab and everything else has to keep
    // working the way the browser says it does.
    event.preventDefault();
  }

  async function send(): Promise<void> {
    const bitmap = bitmapRef.current;
    if (!bitmap || !box || busy) return;

    setProblem(null);
    setUploadedVersion(null);
    setEncoding(true);

    let encoded: Encoded;
    try {
      encoded = await encodeToContract(bitmap, box);
    } catch (error) {
      setEncoding(false);
      setProblem(sentenceFor(error));
      return;
    }

    setEncoding(false);

    // The cropper's own output, checked as though it arrived from somewhere else. It should always
    // pass, which is exactly why it is worth checking: if a browser ever hands back a PNG claim with
    // a zero-byte body, the student hears it here rather than reading a server's sentence for it.
    const head = new Uint8Array(await encoded.blob.slice(0, HEADER_BYTES).arrayBuffer());
    const rejected = checkSelection('photo', {
      sizeBytes: encoded.blob.size,
      firstBytes: head,
    });
    if (rejected) {
      setProblem(rejected.message);
      return;
    }

    const tooBig = checkDimensions('photo', encoded.out.width, encoded.out.height);
    if (tooBig) {
      setProblem(tooBig.message);
      return;
    }

    // A File rather than a Blob: a multipart body wants a name, and the server never trusts it.
    const file = new File([encoded.blob], CROP_FILE_NAME, { type: CROP_FILE_MIME });

    upload.mutate(
      { kind: 'photo', file, onProgress: setFraction },
      {
        onSuccess: (uploaded) => {
          setFraction(null);
          // Back to the stored photograph, so what is on screen afterwards is what is on file and a
          // second press cannot send the same crop twice by accident.
          discard();
          setUploadedVersion(uploaded.version);
        },
        onError: (error) => {
          setFraction(null);
          setProblem(sentenceFor(error));
        },
      },
    );
  }

  const tooSmallForTheCard = box !== null && isBelowPrintFloor(box);
  const inputId = 'photo-crop-file';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        {picker ? (
          <div className="flex items-center justify-between gap-2">
            <p id="photo-crop-label" className="text-sm font-semibold text-ink">
              Your photograph
            </p>
            {stored && !source ? (
              <span className="text-xs text-ink-muted">v{stored.version} is on file</span>
            ) : null}
            {source ? (
              <span className="text-xs text-ink-muted">on your device, not yet on file</span>
            ) : null}
          </div>
        ) : null}

        {source ? (
          // The wrapper is mounted as soon as there is a picture, and measured before anything inside
          // it is drawn: the canvases are sized from what it reports, so a stage that was not in the
          // document would never be measured and never appear.
          <div
            ref={wrapRef}
            className="flex w-full items-center justify-center overflow-hidden rounded-md border border-hairline bg-surface-muted"
            style={{ height: STAGE_HEIGHT_PX }}
          >
            {stage ? (
              <div
                className="relative"
                style={{ width: `${stage.width}px`, height: `${stage.height}px` }}
              >
                <canvas ref={pictureRef} className="absolute inset-0 h-full w-full" />
                <canvas
                  ref={overlayRef}
                  onPointerDown={grab}
                  onPointerMove={drag}
                  onPointerUp={drop}
                  onPointerCancel={drop}
                  onKeyDown={keys}
                  tabIndex={0}
                  aria-labelledby="photo-crop-label"
                  aria-describedby="photo-crop-help"
                  className={`absolute inset-0 h-full w-full touch-none select-none rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 ${
                    busy ? 'pointer-events-none opacity-60' : 'cursor-grab'
                  }`}
                />
              </div>
            ) : null}
          </div>
        ) : (
          <DocumentImage document={stored} kind="photo" showMeta={picker} />
        )}

        {/* The `aria-describedby` target above, so it exists exactly when the control that names it
        does. What the picker opens and what is sent stays on the student's page; the card desk gave
        that sentence back for space on the owner's ruling of 2026-11-23. */}
        {source || officeStudentId === undefined ? (
          <p id="photo-crop-help" className="text-xs text-ink-muted">
            {source
              ? `Drag the picture to move the frame, or pull a corner to resize it. The frame stays ${describeCropAspect(aspect)}, so the part you frame is the part that is sent. Keyboard: arrows move it, plus and minus resize it, and zero starts the framing over.`
              : `Any JPG or PNG up to ${INPUT_BYTES_LABEL} opens here. What is sent is the part inside the frame, re-made on your device as a JPEG under ${MAX_DOCUMENT_BYTES_DESCRIPTION}.`}
          </p>
        ) : null}

        {source && planned ? (
          <p className="text-xs text-ink-muted">
            This crop sends about {planned.width} &times; {planned.height} px.
          </p>
        ) : null}

        {tooSmallForTheCard ? (
          <p className="text-xs text-warning">
            The frame is under {MIN_PRINT_WIDTH_PX} px across, which is the size the card is printed
            at. The card will be soft - zoom out, or choose a bigger photograph if you can.
          </p>
        ) : null}
      </div>

      {/* One offer: the file the cropper opens, and the two buttons that finish the crop it opens.
      The card desk gave the whole row back on the owner's ruling of 2026-11-23. */}
      {picker ? (
        <div className="flex flex-wrap items-center gap-3">
          <input
            id={inputId}
            type="file"
            // The picker offers what the cropper will open; the bytes still decide what is sent. No
            // `capture` attribute: a student with a saved photo should not be forced to open a camera.
            accept="image/jpeg,image/png"
            onChange={(event) => void choose(event)}
            disabled={busy}
            className="sr-only"
          />
          <label
            htmlFor={inputId}
            className={`cursor-pointer rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50 ${
              busy ? 'cursor-not-allowed opacity-60' : ''
            }`}
          >
            {opening ? 'Opening...' : source ? 'Choose another photo' : 'Choose a photo to crop'}
          </label>

          {source ? (
            <>
              <button
                type="button"
                id="use-photo-crop"
                onClick={() => void send()}
                disabled={busy || box === null}
                className="rounded-md bg-brand-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {encoding ? 'Preparing...' : upload.isPending ? 'Uploading...' : 'Use this crop'}
              </button>
              <button
                type="button"
                id="discard-photo-crop"
                onClick={discard}
                disabled={busy}
                className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-60"
              >
                Start again
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {fraction !== null ? (
        <div className="flex flex-col gap-1">
          <div
            role="progressbar"
            aria-label="Uploading the photograph"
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
          <p className="text-xs text-ink-muted">Sending your photograph...</p>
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
          Photograph uploaded - version {uploadedVersion} is now on file.
        </p>
      ) : null}

      {!source && officeStudentId === undefined ? (
        // The desk instance is the place this sentence sends people to, and an operator reading it
        // while standing there would be told to go somewhere they already are.
        <p className="text-xs text-ink-muted">
          Cannot frame your own photo? The ID card desk can attach a cropped photograph for you.
        </p>
      ) : null}
    </div>
  );
}
