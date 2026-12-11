import {
  APPLICATION_TEXT_LIMITS,
  CONTACT_NUMBER_MESSAGE,
  DATE_OF_BIRTH_FUTURE_MESSAGE,
  DATE_OF_BIRTH_MESSAGE,
  PROFILE_NAME_LIMITS,
  profileLimitMessage,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import type { WireStudentRecord } from '../accounts/types';

import {
  PROFILE_FIELDS,
  VERIFIED_FIELD_NOTE,
  VERIFIED_PROFILE_FIELDS,
  buildProfilePayload,
  isVerifiedField,
  normalizeProfile,
  profileFromRecord,
  profileIsDirty,
  profileSaveGate,
  validateProfile,
  type ProfileValues,
} from './profile-edit';

/**
 * The rules that decide when a student may press Save.
 *
 * `profile-edit.ts` exists because these decisions otherwise live inside a component, where the only
 * way to check them is to click. Nothing here proves the write happened - `PATCH /students/:id/profile`
 * is `updateProfileSchema`'s job, and both the roster-only ruling and the refusal to move a verified
 * name or birthday are proved in `backend/test/profile-edit.test.ts`. What these tests hold is the
 * narrower claim that the form never offers to send what the server would refuse, and never refuses
 * what the server would take.
 *
 * The last group matters more than it looks. The page compares these values against a baseline built
 * from the record, so anything `normalizeProfile` rewrites - the case of an address the API already
 * stores lower-cased, a space at the end of a name - has to be rewritten identically on both sides or
 * the student is told, on a screen they have not touched, that their profile has unsaved edits.
 */

function record(overrides: Partial<WireStudentRecord> = {}): WireStudentRecord {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    studentNumber: '2026-90403',
    firstName: 'Dana',
    middleName: 'Lacsamana',
    lastName: 'Ocampo',
    course: 'BS Information Technology',
    gradeLevel: null,
    yearLevel: '3',
    address: 'Brgy. Alungon, Bacolod City',
    contactNumber: '+63 917 555 0142',
    emergencyContact: { name: 'Rosa Ocampo', relation: 'Mother', number: '+63 917 555 0143' },
    schoolEmail: 'd.ocampo@rh-sti.example',
    dateOfBirth: '2005-07-02',
    sex: null,
    profilePhoto: null,
    createdAt: '2026-06-01T09:00:00',
    account: { id: '44444444-4444-4444-8444-444444444444', status: 'verified', verifiedAt: null },
    ...overrides,
  };
}

const EMAIL = 'dana.ocampo@rh-sti.edu.ph';

/** A profile with every box filled, which is what the page shows after one import and two corrections. */
function filled(overrides: Partial<ProfileValues> = {}): ProfileValues {
  return {
    firstName: 'Dana',
    middleName: 'Lacsamana',
    lastName: 'Ocampo',
    dateOfBirth: '2005-07-02',
    email: EMAIL,
    course: 'BS Information Technology',
    yearLevel: '3',
    address: 'Brgy. Alungon, Bacolod City',
    contactNumber: '+63 917 555 0142',
    ...overrides,
  };
}

describe('the boxes on the profile', () => {
  it('offers the seven the student typed at sign-up, and nothing the school typed for them', () => {
    expect(PROFILE_FIELDS.map((spec) => spec.field)).toEqual([
      'firstName',
      'middleName',
      'lastName',
      'dateOfBirth',
      'email',
      'address',
      'contactNumber',
    ]);
    // The number is the school's key; the course, the year level and the emergency contact are
    // answered on the application, which is where the office reads them.
    const boxes = PROFILE_FIELDS.map((spec) => spec.field);
    expect(boxes).not.toContain('studentNumber');
    expect(boxes).not.toContain('course');
    expect(boxes).not.toContain('yearLevel');
  });

  it('names three of them as the ones that cannot be left empty', () => {
    expect(PROFILE_FIELDS.filter((spec) => spec.required).map((spec) => spec.field)).toEqual([
      'firstName',
      'lastName',
      'email',
    ]);
  });

  it('prints the same ceiling under the box as the API enforces', () => {
    // The note is a promise about a request. Copied by hand it goes stale the day a limit moves, and
    // the student finds out by being refused after typing.
    const notes = new Map(PROFILE_FIELDS.map((spec) => [spec.field, spec.note]));

    for (const name of ['firstName', 'middleName', 'lastName'] as const) {
      expect(notes.get(name), name).toContain(`${PROFILE_NAME_LIMITS[name]} characters`);
    }
    expect(notes.get('address')).toContain(`${APPLICATION_TEXT_LIMITS.address} characters`);
    expect(notes.get('middleName')).toBe(
      `${profileLimitMessage('middleName')} Leave blank if you do not have one.`,
    );
  });
});

