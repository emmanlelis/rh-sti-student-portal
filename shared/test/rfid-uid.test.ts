import { describe, expect, it } from 'vitest';

import {
  deriveRfidDisplayState,
  formatRfidUidForDisplay,
  normalizeRfidUid,
} from '../src/rfid-uid.js';

/**
 * These cases are the same physical card written five different ways. If any of
 * them normalise differently, duplicate-assignment detection silently breaks.
 */
describe('normalizeRfidUid', () => {
  const canonical = '04A89123';

  it.each([
    ['04:a8:91:23', canonical],
    ['04-A8-91-23', canonical],
    ['RFID-04-A8-91-23', canonical],
    ['04a89123', canonical],
    ['  04A8 9123  ', canonical],
    ['04.a8.91.23', canonical],
  ])('collapses %s to %s', (input, expected) => {
    const result = normalizeRfidUid(input);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.uid).toBe(expected);
  });

  it('rejects an empty value', () => {
    expect(normalizeRfidUid('   ')).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('rejects characters that are not hexadecimal', () => {
    expect(normalizeRfidUid('04A8-912Z')).toMatchObject({
      ok: false,
      reason: 'invalid_characters',
    });
  });

  it('rejects implausibly short input, which usually means a truncated paste', () => {
    expect(normalizeRfidUid('04A')).toMatchObject({ ok: false, reason: 'too_short' });
  });

  it('rejects input longer than 20 bytes', () => {
    expect(normalizeRfidUid('A'.repeat(42))).toMatchObject({ ok: false, reason: 'too_long' });
  });

  it('keeps the original text for audit purposes', () => {
    const result = normalizeRfidUid('rfid-04-a8-91-23');
    expect(result.ok && result.raw).toBe('rfid-04-a8-91-23');
  });
});

describe('formatRfidUidForDisplay', () => {
  it('renders byte pairs for operator screens', () => {
    expect(formatRfidUidForDisplay('04A89123')).toBe('04-A8-91-23');
  });

  it('passes through an odd-length UID rather than mis-pairing it', () => {
    expect(formatRfidUidForDisplay('12345')).toBe('12345');
  });
});

describe('deriveRfidDisplayState', () => {
  it.each([
    [{ assignmentStatus: 'active' }, 'ACTIVE'],
    [{ assignmentStatus: 'assigned' }, 'ACTIVE'],
    [{ assignmentStatus: 'lost' }, 'LOST'],
    [{ assignmentStatus: 'replaced' }, 'REPLACED'],
    [{ assignmentStatus: 'disabled' }, 'DISABLED'],
    [{ assignmentStatus: 'deactivated' }, 'DEACTIVATED'],
    [{ assignmentStatus: null, stockStatus: 'in_stock' }, 'UNASSIGNED'],
  ])('maps %o to %s', (input, expected) => {
    expect(deriveRfidDisplayState(input)).toBe(expected);
  });
});
