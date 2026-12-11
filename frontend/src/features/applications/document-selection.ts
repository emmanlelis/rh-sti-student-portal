import {
  AFFIDAVIT_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_PIXELS,
  type AffidavitMimeType,
  type AllowedImageMimeType,
  type UploadableDocumentType,
} from '@rh-sti/shared';

/**
 * The client half of the photograph, signature and affidavit checks (requirement 5: validate type,
 * size and format).
 *
 * These functions exist to save a student a wasted round trip on a phone connection, and
 * nothing more. The API re-runs every one of them on the bytes it actually received, because
 * a browser can be told to say anything at all - which is why the declared `Content-Type` is
 * only ever a hint here, exactly as it is on the server, and the signature of the first bytes
 * decides what the file is claimed to be.
 *
 * Everything is pure and takes plain numbers: a `File` only appears in the component, so the
 * rules can be tested without a browser.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_START = [0xff, 0xd8, 0xff];
/** `%PDF` - the four bytes that begin every PDF file, whatever its extension claims. */
const PDF_START = [0x25, 0x50, 0x44, 0x46];

export const DOCUMENT_KIND_LABELS: Record<UploadableDocumentType, string> = {
  photo: 'The photograph',
  signature: 'The signature',
  affidavit: 'The affidavit of loss',
};

export type SelectionIssueCode = 'empty' | 'too_large' | 'not_image' | 'too_many_pixels';

export type SelectionIssue = {
  readonly code: SelectionIssueCode;
  readonly message: string;
};

/**
 * What the browser told us about the chosen file, plus the few bytes that settle the argument.
 *
 * The declared MIME type is deliberately not part of this: a file picker reports what the
 * operating system guessed from the extension, and a renamed GIF would then be believed. The
 * signature of the first bytes is the only thing here that decides anything.
 */
export type SelectionProbe = {
  readonly sizeBytes: number;
  readonly firstBytes: Uint8Array;
};

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return (
    bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte)
  );
}

/**
 * The format the first bytes claim, or `null` when they claim something this system does not
 * take - which includes SVG, because markup that a browser will happily render is not a photo.
 */
export function sniffImageFormat(firstBytes: Uint8Array): AllowedImageMimeType | null {
  if (startsWith(firstBytes, PNG_SIGNATURE)) return 'image/png';
  if (startsWith(firstBytes, JPEG_START)) return 'image/jpeg';
  return null;
}

/**
 * What the affidavit slot accepts: the PDF a word processor or a scanner produces, or a picture
 * of the signed page.
 */
export function sniffDocumentFormat(firstBytes: Uint8Array): AffidavitMimeType | null {
  if (startsWith(firstBytes, PDF_START)) return 'application/pdf';
  return sniffImageFormat(firstBytes);
}

/** The sentence a file that is not what this slot takes is refused with. */
function refusedMessage(kind: UploadableDocumentType, label: string): string {
  return kind === 'affidavit'
    ? `${label} must be a PDF file, or a JPG or PNG scan of the signed page.`
    : `${label} must be a JPG or PNG image taken from a camera or a scanner.`;
}

/**
 * A file that may be uploaded, or the reason it may not.
 *
 * Checked in the order a student would want to be told: nothing chosen, far too big (the
 * server will refuse the request before it even buffers the body), then not a file this slot
 * takes at all.
 */
export function checkSelection(
  kind: UploadableDocumentType,
  probe: SelectionProbe,
): SelectionIssue | null {
  const label = DOCUMENT_KIND_LABELS[kind];

  if (probe.sizeBytes === 0) {
    return { code: 'empty', message: `${label} is empty - choose a file to upload.` };
  }

  if (probe.sizeBytes > MAX_DOCUMENT_BYTES) {
    return {
      code: 'too_large',
      message: `${label} is larger than the limit of ${Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024))} MB.`,
    };
  }

  const isAffidavit = kind === 'affidavit';
  const format = isAffidavit
    ? sniffDocumentFormat(probe.firstBytes)
    : sniffImageFormat(probe.firstBytes);
  const accepted: readonly string[] = isAffidavit ? AFFIDAVIT_MIME_TYPES : ALLOWED_IMAGE_MIME_TYPES;

  if (format === null || !accepted.includes(format)) {
    return { code: 'not_image', message: refusedMessage(kind, label) };
  }

  return null;
}

/**
 * The decompression-bomb guard, on pixels rather than bytes.
 *
 * The dimensions come from the decoded image rather than from a header the browser will not
 * hand over, so the component reads them with `createImageBitmap` and this decides.
 */
export function checkDimensions(
  kind: UploadableDocumentType,
  width: number,
  height: number,
): SelectionIssue | null {
  if (width > 0 && height > 0 && width * height > MAX_IMAGE_PIXELS) {
    return {
      code: 'too_many_pixels',
      message: `${DOCUMENT_KIND_LABELS[kind]} measures ${width} x ${height} pixels, which is too large to display safely.`,
    };
  }
  return null;
}