describe('the three boxes the student’s hand does not fill', () => {
  it('names the two parts of the verified name and the birthday', () => {
    expect(VERIFIED_PROFILE_FIELDS).toEqual(['firstName', 'lastName', 'dateOfBirth']);

    for (const field of VERIFIED_PROFILE_FIELDS) {
      expect(isVerifiedField(field), field).toBe(true);
    }
    // A middle name is a detail the family chose, not a fact the office matched a document against,
    // and the four below are what a student is trusted to restate. Widening this list by accident is
    // how a profile stops being editable, so the other side of the split is named too.
    for (const field of ['middleName', 'email', 'address', 'contactNumber'] as const) {
      expect(isVerifiedField(field), field).toBe(false);
    }
  });

  it('says who may change it, in the sentence under the frozen box', () => {
    expect(VERIFIED_FIELD_NOTE).toBe(
      'The office verified you against this, so only they can change it.',
    );
  });

  it('still sends all nine values, because the API reads the body as a whole profile', () => {
    // The lock lives in the write, not in the request. `updateProfileSchema` requires every box, so a
    // form that dropped the three it no longer edits would be refused for a validation error instead of
    // quietly leaving the roster alone - and the student would be told their name is wrong.
    const payload = buildProfilePayload(filled({ firstName: 'Danael', dateOfBirth: '2005-01-01' }));

    expect(Object.keys(payload)).toHaveLength(9);
    expect(payload).toMatchObject({
      firstName: 'Danael',
      lastName: 'Ocampo',
      dateOfBirth: '2005-01-01',
    });
  });
});

describe('seeding the form from the record', () => {
  it('carries the roster values and writes a blank where the school holds nothing', () => {
    expect(
      profileFromRecord(
        record({
          middleName: null,
          course: null,
          yearLevel: null,
          address: null,
          contactNumber: null,
          // An account opened before the box existed, or one the office typed in without a birthday.
          dateOfBirth: null,
        }),
        EMAIL,
      ),
    ).toEqual({
      firstName: 'Dana',
      middleName: '',
      lastName: 'Ocampo',
      dateOfBirth: '',
      email: EMAIL,
      course: '',
      yearLevel: '',
      address: '',
      contactNumber: '',
    });
  });

  it('takes the email from the session, because the record does not hold it', () => {
    // `GET /students/:id` answers with the roster row; `schoolEmail` is the address the school issued
    // for correspondence, not the one the student signs in with. Seeding from the wrong column would
    // rename the login on the first save.
    const values = profileFromRecord(record({ schoolEmail: 'd.ocampo@rh-sti.example' }), EMAIL);

    expect(values.email).toBe(EMAIL);
    expect(values.email).not.toBe(record().schoolEmail);
  });

  it('has no box for the student number', () => {
    expect(Object.keys(profileFromRecord(record(), EMAIL))).not.toContain('studentNumber');
  });
});

