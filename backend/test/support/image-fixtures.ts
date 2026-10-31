import { deflateSync } from 'node:zlib';

/**
 * Byte fixtures for the image validator.
 *
 * These are built from the header layout the validator reads, not copied from a camera,
 * so a test can say "a 12000x12000 JPEG" without committing a two-megabyte file. The
 * consequence is worth stating: a synthesized file proves the parser accepts the
 * structure, not that a browser can decode the pixels. The shapes below are what a real
 * encoder produces for the parts that matter - signature, chunk order, marker order -
 * and `pngBuffer()` goes further by carrying a genuine, decodable IDAT.
 */

const CRC_POLYNOMIAL = 0xedb88320;
const crcTable = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? (CRC_POLYNOMIAL ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

/** PNG chunks are checksummed; a real reader rejects a chunk that lies about its bytes. */
function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = (crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0;
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');

  const body = Buffer.concat([head, data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body.subarray(4)), 0);
  return Buffer.concat([body, tail]);
}

/** A greyscale image of the requested size that any PNG decoder can actually open. */
export function pngBuffer(width = 120, height = 150): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // colour type: greyscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0; // compression/filter/interlace

  // Filter byte 0 then `width` pixels per scanline.
  const raw = Buffer.alloc(height * (width + 1), 0x40);
  for (let y = 0; y < height; y += 1) raw[y * (width + 1)] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * SOI, a JFIF APP0 segment, one start-of-frame carrying the dimensions, then EOI. The
 * scan data is empty: the validator's job is the marker walk and the completeness check,
 * neither of which reads entropy-coded bytes.
 */
export function jpegBuffer(width = 120, height = 150): Buffer {
  const app0 = Buffer.from([
    0xff,
    0xe0,
    0x00,
    0x10, // marker + length 16
    ...Buffer.from('JFIF\0', 'ascii'),
    0x01,
    0x01, // version 1.1
    0x00, // unit: none
    0x00,
    0x48,
    0x00,
    0x48, // 72 x 72 dpi
    0x00,
    0x00, // no thumbnail
  ]);

  const sof0 = Buffer.alloc(17);
  sof0.writeUInt8(0xff, 0);
  sof0.writeUInt8(0xc0, 1);
  sof0.writeUInt16BE(15, 2); // segment length counts itself but not the marker
  sof0.writeUInt8(8, 4); // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0.writeUInt8(1, 9); // component count
  sof0.writeUInt8(0, 10);
  sof0.writeUInt8(0x11, 11);
  sof0.writeUInt8(0, 12);

  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff]),
    app0.subarray(1), // keep the 0xff that closes the SOI marker
    sof0,
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** Truncated mid-file: a dropped upload must not be mistaken for a complete photo. */
export function truncatedJpegBuffer(): Buffer {
  const whole = jpegBuffer();
  return whole.subarray(0, whole.length - 4);
}

export function gifBuffer(): Buffer {
  return Buffer.concat([
    Buffer.from('GIF89a', 'ascii'),
    Buffer.from([0x01, 0x00, 0x01, 0x00, 0x84, 0x00, 0x00]),
    Buffer.alloc(48, 0x20),
    Buffer.from([0x3b]),
  ]);
}

export function bmpBuffer(): Buffer {
  return Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x36, 0x00]);
}

/** The payload an upload form can actually carry: `<svg>` is script in most browsers. */
export function svgBuffer(): Buffer {
  return Buffer.from('<?xml version="1.0"?><svg xmlns="x" width="10" height="10"></svg>', 'utf8');
}

export function pdfBuffer(): Buffer {
  return Buffer.concat([Buffer.from('%PDF-1.4\n', 'ascii'), Buffer.alloc(64, 0x20)]);
}

export function executableBuffer(): Buffer {
  return Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(120, 0x00)]);
}
