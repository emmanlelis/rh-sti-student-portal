import { MAX_DOCUMENT_BYTES, MAX_IMAGE_PIXELS } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import {
  checkDimensions,
  checkSelection,
  sniffImageFormat,
  type SelectionProbe,
} from './document-selection';

/**
 * The browser-side half of the upload rules.
 *
 * A `File` never appears here, so the ceilings and the byte signatures can be argued about in
 * Node. What this can never prove is that the checks are honest - only that they agree with the
 * shared contract; the server re-runs them on bytes a client cannot influence.
 */

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const GIF_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const SVG_HEADER = new Uint8Array([...new TextEncoder().encode('<svg xmlns')]);

function probe(overrides: Partial<SelectionProbe> = {}): SelectionProbe {
  return { sizeBytes: 240_000, firstBytes: PNG_HEADER, ...overrides };
}

describe('what the first bytes are', () => {
  it('recognises exactly the two formats the system stores', () => {
    expect(sniffImageFormat(PNG_HEADER)).toBe('image/png');
    expect(sniffImageFormat(JPEG_HEADER)).toBe('image/jpeg');
  });

  it('calls a GIF, an SVG and nothing at all by what they are', () => {
    expect(sniffImageFormat(GIF_HEADER)).toBeNull();
    // SVG is text: accepted by a browser as an image, and therefore refused here and by the API.
    expect(sniffImageFormat(SVG_HEADER)).toBeNull();
    expect(sniffImageFormat(new Uint8Array([]))).toBeNull();
  });

  it('needs the whole signature, so a truncated header is not a PNG', () => {
    expect(sniffImageFormat(PNG_HEADER.subarray(0, 7))).toBeNull();
  });
});

describe('choosing a file', () => {
  it('takes a photograph and a signature of ordinary size', () => {
    expect(checkSelection('photo', probe())).toBeNull();
    expect(checkSelection('signature', probe({ firstBytes: JPEG_HEADER }))).toBeNull();
  });

  it('says the file is empty rather than refusing silently', () => {
    expect(checkSelection('photo', probe({ sizeBytes: 0 }))?.code).toBe('empty');
  });

  it('refuses the same ceiling the request limit and the database use', () => {
    expect(checkSelection('photo', probe({ sizeBytes: MAX_DOCUMENT_BYTES }))).toBeNull();

    const issue = checkSelection('photo', probe({ sizeBytes: MAX_DOCUMENT_BYTES + 1 }));
    expect(issue?.code).toBe('too_large');
    // The sentence names the limit in MB, the way the 413 from multer does.
    expect(issue?.message).toContain('5 MB');
  });

  it('refuses a renamed file by its bytes, not by what the picker believed', () => {
    const renamedGif = probe({ firstBytes: GIF_HEADER });
    expect(checkSelection('photo', renamedGif)?.code).toBe('not_image');
    expect(checkSelection('signature', renamedGif)?.message).toContain('The signature');
  });

  it('names which document it is complaining about', () => {
    expect(checkSelection('photo', probe({ firstBytes: SVG_HEADER }))?.message).toContain(
      'The photograph',
    );
  });
});

describe('the pixel ceiling', () => {
  it('allows an image at the shared pixel budget and refuses one past it', () => {
    const side = Math.floor(Math.sqrt(MAX_IMAGE_PIXELS));

    expect(checkDimensions('photo', side, side)).toBeNull();
    expect(checkDimensions('photo', 20_000, 20_000)?.code).toBe('too_many_pixels');
    // A 400-megapixel PNG is inside the byte ceiling, which is why bytes alone are not the guard.
    expect(400_000_000).toBeGreaterThan(MAX_IMAGE_PIXELS);
    expect(checkDimensions('signature', 20_000, 20_000)?.message).toContain('20000 x 20000');
  });

  it('does not invent a problem when the decoder reported no dimensions', () => {
    expect(checkDimensions('photo', 0, 0)).toBeNull();
  });
});
