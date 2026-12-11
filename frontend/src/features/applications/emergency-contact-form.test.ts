import {
  EMERGENCY_CONTACT_TEXT_LIMITS,
  emergencyContactLimitMessage,
  CONTACT_NUMBER_MESSAGE,
  type EmergencyContact,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import {
  buildEmergencyContactPatch,
  emergencyContactFromAccount,
  emptyEmergencyContact,
  formatEmergencyContact,
  normalizeEmergencyContact,
  validateEmergencyContact,
  type EmergencyContactValues,
} from './emergency-contact-form';

/**
 * The three boxes that write to the account, tested as data.
 *
 * Same bargain the rest of this folder struck: there is no browser in this suite, so what is proved
 * here is when the student may press Save and when the review step may open. The pixels - the counters
 * under the boxes, the amber sentence on an account with nothing recorded - are checked in a real
 * browser.
 */

const ON_FILE: EmergencyContact = {
  name: 'Rosa Dela Cruz',
  relation: 'Mother',
  number: '+63 917 555 0180',
};

function typed(overrides: Partial<EmergencyContactValues> = {}): EmergencyContactValues {
  return { ...emptyEmergencyContact(), ...overrides };
}

describe('the account, taken into the form', () => {
  it('reads three values off a recorded contact', () => {
    expect(emergencyContactFromAccount(ON_FILE)).toEqual({
      emergencyContactName: 'Rosa Dela Cruz',
      emergencyContactRelation: 'Mother',
      emergencyContactNumber: '+63 917 555 0180',
    });
  });

  it('gives three blanks to a contact that was never recorded', () => {
    // Both shapes reach this function: `null` from an account the schema holds empty, and
    // `undefined` from a response written before the field existed. A form that crashed on the
    // second would be a page that will not open.
    expect(emergencyContactFromAccount(null)).toEqual(emptyEmergencyContact());
    expect(emergencyContactFromAccount(undefined)).toEqual(emptyEmergencyContact());
  });

  it('holds strings, never nulls, because an input reports the empty string', () => {
    for (const value of Object.values(emptyEmergencyContact())) expect(value).toBe('');
  });
});

describe('what the boxes may say', () => {
  it('asks for nothing from a contact nobody has started', () => {
    // The state that decides this file is worth having: an account opened before registration asked,
    // left alone on this page, is not an error, and must not be marked up as one.
    expect(validateEmergencyContact(typed())).toEqual({});
  });

  it('requires the other two the moment one has anything in it', () => {
    expect(validateEmergencyContact(typed({ emergencyContactName: 'Rosa' }))).toEqual({
      emergencyContactRelation: 'Relationship to you is required.',
      emergencyContactNumber: 'Emergency contact number is required.',
    });

    // From either end: a number typed into the third box makes an empty first box a question, too.
    expect(validateEmergencyContact(typed({ emergencyContactNumber: '+63 917 555 0180' }))).toEqual(
      {
        emergencyContactName: 'Emergency contact name is required.',
        emergencyContactRelation: 'Relationship to you is required.',
      },
    );
  });

  it('takes the ceiling off the card, in the API’s own sentence', () => {
    // The other two boxes are named as well, and that is not noise: a contact with a three-hundred-
    // character name and nothing else is two problems, and a form that showed only the first would
    // make the student come back twice.
    const overName = 'N'.repeat(EMERGENCY_CONTACT_TEXT_LIMITS.name + 1);
    expect(validateEmergencyContact(typed({ emergencyContactName: overName }))).toEqual({
      emergencyContactName: emergencyContactLimitMessage('name'),
      emergencyContactRelation: 'Relationship to you is required.',
      emergencyContactNumber: 'Emergency contact number is required.',
    });

    const overRelation = 'R'.repeat(EMERGENCY_CONTACT_TEXT_LIMITS.relation + 1);
    expect(
      validateEmergencyContact(
        typed({
          emergencyContactName: 'Rosa Dela Cruz',
          emergencyContactNumber: '+63 917 555 0180',
          emergencyContactRelation: overRelation,
        }),
      ),
    ).toEqual({ emergencyContactRelation: emergencyContactLimitMessage('relation') });
  });

  it('holds the number to the same shape as the student’s own', () => {
    expect(
      validateEmergencyContact(
        typed({
          emergencyContactName: 'Rosa Dela Cruz',
          emergencyContactRelation: 'Mother',
          emergencyContactNumber: 'call me after five',
        }),
      ),
    ).toEqual({ emergencyContactNumber: CONTACT_NUMBER_MESSAGE });
  });

  it('accepts a whole contact, trimmed', () => {
    expect(
      validateEmergencyContact({
        emergencyContactName: '  Rosa Dela Cruz  ',
        emergencyContactRelation: 'Mother',
        emergencyContactNumber: '+63 917 555 0180',
      }),
    ).toEqual({});
  });
});

describe('the body for the request', () => {
  it('is null when the boxes still say what the account says', () => {
    const baseline = emergencyContactFromAccount(ON_FILE);
    expect(buildEmergencyContactPatch({ ...baseline }, baseline)).toBeNull();

    // Whitespace is not a correction: the API trims what it stores, so a trailing space typed and
    // deleted must not be allowed to write the same three values back.
    expect(
      buildEmergencyContactPatch(
        { ...baseline, emergencyContactName: ' Rosa Dela Cruz ' },
        baseline,
      ),
    ).toBeNull();
  });

  it('is the trimmed three, in full, when any of them changed', () => {
    const baseline = emergencyContactFromAccount(ON_FILE);
    const patch = buildEmergencyContactPatch(
      { ...baseline, emergencyContactNumber: '+63 928 445 0117 ' },
      baseline,
    );

    // All three, not the one that moved: the endpoint replaces the contact, and a body carrying one
    // field is a body the schema refuses.
    expect(patch).toEqual({
      emergencyContactName: 'Rosa Dela Cruz',
      emergencyContactRelation: 'Mother',
      emergencyContactNumber: '+63 928 445 0117',
    });
  });

  it('is a body for an account that has nothing on file', () => {
    expect(
      buildEmergencyContactPatch(
        typed({
          emergencyContactName: 'Rosa',
          emergencyContactRelation: 'Mother',
          emergencyContactNumber: '+63 917 555 0180',
        }),
        emptyEmergencyContact(),
      ),
    ).toEqual({
      emergencyContactName: 'Rosa',
      emergencyContactRelation: 'Mother',
      emergencyContactNumber: '+63 917 555 0180',
    });
  });

  it('is null for the blank-and-blank pair, which is a contact with nothing to correct', () => {
    expect(buildEmergencyContactPatch(emptyEmergencyContact(), emptyEmergencyContact())).toBeNull();
  });
});

describe('the line a screen prints', () => {
  it('names the person, says who they are, then gives the number', () => {
    expect(formatEmergencyContact(ON_FILE)).toBe('Rosa Dela Cruz (Mother) +63 917 555 0180');
  });

  it('is empty rather than invented for an account that never named anybody', () => {
    // The screens turn this into "Nothing on file" or a dash, each in its own words. A function that
    // returned a plausible-sounding placeholder would let a screen show a contact that does not exist.
    expect(formatEmergencyContact(null)).toBe('');
  });
});

describe('trimming, on both sides of the same rule', () => {
  it('trims all three boxes and only the three boxes', () => {
    expect(
      normalizeEmergencyContact({
        emergencyContactName: '  Rosa  ',
        emergencyContactRelation: '  Mother ',
        emergencyContactNumber: ' +63 917 555 0180  ',
      }),
    ).toEqual({
      emergencyContactName: 'Rosa',
      emergencyContactRelation: 'Mother',
      emergencyContactNumber: '+63 917 555 0180',
    });
  });
});