describe('what the form sends', () => {
  it('sends every box, with a cleared one as null', () => {
    // Not a diff: the body describes the whole profile, so "I have no middle name" is a value the
    // server can act on rather than an absence it has to guess the meaning of.
    expect(buildProfilePayload(filled({ middleName: '', course: '', contactNumber: '' }))).toEqual({
      firstName: 'Dana',
      middleName: null,
      lastName: 'Ocampo',
      dateOfBirth: '2005-07-02',
      email: EMAIL,
      course: null,
      yearLevel: '3',
      address: 'Brgy. Alungon, Bacolod City',
      contactNumber: null,
    });
  });

  it('sends a cleared birthday as the absence it is', () => {
    // Optional here and required at sign-up: an account the office wrote before the box existed must
    // still be savable, and a student who removes a date they mistyped means it.
    expect(buildProfilePayload(filled({ dateOfBirth: '' })).dateOfBirth).toBeNull();
  });

  it('sends the profile it was given, in the shape the record was seeded with', () => {
    const values = profileFromRecord(record(), EMAIL);

    expect(buildProfilePayload(values)).toEqual({
      firstName: 'Dana',
      middleName: 'Lacsamana',
      lastName: 'Ocampo',
      dateOfBirth: '2005-07-02',
      email: EMAIL,
      course: 'BS Information Technology',
      yearLevel: '3',
      address: 'Brgy. Alungon, Bacolod City',
      contactNumber: '+63 917 555 0142',
    });
  });

  it('carries the course and the year level it never showed the student', () => {
    // The body is the whole profile, so a column with no box still has to travel with the ones that
    // do. A save that sent them as null would blank the year level the office back-filled from the
    // application, and the student would never learn it had happened.
    const values = { ...profileFromRecord(record(), EMAIL), firstName: 'Dana Marie' };

    expect(buildProfilePayload(values)).toMatchObject({
      firstName: 'Dana Marie',
      course: 'BS Information Technology',
      yearLevel: '3',
    });
  });

  it('offers no student number for a body the server would ignore', () => {
    expect(Object.keys(buildProfilePayload(filled()))).not.toContain('studentNumber');
  });
});

describe('what the form refuses before sending', () => {
  it('asks for the three boxes that cannot be empty, in their own words', () => {
    const errors = validateProfile(filled({ firstName: '', lastName: '   ', email: '' }));

    expect(errors.firstName).toBe('First name is required.');
    expect(errors.lastName).toBe('Last name is required.');
    expect(errors.email).toBe('Email address is required.');
  });

  it('leaves an empty optional box alone', () => {
    // A blank middle name is a student with no middle name, not a mistake. Complaining about it would
    // also be wrong in the other direction: the API accepts the blank and stores a NULL.
    expect(
      validateProfile(
        filled({
          middleName: '',
          course: '',
          yearLevel: '',
          address: '',
          contactNumber: '',
          dateOfBirth: '',
        }),
      ),
    ).toEqual({});
  });

  it('refuses a birthday the calendar does not hold', () => {
    // The same rule sign-up enforces, imported rather than restated, so the door that corrects the
    // date cannot accept a value the door that asks for it refused.
    expect(validateProfile(filled({ dateOfBirth: '2005-02-29' })).dateOfBirth).toBe(
      DATE_OF_BIRTH_MESSAGE,
    );
    expect(validateProfile(filled({ dateOfBirth: '02/07/2005' })).dateOfBirth).toBe(
      DATE_OF_BIRTH_MESSAGE,
    );
    expect(validateProfile(filled({ dateOfBirth: '3000-01-01' })).dateOfBirth).toBe(
      DATE_OF_BIRTH_FUTURE_MESSAGE,
    );
    expect(validateProfile(filled({ dateOfBirth: '2004-02-29' }))).toEqual({});
  });

  it('cuts off a name longer than the column before the request is sent', () => {
    const errors = validateProfile(
      filled({ lastName: 'N'.repeat(PROFILE_NAME_LIMITS.lastName + 1) }),
    );

    expect(errors.lastName).toBe('Last name is too long.');
    expect(validateProfile(filled({ lastName: 'N'.repeat(PROFILE_NAME_LIMITS.lastName) }))).toEqual(
      {},
    );
  });

  it('holds the address to the ceiling the application form already uses', () => {
    const errors = validateProfile(
      filled({ address: 'A'.repeat(APPLICATION_TEXT_LIMITS.address + 1) }),
    );

    expect(errors.address).toBe('Address is too long.');
  });

  it('judges only the boxes it renders', () => {
    // A column the office filled that this form has no box for cannot be corrected here, so a long
    // value in it must not light up a form the student has not touched and refuse the save.
    expect(
      validateProfile(
        filled({
          course: 'C'.repeat(APPLICATION_TEXT_LIMITS.course + 1),
          yearLevel: '9'.repeat(APPLICATION_TEXT_LIMITS.yearLevel + 1),
        }),
      ),
    ).toEqual({});
  });

  it('refuses a number that cannot be dialled, and accepts the shapes the server accepts', () => {
    expect(validateProfile(filled({ contactNumber: 'call me after five' }))).toEqual({
      contactNumber: CONTACT_NUMBER_MESSAGE,
    });

    for (const number of ['+63 917 555 0142', '0917-555-0142', '034-433-7788']) {
      expect(validateProfile(filled({ contactNumber: number })), number).toEqual({});
    }
  });

  it('never refuses an email address on shape', () => {
    // `z.email()` on the server accepts more than any local test would, and a false refusal here is a
    // red box a student cannot get past. `EMAIL_IN_USE` - the only email fact the server holds alone -
    // is reported after the attempt, not guessed before it.
    for (const email of ['a+b@x.io', 'jerome.ocampo@rh-sti.edu.ph', 'odd_local@sub.example']) {
      expect(validateProfile(filled({ email })), email).toEqual({});
    }
  });
});

