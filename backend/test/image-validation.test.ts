import { MAX_DOCUMENT_BYTES, MAX_IMAGE_PIXELS } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import { AppError } from '../src/http/errors.js';
import { validateImage } from '../src/modules/documents/image-validation.js';
import {
  bmpBuffer,
  executableBuffer,
  gifBuffer,
  jpegBuffer,
  pdfBuffer,
  pngBuffer,
  svgBuffer,
  truncatedJpegBuffer,
} from './support/image-fixtures.js';

/**
 * Requirement 5 and 17: the bytes decide what a file is.
 *
 * Every case below pairs a claim with bytes that contradict it, because that is the actual
 * attack and the actual accident - a renamed GIF, a truncated upload, a file that is not an
 * image at all. The assertions are on the reported reason, not only on the rejection, so a
 * validator that refuses everything for the wrong reason still fails here.
 */

function rejectionMessage(input: Buffer, label = 'The photograph'): string {
  try {
    validateImage(input, label);
  } catch (error) {
    if (error instanceof AppError) return error.message + JSON.stringify(error.details);
    throw error;
  }
  return '';
}

describe('image validation', () => {
  it('accepts a PNG and reports the dimensions the header carries', () => {
    const image = validateImage(pngBuffer(120, 150), 'The photograph');

    expect(image).toMatchObject({
      mimeType: 'image/png',
      extension: 'png',
      width: 120,
      height: 150,
      sizeBytes: pngBuffer(120, 150).length,
    });
    expect(image.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts a JPEG and reads its dimensions from the start-of-frame marker', () => {
    const image = validateImage(jpegBuffer(300, 400), 'The signature');

    expect(image).toMatchObject({
      mimeType: 'image/jpeg',
      extension: 'jpg',
      width: 300,
      height: 400,
    });
  });

  it('hashes identical bytes identically and different bytes differently', () => {
    expect(validateImage(pngBuffer(10, 10), 'a').sha256).toBe(
      validateImage(pngBuffer(10, 10), 'b').sha256,
    );
    expect(validateImage(pngBuffer(10, 10), 'a').sha256).not.toBe(
      validateImage(pngBuffer(11, 10), 'a').sha256,
    );
  });

  it('refuses a GIF, however it was named', () => {
    expect(rejectionMessage(gifBuffer())).toContain('GIF');
  });

  it('refuses a BMP, a PDF and an executable', () => {
    expect(rejectionMessage(bmpBuffer())).toContain('BMP');
    expect(rejectionMessage(pdfBuffer())).toContain('PDF');
    expect(rejectionMessage(executableBuffer())).toContain('not a readable JPG or PNG');
  });

  it('refuses SVG, which is markup a browser is willing to run', () => {
    expect(rejectionMessage(svgBuffer())).toContain('SVG');
  });

  it('refuses a JPEG that never reached its end-of-image marker', () => {
    expect(rejectionMessage(truncatedJpegBuffer())).toContain('cut off');
  });

  it('refuses an empty body instead of storing nothing under a real key', () => {
    expect(rejectionMessage(Buffer.alloc(0))).toContain('empty');
  });

  it('refuses a file larger than the shared ceiling', () => {
    const oversized = Buffer.concat([
      pngBuffer(10, 10),
      Buffer.alloc(MAX_DOCUMENT_BYTES - pngBuffer(10, 10).length + 1, 0x20),
    ]);
    expect(oversized.length).toBeGreaterThan(MAX_DOCUMENT_BYTES);

    expect(rejectionMessage(oversized)).toContain('larger than the limit');
  });

  it('refuses an image whose declared pixel count is too large to decode safely', () => {
    // 40000 x 40000 is 1.6 billion pixels; the header is a claim, and decoding on the
    // other side of that claim is the denial of service.
    const absurd = pngBuffer(1, 1);
    absurd.writeUInt32BE(MAX_IMAGE_PIXELS + 1, 16);

    expect(rejectionMessage(absurd)).toContain('too large to display');
  });

  it('reports the rejection as an unprocessable request on the file field', () => {
    try {
      validateImage(gifBuffer(), 'The signature');
      expect.unreachable('a GIF should not validate');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).details?.[0]).toMatchObject({ path: 'file' });
    }
  });

  it('uses the label so a photo failure does not read like a signature failure', () => {
    expect(rejectionMessage(gifBuffer(), 'The signature')).toContain('signature is a GIF');
    expect(rejectionMessage(gifBuffer(), 'The photograph')).toContain('photograph is a GIF');
  });
});
