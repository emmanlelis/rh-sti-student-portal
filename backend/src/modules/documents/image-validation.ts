import { createHash } from 'node:crypto';

import {
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_PIXELS,
  type AllowedImageMimeType,
  type DocumentMimeType,
} from '@rh-sti/shared';

import { unprocessable } from '../../http/errors.js';

/**
 * Byte-level file inspection for uploads (requirement 5: "validate file type",
 * "validate reasonable file size").
 *
 * The client's `Content-Type` and filename are treated as a hint from an untrusted
 * party and never as the answer: a `.jpg` whose bytes are a GIF, an `.png` whose bytes
 * are an HTML script, and a renamed executable all have to be refused. The checks below
 * read the signature and the header that carries the dimensions, so what the database
 * records as `mime_type` is what the bytes actually are.
 *
 * Two questions are answered here, at two levels of generosity. {@link validateImage} is what a
 * photograph or a signature has to survive - images only, because those two files are drawn on a
 * card. {@link validateAffidavit} is the same guard for the one document a school asks for as a
 * page of paper, which accepts a PDF beside a scan of that page and gives up the pixel ceiling
 * because a page has no pixels to exceed.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d];

/** What `student_documents` records about the bytes it now points at. */
export type ValidatedUpload = {
  readonly mimeType: DocumentMimeType;
  /** Extension stored in the generated key, derived from the bytes - never from the upload name. */
  readonly extension: 'jpg' | 'png' | 'pdf';
  /** Pixels for an image. A PDF carries zeroes, which is the answer `student_documents` accepts. */
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly sha256: string;
};

/** An image measurement always comes with the image, which is what makes this narrower than above. */
export type ValidatedImage = ValidatedUpload & {
  readonly mimeType: AllowedImageMimeType;
  readonly extension: 'jpg' | 'png';
};

/** Only used to word the rejection; a recognised-but-unwanted format is not accepted. */
const KNOWN_REJECTED_FORMATS: readonly {
  readonly magic: readonly number[];
  readonly name: string;
}[] = [
  { magic: [0x47, 0x49, 0x46, 0x38], name: 'GIF' },
  { magic: [0x42, 0x4d], name: 'BMP' },
  { magic: [0x25, 0x50, 0x44, 0x46], name: 'PDF' },
  { magic: [0x50, 0x4b, 0x03, 0x04], name: 'ZIP or DOCX' },
  { magic: [0x49, 0x49, 0x2a, 0x00], name: 'TIFF' },
  { magic: [0x4d, 0x4d, 0x00, 0x2a], name: 'TIFF' },
  { magic: [0x3c, 0x3f, 0x78, 0x6d, 0x6c], name: 'XML, possibly SVG' },
  { magic: [0x3c, 0x73, 0x76, 0x67], name: 'SVG' },
];

function reject(message: string): never {
  throw unprocessable('The uploaded image cannot be accepted.', [{ path: 'file', message }]);
}

function startsWith(buffer: Buffer, bytes: readonly number[]): boolean {
  return buffer.length >= bytes.length && bytes.every((byte, index) => buffer[index] === byte);
}

function nameOfRejectedFormat(buffer: Buffer): string | null {
  for (const known of KNOWN_REJECTED_FORMATS) {
    if (startsWith(buffer, known.magic)) return known.name;
  }
  return null;
}

/**
 * Markers that carry no length field: TEM, RST0-RST7, SOI and EOI.
 *
 * Deliberately not the whole 0xD0-0xDF block. SOS (0xDA), DQT (0xDB), DNL (0xDC), DRI (0xDD),
 * DHP (0xDE) and EXP (0xDF) also sit in that range and every one of them is length-prefixed - and
 * a real encoder puts DQT in front of the frame header. Reading the range as standalone made the
 * walk step two bytes forward from the DQT marker into its own length field, so the next byte was
 * a quantisation value rather than 0xff, and every photograph a camera or a phone produced was
 * refused as structurally invalid.
 */
const STANDALONE_MARKERS: ReadonlySet<number> = new Set([
  0x01, // TEM
  0xd0,
  0xd1,
  0xd2,
  0xd3,
  0xd4,
  0xd5,
  0xd6,
  0xd7, // RST0 - RST7
  0xd8, // SOI
  0xd9, // EOI
]);

/**
 * JPEG: SOI marker, then a walk through the segments until a start-of-frame carries the
 * dimensions. A file that ends without EOI was cut off in transit, and half a photo must
 * not become somebody's ID image.
 */
