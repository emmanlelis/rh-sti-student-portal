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

  it('round-trips back through the normaliser, so what a screen shows searches', () => {
    // The register's search box canonicalises what is typed into it, so the number an operator reads
    // off a row - separators and all - has to find the card it names.
    expect(normalizeRfidUid(formatRfidUidForDisplay('04A89123'))).toMatchObject({
      ok: true,
      uid: '04A89123',
    });
  });
});

describe('deriveRfidDisplayState', () => {
  it.each([
    [{ assignmentStatus: 'assigned' }, 'ACTIVE'],
    [{ assignmentStatus: 'lost' }, 'LOST'],
    [{ assignmentStatus: 'replaced' }, 'REPLACED'],
    [{ assignmentStatus: 'retired' }, 'RETIRED'],
    [{ assignmentStatus: null, stockStatus: 'in_stock' }, 'UNASSIGNED'],
    [{ assignmentStatus: null, stockStatus: 'visitor_pass' }, 'VISITOR_PASS'],
    [{ assignmentStatus: null, stockStatus: 'assigned' }, 'ACTIVE'],
    // Switched off is not gone: the student is still named on it, and the one fact the office acted
    // to record is the one this label has to carry (owner's ruling of 2026-11-23).
    [{ assignmentStatus: null, stockStatus: 'disabled' }, 'DISABLED'],
    [{ assignmentStatus: null, stockStatus: 'lost' }, 'LOST'],
    [{ assignmentStatus: null, stockStatus: 'retired' }, 'RETIRED'],
    [{ assignmentStatus: null, stockStatus: 'voided' }, 'VOIDED'],
    [{}, 'UNASSIGNED'],
  ])('maps %o to %s', (input, expected) => {
    expect(deriveRfidDisplayState(input)).toBe(expected);
  });

  it('lets the assignment speak over the card when both are present', () => {
    // A replaced assignment's card has already left `assigned` in the same transaction; the label
    // still comes from the assignment, because the question asked is about the student's credential.
    expect(deriveRfidDisplayState({ assignmentStatus: 'replaced', stockStatus: 'retired' })).toBe(
      'REPLACED',
    );
  });
});