describe('what counts as a change', () => {
  it('normalises both sides before comparing, so the baseline and the draft are judged alike', () => {
    const baseline = profileFromRecord(record(), EMAIL);

    // The saved address arrives from the API already lower-cased and trimmed; a student who retypes
    // theirs with a capital is not holding an unsaved edit, and a Save button lit for nothing teaches
    // them to distrust it.
    expect(profileIsDirty(filled(), baseline)).toBe(false);
    expect(
      profileIsDirty(
        filled({ email: ' DANA.OCAMPO@RH-STI.EDU.PH ', firstName: ' Dana ' }),
        baseline,
      ),
    ).toBe(false);
  });

  it('notices the one letter that is actually different', () => {
    expect(
      profileIsDirty(filled({ lastName: 'Alvarez' }), profileFromRecord(record(), EMAIL)),
    ).toBe(true);
    // Clearing a box is a change too - it is how a student says the school has an address they no longer live at.
    expect(profileIsDirty(filled({ address: '' }), profileFromRecord(record(), EMAIL))).toBe(true);
  });

  it('lower-cases the email and trims every box on the way out', () => {
    expect(
      normalizeProfile(filled({ email: '  Dana.Ocampo@RH-STI.edu.ph  ', yearLevel: ' 3 ' })),
    ).toMatchObject({
      email: EMAIL,
      yearLevel: '3',
    });
  });
});

describe('the gate on the Save button', () => {
  const baseline = profileFromRecord(record(), EMAIL);

  it('stays quiet while the request is in flight', () => {
    expect(
      profileSaveGate({ values: filled({ lastName: 'Alvarez' }), baseline, pending: true }),
    ).toEqual({ allowed: false, reason: 'Your changes are on their way.' });
  });

  it('points at the boxes rather than sending them', () => {
    expect(profileSaveGate({ values: filled({ lastName: '' }), baseline, pending: false })).toEqual(
      {
        allowed: false,
        reason: 'Correct the fields marked above.',
      },
    );
  });

  it('has nothing to say about a form that has not been touched', () => {
    // No reason, because nothing is wrong: the page reads this as "Saved" rather than as an error.
    expect(profileSaveGate({ values: baseline, baseline, pending: false })).toEqual({
      allowed: false,
      reason: null,
    });
  });

  it('opens for a valid profile that differs from the record', () => {
    expect(profileSaveGate({ values: filled({ address: '' }), baseline, pending: false })).toEqual({
      allowed: true,
      reason: null,
    });
  });
});
