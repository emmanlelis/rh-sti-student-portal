import { describe, expect, it } from 'vitest';

import { initialsFromFullName } from './queue-display';

/**
 * The letters a queue row wears when the student has no picture.
 *
 * The rule is one line of string arithmetic, so it gets read as such: what the row draws from it is
 * pinned in the wiring test beside the page. What matters here is that the letters come from the words
 * the administrator is actually reading, since the queue's name is one `full_name` column rather than
 * the roster's first and last - and that a name the counter typed in with extra words still yields two
 * letters rather than a string the circle overflows.
 */

describe('the letters an avatar falls back to', () => {
  it('takes one from each end of the name the row prints', () => {
    expect(initialsFromFullName('Maria Santos')).toBe('MS');
  });

  it('reaches the last word of a name with three of them', () => {
    // A compound surname is the common case in this register, and the surname is the half an office
    // recognises: the middle of the name is what the letters step over.
    expect(initialsFromFullName('Juan Dela Cruz')).toBe('JC');
    expect(initialsFromFullName('Maria Dimaandal Reyes Santos')).toBe('MS');
  });

  it('upper-cases what a student typed in lower case', () => {
    expect(initialsFromFullName('juan reyes')).toBe('JR');
  });

  it('gives one letter to a name typed in with a single word', () => {
    expect(initialsFromFullName('Lorna')).toBe('L');
  });

  it('answers a name that is only spaces with nothing to draw', () => {
    // An application can carry a name nobody filled in, and the honest answer is the empty string the
    // component draws as a bare circle - not a space, which renders as a wider box.
    expect(initialsFromFullName('')).toBe('');
    expect(initialsFromFullName('   \t ')).toBe('');
  });

  it('ignores the runs of whitespace a counter form leaves behind', () => {
    expect(initialsFromFullName('  Maria   Santos  ')).toBe('MS');
  });
});
