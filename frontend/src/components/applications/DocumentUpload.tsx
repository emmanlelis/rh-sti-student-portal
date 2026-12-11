import { useEffect, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';

import { MAX_DOCUMENT_BYTES_DESCRIPTION, type UploadableDocumentType } from '@rh-sti/shared';

import { ApiRequestError } from '../../lib/api';
import {
  DOCUMENT_KIND_LABELS,
  checkDimensions,
  checkSelection,
  sniffDocumentFormat,
} from '../../features/applications/document-selection';
import { useUploadDocument } from '../../features/applications/use-application-form';
import { useUploadOfficeDocument } from '../../features/applications/use-office-documents';
import type { WireDocumentMetadata } from '../../features/applications/types';
import { DocumentImage } from './DocumentImage';

/**
 * Choosing, previewing and sending one photograph, signature or affidavit of loss.
 *
 * The bytes still have to survive the server's judgement - a browser is not a trustworthy
 * witness about its own files - so what happens here is the same check the API runs, one step
 * earlier and in the student's own language. The order is deliberate: a few header bytes, then
 * the size, then the decoded dimensions, and only then a request. A 20 MB file is refused
 * without being read and a renamed GIF is refused without being uploaded.
 *
 * Two things this component owns that a plain `<input>` does not give you. The preview is the
 * file about to be sent, which is what "preview and replace" means; and the progress is real,
 * which is only possible because the upload goes through XMLHttpRequest.
 *
 * Passing `officeStudentId` sends the same bytes to the card desk's route instead of the
 * student's, which is the whole difference between the two: the checks here, the storage and the
 * versioned row are shared, and the office's window on them is the one the backend opens.
 */

/** Enough bytes to tell PNG, JPEG, GIF and SVG apart. Not the file: a header, read once. */
const HEADER_BYTES = 12;

const CHOICE_COPY: Record<UploadableDocumentType, { label: string; replace: string }> = {
  photo: { label: 'Choose a photo from this device', replace: 'Replace the photograph' },
  signature: {
    label: 'Choose a scanned signature',
    replace: 'Replace the signature',
  },
  affidavit: {
    label: 'Choose the affidavit of loss',
    replace: 'Replace the affidavit of loss',
  },
};

/** What each slot's picker offers. The bytes still decide once the file is chosen. */
const ACCEPTS: Record<UploadableDocumentType, string> = {
  photo: 'image/jpeg,image/png',
  signature: 'image/jpeg,image/png',
  affidavit: 'application/pdf,image/jpeg,image/png',
};

const FORMAT_HINT: Record<UploadableDocumentType, string> = {
  photo: 'JPG or PNG',
  signature: 'JPG or PNG',
  affidavit: 'PDF, JPG or PNG',
};

function sentenceFor(error: unknown): string {
  if (error instanceof ApiRequestError) {
    // The server's own words, because it is the one that decided.
    return error.details.length > 0 ? error.details[0]!.message : error.message;
  }
  return 'The upload could not reach the server. Check your connection and try again.';
}

export function DocumentUpload({
  applicationId,
  kind,
  document,
  officeStudentId,
  picker = true,
}: {
  applicationId: string | undefined;
  kind: UploadableDocumentType;
  document: WireDocumentMetadata | null;
  /** Present when the card desk is replacing the picture on a card it is about to print. */
  officeStudentId?: string;
  /**
   * Offer the file picker and the format line beside it.
   *
   * Off on the print desk, which ruled on 2026-11-23 that a picture is filed from ID applications or the
   * counter form and the desk only ever works with what is already on file. The upload path stays wired
   * - a page that passes no `picker` still sends through the same route.
   */
  picker?: boolean;
}): ReactNode {
  // Both mutations exist on every render - a hook cannot be chosen conditionally - and one of
  // them is the one this instance is allowed to call. The other never sees a request, because the
  // switch below is what `press` goes through.
  const studentUpload = useUploadDocument(
    officeStudentId === undefined ? applicationId : undefined,
  );
  const officeUpload = useUploadOfficeDocument(officeStudentId, applicationId);
  const upload = officeStudentId === undefined ? studentUpload : officeUpload;

  const label = DOCUMENT_KIND_LABELS[kind];

  // The student's own file, before the server has it. Null means "show what is stored".
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewIsPdf, setPreviewIsPdf] = useState(false);
  const [fraction, setFraction] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [uploadedVersion, setUploadedVersion] = useState<number | null>(null);

  // The same ordering DocumentImage uses, and for the same reason: made in an effect and
  // revoked by that effect's cleanup, a StrictMode double mount cannot strand a handle on
  // somebody's photograph.
  useEffect(() => {
    if (previewUrl === null) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const busy = upload.isPending;

  async function choose(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.target;
    const file = input.files?.[0];
    // Cleared before anything else, so choosing the same corrected file a second time is still
    // a change event rather than silence.
    input.value = '';

    if (!file) return;

    setProblem(null);
    setUploadedVersion(null);
    setFraction(0);

    const head = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
    const rejected = checkSelection(kind, { sizeBytes: file.size, firstBytes: head });
    if (rejected) {
      setFraction(null);
      setProblem(rejected.message);
      return;
    }

    // The dimensions come from decoding, not from a header a browser will not hand over. Bytes
    // that will not decode are the server's problem to name, so they are sent rather than
    // refused here. A PDF has no pixels to count and no bitmap to draw, so it skips this step.
    const isPdf = sniffDocumentFormat(head) === 'application/pdf';

    if (!isPdf) {
      let dimensions: { width: number; height: number } | null;
      try {
        const bitmap = await createImageBitmap(file);
        dimensions = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
      } catch {
        dimensions = null;
      }

      if (dimensions) {
        const tooBig = checkDimensions(kind, dimensions.width, dimensions.height);
        if (tooBig) {
          setFraction(null);
          setProblem(tooBig.message);
          return;
        }
      }
    }

    setPreviewIsPdf(isPdf);
    setPreviewUrl(URL.createObjectURL(file));

    upload.mutate(
      { kind, file, onProgress: setFraction },
      {
        onSuccess: (uploaded) => {
          setFraction(null);
          setPreviewUrl(null);
          setUploadedVersion(uploaded.version);
        },
        onError: (error) => {
          setFraction(null);
          setProblem(sentenceFor(error));
        },
      },
    );
  }

  const copy = CHOICE_COPY[kind];
  const inputId = `upload-${kind}`;

  return (
    <div className="flex flex-col gap-3">
      {previewUrl ? (
        <figure className="flex flex-col gap-2">
          <figcaption className="text-sm font-semibold text-ink">
            {label} - on your device, not yet on file
          </figcaption>
          {previewIsPdf ? (
            <a
              href={previewUrl}
              target="_blank"
              rel="noreferrer"
              className="w-fit rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50"
            >
              Open the PDF before sending it
            </a>
          ) : (
            <img
              src={previewUrl}
              alt={`Preview of ${label}`}
              className={`max-h-72 w-full rounded-md border border-hairline bg-surface-muted ${
                kind === 'photo' ? 'object-cover' : 'object-contain'
              }`}
            />
          )}
        </figure>
      ) : (
        <DocumentImage document={document} kind={kind} showMeta={picker} />
      )}

      {fraction !== null ? (
        <div className="flex flex-col gap-1">
          <div
            role="progressbar"
            aria-label={`Uploading ${label}`}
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
          <p className="text-xs text-ink-muted">Sending {label}...</p>
        </div>
      ) : null}

      {/* The button, its hidden input and the format line beside it - all one offer, so all one gate. */}
      {picker ? (
        <div className="flex flex-wrap items-center gap-3">
          <input
            id={inputId}
            type="file"
            // The picker offers what the API will take; the bytes still decide. No `capture`
            // attribute: a student with a saved photo should not be forced to open a camera.
            accept={ACCEPTS[kind]}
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
            {busy ? 'Uploading...' : document ? copy.replace : copy.label}
          </label>
          <p className="text-xs text-ink-muted">
            {FORMAT_HINT[kind]}, up to {MAX_DOCUMENT_BYTES_DESCRIPTION}.
          </p>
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
          {label} uploaded - version {uploadedVersion} is now on file.
        </p>
      ) : null}
    </div>
  );
}
