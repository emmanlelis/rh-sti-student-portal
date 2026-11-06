import { describe, expect, it } from 'vitest';

import {
  APPLICATION_INFORMATION_FIELDS,
  APPLICATION_TEXT_LIMITS,
  isApplicationTextField,
  isContactNumberFormat,
  isSchoolEmailShape,
  textLimitMessage,
} from '../src/application-fields.js';
import { emailSchema, phoneSchema } from '../src/identifiers.js';

/**
 * The form-side half of the application field contract.
 *
 * A browser check is only worth having if it never refuses what the API would accept - a
 * student blocked by a client rule has no way to submit at all. These tests pin that
 * relationship against the real schemas rather than against a comment saying it holds.
 *
 * The contact number is a shared pattern object, so parity is exact. The email is not: the
 * client uses a shape test instead of running `z.email()` in the browser, and the invariant is
 * one-directional on purpose. It is checked over a corpus, because the one case that broke it
 * was found that way - `xn--` punycode labels end in a hyphen, which zod accepts and an
 * "every label ends on an alphanumeric" shape test refuses.
 */

const EMAIL_CASES = [
  'student@rh-sti.edu.ph',
  'a@b.co',
  'A@B.COM',
  'a.b+c@sub.example.org',
  'first.last@college.edu',
  'a@xn--bcher-kva.de',
  'a@b-.com',
  'a@b--c.de',
  'a@9.com',
  'a@b.123',
  'a@bücher.de',
  'a b@c.com',
  'a@b',
  'a@b..com',
  'a@@b.com',
  'a@b.c',
  'a@b.co.',
  'a%b@c.de',
  'x@localhost',
  'no-at-sign',
  '@b.com',
  'a@',
  '',
  'x@-bad.com',
];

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
      'course',
      'yearLevel',
      'address',
      'contactNumber',
      'schoolEmail',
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
    // The two format-checked fields are the ones with no length limit of their own.
    expect(isApplicationTextField('contactNumber')).toBe(false);
    expect(isApplicationTextField('schoolEmail')).toBe(false);
  });

  it('judges a contact number with the same rule the API uses', () => {
    for (const value of PHONE_CASES) {
      const serverAccepts = phoneSchema.safeParse(value).success;
      expect(isContactNumberFormat(value), value).toBe(serverAccepts);
    }
  });

  it('never vetoes an email the API would take', () => {
    for (const value of EMAIL_CASES) {
      if (emailSchema.safeParse(value).success) {
        expect(isSchoolEmailShape(value), value).toBe(true);
      }
    }
  });

  it('catches the typos a student actually makes', () => {
    for (const value of ['a@b', 'a b@c.com', 'no-at-sign', '@b.com', 'a@b..com', '']) {
      expect(isSchoolEmailShape(value), value).toBe(false);
      expect(emailSchema.safeParse(value).success, value).toBe(false);
    }
  });

  it('trims before judging, the way the request schemas do', () => {
    expect(isContactNumberFormat(' 09171234567 ')).toBe(true);
    expect(isSchoolEmailShape(' student@rh-sti.edu.ph ')).toBe(true);
    // The email schema itself does not trim, which is why the form sends trimmed values.
    expect(emailSchema.safeParse(' student@rh-sti.edu.ph ').success).toBe(false);
  });
});
