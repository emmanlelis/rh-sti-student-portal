import { MAX_DOCUMENT_BYTES, MAX_IMAGE_PIXELS } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import { AppError } from '../src/http/errors.js';
import { validateAffidavit, validateImage } from '../src/modules/documents/image-validation.js';
import {
  bmpBuffer,
  executableBuffer,
  gifBuffer,
  jpegBuffer,
  jpegWithFillBytes,
  pdfBuffer,
  pngBuffer,
  signedPdfBuffer,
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

  it('walks past the quantisation table, which is where a real photo puts one', () => {
    // The regression: DQT (0xdb) sits in the 0xd0-0xdf range alongside the standalone RST markers.
    // Treating the range as standalone stepped into DQT's own length field and reported a valid
    // camera JPEG as structurally broken, so this fixture is deliberately ordered like libjpeg's.
    const whole = jpegBuffer(640, 480);
    expect(whole.indexOf(Buffer.from([0xff, 0xdb]))).toBeLessThan(
      whole.indexOf(Buffer.from([0xff, 0xc0])),
    );

    expect(validateImage(whole, 'The photograph')).toMatchObject({ width: 640, height: 480 });
  });

  it('accepts the 0xFF fill bytes T.81 allows in front of a marker', () => {
    expect(validateImage(jpegWithFillBytes(200, 300), 'The photograph')).toMatchObject({
      width: 200,
      height: 300,
    });
  });

  it('refuses scan data that began without any frame header', () => {
    const whole = jpegBuffer(120, 150);
    const sos = whole.indexOf(Buffer.from([0xff, 0xda]));
    const withoutFrame = Buffer.concat([
      whole.subarray(0, whole.indexOf(Buffer.from([0xff, 0xc0]))),
      Buffer.from([0xff, 0xdb, 0x00, 0x04, 0x00, 0x01]),
      whole.subarray(sos),
    ]);

    expect(rejectionMessage(withoutFrame)).toContain('no image frame');
  });

  it('refuses a segment whose declared length points into the middle of nothing', () => {
    const whole = jpegBuffer(120, 150);
    const dqt = whole.indexOf(Buffer.from([0xff, 0xdb]));
    const lyingLength = Buffer.from(whole);
    lyingLength.writeUInt16BE(4, dqt + 2); // four, when the table holds sixty-seven

    expect(rejectionMessage(lyingLength)).toContain('not valid beyond the header');
  });

  it('accepts a JPEG whose end-of-image marker is followed by a short pad', () => {
    const whole = Buffer.concat([jpegBuffer(120, 150), Buffer.alloc(8, 0x00)]);

    expect(validateImage(whole, 'The photograph')).toMatchObject({ width: 120, height: 150 });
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

function affidavitRejection(input: Buffer): string {
  try {
    validateAffidavit(input, 'The affidavit of loss');
  } catch (error) {
    if (error instanceof AppError) return error.message + JSON.stringify(error.details);
    throw error;
  }
  return '';
}

describe('affidavit validation', () => {
  /** The affidavit is the one upload that may be a page rather than a picture of one. */
  it('accepts a complete PDF and measures it as having no pixels', () => {
    const file = validateAffidavit(signedPdfBuffer(), 'The affidavit of loss');

    expect(file).toMatchObject({
      mimeType: 'application/pdf',
      extension: 'pdf',
      width: 0,
      height: 0,
      sizeBytes: signedPdfBuffer().length,
    });
    expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('sends a scan of the signed page through the image rules unchanged', () => {
    expect(validateAffidavit(jpegBuffer(300, 400), 'The affidavit')).toMatchObject({
      mimeType: 'image/jpeg',
      extension: 'jpg',
      width: 300,
      height: 400,
    });
    expect(validateAffidavit(pngBuffer(120, 150), 'The affidavit').mimeType).toBe('image/png');
  });

  it('refuses a PDF whose trailer never arrived, which is a cut-off upload', () => {
    // `pdfBuffer()` is a header and a body with no `%%EOF`: the file a student attached from a
    // download that stopped halfway. A viewer would open it as a broken page.
    expect(affidavitRejection(pdfBuffer())).toContain('incomplete');
  });

  it('refuses a header whose signature is not followed by a version', () => {
    // `%PDF-` alone satisfies the signature sniff; without a digit there is no reader that can
    // be picked, and the file is bytes shaped like a document rather than a document.
    const noVersion = Buffer.concat([
      Buffer.from('%PDF-x\n', 'ascii'),
      Buffer.alloc(32, 0x20),
      Buffer.from('\n%%EOF\n', 'ascii'),
    ]);
    expect(affidavitRejection(noVersion)).toContain('does not declare a PDF version');
  });

  it('refuses a word-processing file, and says what to attach instead', () => {
    const doc = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), Buffer.alloc(40, 0x00)]);
    expect(affidavitRejection(doc)).toContain('not a readable PDF, JPG or PNG');
    expect(affidavitRejection(gifBuffer())).toContain('Attach a PDF or a JPG or PNG scan');
  });

  it('holds the affidavit to the byte ceiling and to no pixel ceiling for a page', () => {
    const oversized = Buffer.concat([
      signedPdfBuffer(),
      Buffer.alloc(MAX_DOCUMENT_BYTES - signedPdfBuffer().length + 1, 0x20),
    ]);
    expect(affidavitRejection(oversized)).toContain('larger than the limit');
    expect(affidavitRejection(Buffer.alloc(0))).toContain('empty');
  });

  it('still refuses an oversized scan, because the ceiling is about the request, not the format', () => {
    const oversized = Buffer.concat([
      pngBuffer(10, 10),
      Buffer.alloc(MAX_DOCUMENT_BYTES - pngBuffer(10, 10).length + 1, 0x20),
    ]);
    expect(affidavitRejection(oversized)).toContain('larger than the limit');
  });

  it('reports the rejection as an unprocessable request on the file field', () => {
    try {
      validateAffidavit(gifBuffer(), 'The affidavit of loss');
      expect.unreachable('a GIF should not validate as an affidavit');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).details?.[0]).toMatchObject({ path: 'file' });
    }
  });
});
