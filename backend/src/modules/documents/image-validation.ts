import { createHash } from 'node:crypto';

import { MAX_DOCUMENT_BYTES, MAX_IMAGE_PIXELS, type AllowedImageMimeType } from '@rh-sti/shared';

import { unprocessable } from '../../http/errors.js';

/**
 * Byte-level image inspection for uploads (requirement 5: "validate file type",
 * "validate reasonable file size").
 *
 * The client's `Content-Type` and filename are treated as a hint from an untrusted
 * party and never as the answer: a `.jpg` whose bytes are a GIF, an `.png` whose bytes
 * are an HTML script, and a renamed executable all have to be refused. The checks below
 * read the signature and the header that carries the dimensions, so what the database
 * records as `mime_type` is what the bytes actually are.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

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

export type ValidatedImage = {
  readonly mimeType: AllowedImageMimeType;
  /** Extension stored in the generated key, derived from the bytes - never from the upload name. */
  readonly extension: 'jpg' | 'png';
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly sha256: string;
};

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
 * JPEG: SOI marker, then a walk through the segments until a start-of-frame carries the
 * dimensions. A file that ends without EOI was cut off in transit, and half a photo must
 * not become somebody's ID image.
 */
function inspectJpeg(buffer: Buffer): { width: number; height: number } {
  let offset = 2;
  let dimensions: { width: number; height: number } | null = null;

  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) reject('The JPEG structure is not valid beyond the header.');

    const marker = buffer[offset + 1] ?? 0;

    // Standalone markers (TEM, RSTn, SOI, EOI) carry no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xdf)) {
      offset += 2;
      continue;
    }

    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2) reject('The JPEG structure is not valid beyond the header.');

    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

    if (isStartOfFrame) {
      if (offset + 9 > buffer.length) reject('The JPEG is incomplete.');
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      if (width === 0 || height === 0) reject('The JPEG declares no dimensions.');
      dimensions = { width, height };
      break;
    }

    offset += 2 + segmentLength;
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

export function validateImage(buffer: Buffer, label: string): ValidatedImage {
  if (buffer.length === 0) {
    reject(`${label} is empty - choose a file to upload.`);
  }
  if (buffer.length > MAX_DOCUMENT_BYTES) {
    reject(
      `${label} is larger than the limit of ${Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024))} MB.`,
    );
  }

  let mimeType: AllowedImageMimeType;
  let extension: 'jpg' | 'png';
  let dimensions: { width: number; height: number };

  if (startsWith(buffer, PNG_SIGNATURE)) {
    mimeType = 'image/png';
    extension = 'png';
    dimensions = inspectPng(buffer);
  } else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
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
    sha256: createHash('sha256').update(buffer).digest('hex'),
  };
}
