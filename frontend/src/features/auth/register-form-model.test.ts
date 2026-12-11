import {
  APPLICATION_TEXT_LIMITS,
  CONTACT_NUMBER_MESSAGE,
  DATE_OF_BIRTH_FUTURE_MESSAGE,
  DATE_OF_BIRTH_MESSAGE,
  PASSWORD_MAX_MESSAGE,
  PASSWORD_MIN_MESSAGE,
  STUDENT_NUMBER_MESSAGE,
  textLimitMessage,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import {
  REGISTER_FIELDS,
  applyServerIssues,
  emptyRegisterValues,
  isRegisterComplete,
  normalizeRegister,
  validateRegister,
  type RegisterValues,
} from './register-form-model';

/**
 * The rules that decide when a student may press Create account, tested as data.
 *
 * There is no browser in this suite, and that is the point: each case below is a state the
 * screen can be in, worked out without clicking through a component. What the API alone can
 * answer - is this address real, is this number already taken - is not tested here, because
 * this file has no opinion about it.
 */

const COMPLETE: RegisterValues = {
  firstName: 'Maria',
  middleName: 'Dimaandal',
  lastName: 'Santos',
  studentNumber: '2026-00042',
  dateOfBirth: '2006-03-14',
  address: 'Purok 4, Brgy. San Roque, Bacolod City',
  contactNumber: '+63 917 555 0142',
  email: 'maria@rh-sti.edu.ph',
  password: 'a-sufficiently-long-secret',
  confirmPassword: 'a-sufficiently-long-secret',
};

function form(overrides: Partial<RegisterValues> = {}): RegisterValues {
  return { ...COMPLETE, ...overrides };
}

describe('the fields a student is asked for', () => {
  it('asks for the school’s list, in the order it is read', () => {
    expect(REGISTER_FIELDS.map((spec) => spec.field)).toEqual([
      'firstName',
      'middleName',
      'lastName',
      'studentNumber',
      'dateOfBirth',
      'address',
      'contactNumber',
      'email',
      'password',
      'confirmPassword',
    ]);
  });

  it('leaves the programme to the application, where it belongs', () => {
    // Course and year level were removed from sign-up on purpose: the student states them on the
    // application the card is made from, so an account does not need a second copy nobody edits.
    const asked = REGISTER_FIELDS.map((spec) => spec.field);
    expect(asked).not.toContain('course');
    expect(asked).not.toContain('yearLevel');
    expect(validateRegister(COMPLETE)).toEqual({});
  });

  it('makes middle name the only optional box', () => {
    const optional = REGISTER_FIELDS.filter((spec) => !spec.required).map((spec) => spec.field);
    expect(optional).toEqual(['middleName']);
  });

  it('starts every form with every box blank and every name typed', () => {
    const blank = emptyRegisterValues();
    expect(Object.keys(blank)).toHaveLength(REGISTER_FIELDS.length);
    expect(Object.values(blank).every((value) => value === '')).toBe(true);
    expect(REGISTER_FIELDS.every((spec) => spec.label.trim().length > 0)).toBe(true);
  });
});

describe('a form that is finished', () => {
  it('has nothing to complain about', () => {
    expect(validateRegister(COMPLETE)).toEqual({});
    expect(isRegisterComplete(COMPLETE)).toBe(true);
  });

  it('accepts a student with no middle name', () => {
    expect(validateRegister(form({ middleName: '' }))).toEqual({});
    // Blank is an answer here, so the button is not held down waiting for one.
    expect(isRegisterComplete(form({ middleName: '' }))).toBe(true);
  });

  it('accepts a number and a phone number with spaces around them', () => {
    expect(
      validateRegister(
        form({ studentNumber: ' 2026-00042 ', contactNumber: ' +63 917 555 0142 ' }),
      ),
    ).toEqual({});
  });
});

describe('a form that is not', () => {
  it('names every required box that was left blank, and only that', () => {
    const errors = validateRegister(emptyRegisterValues());

    expect(errors.firstName).toBe('First name is required.');
    expect(errors.studentNumber).toBe('Student ID number is required.');
    expect(errors.confirmPassword).toBe('Confirm password is required.');
    expect(errors).not.toHaveProperty('middleName');
    expect(Object.keys(errors)).toHaveLength(REGISTER_FIELDS.length - 1);
  });

  it('does not blame an empty box for a format it never got the chance to satisfy', () => {
    // A student who has not reached the contact number yet must not be told it is invalid.
    expect(validateRegister(form({ contactNumber: '' })).contactNumber).toBe(
      'Contact number is required.',
    );
    expect(validateRegister(form({ studentNumber: '' })).studentNumber).toBe(
      'Student ID number is required.',
    );
  });

  it('refuses a student number that is not the number on the ID', () => {
    for (const typed of ['202600042', '26-0042', '2026-0042', 'ABCD-00001']) {
      expect(validateRegister(form({ studentNumber: typed })).studentNumber).toBe(
        STUDENT_NUMBER_MESSAGE,
      );
    }
  });

  it('refuses a birthday the calendar does not hold', () => {
    // Shape and calendar are the API's own rule imported rather than restated, so a box the student
    // can fill in but the server would refuse has no way to appear here.
    for (const typed of ['14-03-2006', '2006-3-14', '2006-02-30', '2007-02-29', '1899-12-31']) {
      expect(validateRegister(form({ dateOfBirth: typed })).dateOfBirth).toBe(
        DATE_OF_BIRTH_MESSAGE,
      );
    }

    expect(validateRegister(form({ dateOfBirth: '2999-01-01' })).dateOfBirth).toBe(
      DATE_OF_BIRTH_FUTURE_MESSAGE,
    );

    // The leap day this year does have is not a problem.
    expect(validateRegister(form({ dateOfBirth: '2024-02-29' }))).toEqual({});
  });

  it('refuses a contact number the API would refuse', () => {
    // The landline shape `phoneSchema` rejects, for the same reason the application form does.
    expect(validateRegister(form({ contactNumber: '(02) 8123 4567' })).contactNumber).toBe(
      CONTACT_NUMBER_MESSAGE,
    );
  });

  it('does not ask whom to call - the contact belongs to the application', () => {
    // The three boxes live with the request that needs somebody to ring, and with the record the
    // student corrects. `REGISTER_FIELDS` is the only description of this form, and `normalizeRegister`
    // walks that same list, so what travels to the API is exactly what is asked - no contact shape
    // can leak into the register body from here.
    const asked = REGISTER_FIELDS.map((spec) => spec.field);
    expect(asked).not.toContain('emergencyContactName');
    expect(asked).not.toContain('emergencyContactRelation');
    expect(asked).not.toContain('emergencyContactNumber');
    expect(Object.keys(normalizeRegister(COMPLETE))).toEqual(asked);
  });

  it('holds the profile sentence to the same ceiling as the application form', () => {
    expect(
      validateRegister(form({ address: 'x'.repeat(APPLICATION_TEXT_LIMITS.address + 1) })).address,
    ).toBe(textLimitMessage('address'));

    // At the ceiling, and one under it, nothing is said.
    expect(
      validateRegister(form({ address: 'x'.repeat(APPLICATION_TEXT_LIMITS.address) })),
    ).toEqual({});
  });

  it('gives the password the length promise the server keeps', () => {
    expect(
      validateRegister(form({ password: '123456789', confirmPassword: '123456789' })).password,
    ).toBe(PASSWORD_MIN_MESSAGE);
    expect(
      validateRegister(form({ password: 'x'.repeat(201), confirmPassword: 'x'.repeat(201) }))
        .password,
    ).toBe(PASSWORD_MAX_MESSAGE);
    expect(
      validateRegister(form({ password: '0123456789', confirmPassword: '0123456789' })),
    ).toEqual({});
  });

  it('says the two halves of the credential disagree, without touching the first', () => {
    expect(validateRegister(form({ confirmPassword: 'a-sufficiently-long-secreT' }))).toEqual({
      confirmPassword: 'The two passwords do not match.',
    });
  });

  it('leaves an invalid email to the API', () => {
    // `z.email()` is the authority, and a browser rule that was stricter than it would be a
    // door that never opens. This model checks only shape it is certain about, which is: none.
    expect(validateRegister(form({ email: 'not-an-email' }))).toEqual({});
  });
});

describe('what travels to the API', () => {
  it('trims everything except the two password boxes', () => {
    const sent = normalizeRegister(
      form({
        firstName: '  Maria  ',
        address: 'Purok 4  ',
        password: ' secret phrase ',
        confirmPassword: ' secret phrase ',
      }),
    );

    expect(sent.firstName).toBe('Maria');
    expect(sent.address).toBe('Purok 4');
    // A space the student typed is part of their password; trimming it would store a secret
    // they did not choose and then refuse their own when they typed it again.
    expect(sent.password).toBe(' secret phrase ');
    expect(sent.confirmPassword).toBe(' secret phrase ');
  });

  it('sends the repeat, because the server compares rather than trusts', () => {
    expect(normalizeRegister(COMPLETE)).toHaveProperty('confirmPassword');
  });
});

describe('what the API says back', () => {
  it('puts a refusal under the box it names', () => {
    const local = validateRegister(form({ email: 'maria@example.com' }));
    const { errors, unassigned } = applyServerIssues(local, [
      { path: 'email', message: 'An account already uses this email address.' },
    ]);

    expect(errors.email).toBe('An account already uses this email address.');
    expect(unassigned).toEqual([]);
  });

  it('keeps what it found on its own about a field the server did not mention', () => {
    const local = validateRegister(form({ studentNumber: 'nope', confirmPassword: 'other' }));
    const { errors } = applyServerIssues(local, [
      { path: 'email', message: 'An account already uses this email address.' },
    ]);

    expect(errors.studentNumber).toBe(STUDENT_NUMBER_MESSAGE);
    expect(errors.confirmPassword).toBe('The two passwords do not match.');
    expect(errors.email).toBe('An account already uses this email address.');
  });

  it('hands back a problem this form has no box for', () => {
    const { errors, unassigned } = applyServerIssues(validateRegister(COMPLETE), [
      { path: 'captcha', message: 'Prove you are not a robot.' },
    ]);

    expect(Object.keys(errors)).toHaveLength(0);
    expect(unassigned).toEqual([{ path: 'captcha', message: 'Prove you are not a robot.' }]);
  });
});

describe('the button', () => {
  it('lights up when every required box has something in it', () => {
    // Deliberately not a validity check: a half-typed address should not dim the button and hide
    // the sentence that explains why, so `validateRegister` is what refuses the submission.
    expect(isRegisterComplete(form({ address: '   ' }))).toBe(false);
    expect(isRegisterComplete(form({ studentNumber: 'nope' }))).toBe(true);
    expect(isRegisterComplete(form({ password: 'short' }))).toBe(true);
  });
});
