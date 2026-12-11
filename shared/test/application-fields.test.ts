import { describe, expect, it } from 'vitest';

import {
  APPLICATION_INFORMATION_FIELDS,
  APPLICATION_TEXT_LIMITS,
  isApplicationTextField,
  isContactNumberFormat,
  textLimitMessage,
} from '../src/application-fields.js';
import { phoneSchema } from '../src/identifiers.js';

/**
 * The form-side half of the application field contract.
 *
 * A browser check is only worth having if it never refuses what the API would accept - a
 * student blocked by a client rule has no way to submit at all. These tests pin that
 * relationship against the real schemas rather than against a comment saying it holds.
 *
 * The contact number is a shared pattern object, so parity is exact.
 */

const PHONE_CASES = [
  '09171234567',
  '+63 917 123 4567',
  '+63-917-123-4567',
  '1234567',
  'abc 1234567',
  '(02) 8123 4567',
  '12345',
  '',
];

describe('application field contract', () => {
  it('names every editable information field exactly once', () => {
    expect([...APPLICATION_INFORMATION_FIELDS]).toEqual([
      'grade',
      'section',
      'track',
      'cluster',
      'address',
      'contactNumber',
    ]);
    expect(new Set(APPLICATION_INFORMATION_FIELDS).size).toBe(
      APPLICATION_INFORMATION_FIELDS.length,
    );
  });

  it('gives every text field a positive character limit', () => {
    for (const field of APPLICATION_INFORMATION_FIELDS) {
      if (!isApplicationTextField(field)) continue;
      expect(APPLICATION_TEXT_LIMITS[field]).toBeGreaterThan(0);
      expect(textLimitMessage(field)).toContain(String(APPLICATION_TEXT_LIMITS[field]));
    }
    // The contact number is judged by its format, so it has no length limit of its own.
    expect(isApplicationTextField('contactNumber')).toBe(false);
    // The section is typed, so a ceiling is exactly what governs it.
    expect(isApplicationTextField('section')).toBe(true);
    // The programme is chosen off a list, so no character ceiling is what governs it.
    expect(isApplicationTextField('grade')).toBe(false);
    expect(isApplicationTextField('track')).toBe(false);
    expect(isApplicationTextField('cluster')).toBe(false);
  });

  it('judges a contact number with the same rule the API uses', () => {
    for (const value of PHONE_CASES) {
      const serverAccepts = phoneSchema.safeParse(value).success;
      expect(isContactNumberFormat(value), value).toBe(serverAccepts);
    }
  });

  it('trims before judging, the way the request schemas do', () => {
    expect(isContactNumberFormat(' 09171234567 ')).toBe(true);
  });
});
