import { describe, expect, it } from 'vitest';

import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_MESSAGE,
  PASSWORD_MIN_MESSAGE,
  passwordSchema,
} from '../src/credentials.js';

/**
 * The password rule as the two programs that apply it must see it.
 *
 * The sign-up screen checks a length against the same constants; this checks that the check means
 * what the schema means, over every boundary rather than over the cases anyone thought of. The
 * direction that matters is a browser refusing what the API would accept - a student with a
 * password the form will not send has no other door - so the two answers are required to agree,
 * not merely to overlap.
 */

describe('the length window', () => {
  it('accepts exactly the lengths between the two limits', () => {
    for (const length of [
      1,
      PASSWORD_MIN_LENGTH - 1,
      PASSWORD_MIN_LENGTH,
      PASSWORD_MIN_LENGTH + 1,
      PASSWORD_MAX_LENGTH - 1,
      PASSWORD_MAX_LENGTH,
      PASSWORD_MAX_LENGTH + 1,
    ]) {
      const value = 'a'.repeat(length);
      const accepted = passwordSchema.safeParse(value).success;

      expect(accepted, `${length} characters`).toBe(
        length >= PASSWORD_MIN_LENGTH && length <= PASSWORD_MAX_LENGTH,
      );
    }
  });

  it('answers with the sentence the form prints', () => {
    expect(passwordSchema.safeParse('short').error?.issues[0]?.message).toBe(PASSWORD_MIN_MESSAGE);
    expect(
      passwordSchema.safeParse('a'.repeat(PASSWORD_MAX_LENGTH + 1)).error?.issues[0]?.message,
    ).toBe(PASSWORD_MAX_MESSAGE);
  });
});

describe('what the rule does not touch', () => {
  it('keeps every character the student typed', () => {
    const spaced = '  correct horse  ';
    const parsed = passwordSchema.safeParse(spaced);

    // Trimming here would store a secret the student did not choose and then refuse their own
    // when they typed the spaces again.
    expect(parsed.success && parsed.data).toBe(spaced);
  });

  it('counts spaces as characters, so a passphrase needs no other complexity', () => {
    expect(passwordSchema.safeParse('correct horse battery staple').success).toBe(true);
    expect(passwordSchema.safeParse('          ').success).toBe(true);
  });
});