function inspectJpeg(buffer: Buffer): { width: number; height: number } {
  let offset = 2;
  let dimensions: { width: number; height: number } | null = null;

  while (offset + 1 < buffer.length) {
    if (buffer[offset] !== 0xff) reject('The JPEG structure is not valid beyond the header.');

    // T.81 allows any number of 0xFF fill bytes in front of a marker, so the marker is the last
    // 0xff of the run and the code byte is the one after it.
    let markerStart = offset;
    while (markerStart + 1 < buffer.length && buffer[markerStart + 1] === 0xff) markerStart += 1;

    const marker = buffer[markerStart + 1] ?? 0;
    if (marker === 0x00) reject('The JPEG structure is not valid beyond the header.');

    if (STANDALONE_MARKERS.has(marker)) {
      // The image proper is over; anything an encoder left after it is padding.
      if (marker === 0xd9) break;
      offset = markerStart + 2;
      continue;
    }

    if (markerStart + 4 > buffer.length) reject('The JPEG is incomplete.');
    const segmentLength = buffer.readUInt16BE(markerStart + 2);
    if (segmentLength < 2) reject('The JPEG structure is not valid beyond the header.');

    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

    if (isStartOfFrame) {
      if (markerStart + 9 > buffer.length) reject('The JPEG is incomplete.');
      const height = buffer.readUInt16BE(markerStart + 5);
      const width = buffer.readUInt16BE(markerStart + 7);
      if (width === 0 || height === 0) reject('The JPEG declares no dimensions.');
      dimensions = { width, height };
      break;
    }

    // Scan data has no structure to walk, so reaching it without a frame header means there is
    // no frame to read dimensions from - say that, rather than misjudge the compressed bytes.
    if (marker === 0xda) reject('The JPEG contains no image frame.');

    offset = markerStart + 2 + segmentLength;
  }

  if (!dimensions) reject('The JPEG contains no image frame.');

  // EOI must appear near the end. Some cameras pad a few bytes after it, so the search
  // covers a short tail rather than only the last two bytes - but a file truncated by a
  // dropped connection has no EOI anywhere and is refused.
  const tail = buffer.subarray(Math.max(0, buffer.length - 64));
  let hasEndOfImage = false;
  for (let index = 0; index + 1 < tail.length; index += 1) {
    if (tail[index] === 0xff && tail[index + 1] === 0xd9) {
      hasEndOfImage = true;
      break;
    }
  }
  if (!hasEndOfImage) {
    reject('The JPEG is incomplete - it may have been cut off during upload.');
  }

  return dimensions;
}

/** PNG: fixed signature, then IHDR with big-endian width and height. */
function inspectPng(buffer: Buffer): { width: number; height: number } {
  if (buffer.length < 24) reject('The PNG is incomplete.');
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') reject('The PNG has no header chunk.');

  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width === 0 || height === 0) reject('The PNG declares no dimensions.');

  return { width, height };
}

/** The two questions every uploaded file answers before its bytes are looked at. */
function checkCeiling(buffer: Buffer, label: string): void {
  if (buffer.length === 0) {
    reject(`${label} is empty - choose a file to upload.`);
  }
  if (buffer.length > MAX_DOCUMENT_BYTES) {
    reject(
      `${label} is larger than the limit of ${Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024))} MB.`,
    );
  }
}

function digestOf(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function validateImage(buffer: Buffer, label: string): ValidatedImage {
  checkCeiling(buffer, label);

  let mimeType: AllowedImageMimeType;
  let extension: 'jpg' | 'png';
  let dimensions: { width: number; height: number };

  if (startsWith(buffer, PNG_SIGNATURE)) {
    mimeType = 'image/png';
    extension = 'png';
    dimensions = inspectPng(buffer);
  } else if (startsWith(buffer, JPEG_SIGNATURE)) {
    mimeType = 'image/jpeg';
    extension = 'jpg';
    dimensions = inspectJpeg(buffer);
  } else {
    const known = nameOfRejectedFormat(buffer);
    reject(
      known
        ? `${label} is a ${known} file. Only JPG or PNG images are accepted.`
        : `${label} is not a readable JPG or PNG image.`,
    );
  }

  const pixels = dimensions.width * dimensions.height;
  if (pixels > MAX_IMAGE_PIXELS) {
    reject(
      `${label} measures ${dimensions.width} x ${dimensions.height} pixels, which is too large to display safely.`,
    );
  }

  return {
    mimeType,
    extension,
    width: dimensions.width,
    height: dimensions.height,
    sizeBytes: buffer.length,
    sha256: digestOf(buffer),
  };
}

/**
 * The trailer every writer of PDF puts down.
 *
 * A PDF's object tree is read backwards from the end of the file, so `%%EOF` is not decoration: a
 * scan that stopped halfway through the upload carries a header, would satisfy a MIME sniff and
 * would open as nothing in the reviewer's viewer. Refusing it here is the same judgement the JPEG
 * walk makes about a missing EOI marker, made on the one piece of structure a PDF header discloses.
 */
function inspectPdf(buffer: Buffer, label: string): void {
  // The caller proved the five signature bytes; a version number is the next thing a reader needs.
  if (!/^%PDF-\d/.test(buffer.subarray(0, 8).toString('ascii'))) {
    reject(`${label} does not declare a PDF version.`);
  }
  if (
    !buffer
      .subarray(Math.max(0, buffer.length - 1024))
      .toString('latin1')
      .includes('%%EOF')
  ) {
    reject(`${label} is incomplete - it may have been cut off during upload.`);
  }
}

/**
 * The affidavit of loss a student files against a lost card: a PDF, or a picture of the signed page.
 *
 * An image inside an affidavit is not drawn on a card, so the pixel ceiling that protects the
 * card renderer has nothing to protect here - but the byte ceiling still does, and the image still
 * has to be a readable image, so the two branches share {@link validateImage} rather than
 * reimplementing it. A PDF answers zero for width and height, which is what
 * `student_documents_dimensions_sane` was widened to accept and what no image ever answers.
 */
export function validateAffidavit(buffer: Buffer, label: string): ValidatedUpload {
  checkCeiling(buffer, label);

  if (startsWith(buffer, PDF_SIGNATURE)) {
    inspectPdf(buffer, label);
    return {
      mimeType: 'application/pdf',
      extension: 'pdf',
      width: 0,
      height: 0,
      sizeBytes: buffer.length,
      sha256: digestOf(buffer),
    };
  }

  if (startsWith(buffer, PNG_SIGNATURE) || startsWith(buffer, JPEG_SIGNATURE)) {
    return validateImage(buffer, label);
  }

  const known = nameOfRejectedFormat(buffer);
  reject(
    known
      ? `${label} is a ${known} file. Attach a PDF or a JPG or PNG scan of the signed page.`
      : `${label} is not a readable PDF, JPG or PNG file.`,
  );
}
