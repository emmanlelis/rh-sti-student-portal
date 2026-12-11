import { STUDENT_NUMBER_MESSAGE } from '@rh-sti/shared';

import { describe, expect, it } from 'vitest';

import {
  EMPTY_OFFICE_IDENTITY,
  officeIdentityLooksValid,
  officeIdentityRequest,
  officeSubmitGate,
  validateOfficeIdentity,
  type OfficeIdentity,
} from './office-application-form';

/**
 * The counter's own filing, checked without a browser.
 *
 * Two rules live here and both are worth pinning. The first is ordinary: a request the office types is
 * still a request, so the number has to be a number the registrar issues and the name has to be there.
 * The second is the one the school ruled on 2026-11-23 - a manual application needs no verified student
 * account - and a rule that says *nothing* is asked is easy to break by asking something, so it is
 * tested as an assertion about the gate's whole behaviour rather than about one branch of it.
 */

const READY_READINESS = { canSubmit: true, missing: [] };

function identity(overrides: Partial<OfficeIdentity> = {}): OfficeIdentity {
  return {
    studentNumber: '2026-00001',
    firstName: 'Ana',
    middleName: 'Rosario',
    lastName: 'Dela Cruz',
    ...overrides,
  };
}

describe('who is at the counter', () => {
  it('accepts the number the registrar issues and the name on the roll', () => {
    expect(validateOfficeIdentity(identity())).toEqual({});
    expect(officeIdentityLooksValid(identity())).toBe(true);
  });

  it('asks for the number before it asks for anything else', () => {
    expect(validateOfficeIdentity(identity({ studentNumber: '   ' })).studentNumber).toBe(
      'Type the student number the registrar issued.',
    );
  });

  it("refuses a shape the database would refuse, with the school's own sentence", () => {
    // Said differently from "nobody holds that number": this is a typing mistake, and the office fixes
    // it without leaving the screen.
    expect(validateOfficeIdentity(identity({ studentNumber: '202600001' })).studentNumber).toBe(
      STUDENT_NUMBER_MESSAGE,
    );
    expect(validateOfficeIdentity(identity({ studentNumber: ' 2026-00001 ' })).studentNumber).toBe(
      undefined,
    );
  });

  it('requires the two names a card is printed from', () => {
    const errors = validateOfficeIdentity(identity({ firstName: '', lastName: '  ' }));

    expect(errors.firstName).toBe('First name is required.');
    expect(errors.lastName).toBe('Last name is required.');
  });

  it('lets the middle name stay empty', () => {
    // The roster column is nullable and a student with no second name is not a mistake - the office
    // would have to invent one to satisfy a box that has no reason to be filled.
    expect(validateOfficeIdentity(identity({ middleName: '' }))).toEqual({});
  });

  it('refuses a name longer than the roster column holds', () => {
    const errors = validateOfficeIdentity(identity({ lastName: 'x'.repeat(81) }));

    expect(errors.lastName).toBeDefined();
    expect(officeIdentityLooksValid(identity({ lastName: 'x'.repeat(80) }))).toBe(true);
  });

  it('starts quiet', () => {
    // An empty form is not an error the office has made yet; the sentences appear once a key is typed.
    expect(Object.keys(validateOfficeIdentity(EMPTY_OFFICE_IDENTITY))).not.toHaveLength(0);
    expect(EMPTY_OFFICE_IDENTITY).toEqual({
      studentNumber: '',
      firstName: '',
      middleName: '',
      lastName: '',
    });
  });
});

describe('what is sent', () => {
  it('trims the four boxes and omits a middle name nobody has', () => {
    expect(
      officeIdentityRequest(
        identity({ studentNumber: ' 2026-00001 ', firstName: ' Ana ', middleName: '  ' }),
      ),
    ).toEqual({ studentNumber: '2026-00001', firstName: 'Ana', lastName: 'Dela Cruz' });
  });

  it('keeps a middle name the office typed', () => {
    expect(officeIdentityRequest(identity({ middleName: ' Rosario ' }))).toMatchObject({
      middleName: 'Rosario',
    });
  });
});

describe('the gate on Submit it for printing', () => {
  const open = {
    pending: false,
    submitted: false,
    hasFieldErrors: false,
    unsavedInformation: false,
    unsavedContact: false,
    readiness: READY_READINESS,
  };

  it('opens with no account anywhere in the question', () => {
    // The school's rule, and the reason this gate is not `submitGate` with an argument: a walk-in has
    // no login, so there is no verdict to read and nothing to wait for. The input carries no account
    // field at all, which is what makes the sentence below about the office rather than a queue.
    expect(officeSubmitGate(open)).toEqual({ allowed: true, blocked: null });
    expect(Object.keys(open)).not.toContain('accountStatus');
  });

  it('refuses to send twice', () => {
    expect(officeSubmitGate({ ...open, submitted: true }).blocked).toBe(
      'This application is already submitted.',
    );
    expect(officeSubmitGate({ ...open, pending: true }).blocked).toBe(
      'The submission is on its way.',
    );
  });

  it('refuses a box the school would reject', () => {
    expect(officeSubmitGate({ ...open, hasFieldErrors: true }).blocked).toBe(
      'Correct the fields marked above.',
    );
  });

  it('refuses answers that were typed but never saved', () => {
    // The submitted snapshot is read from the stored row, not from this screen, so an unsaved box is
    // not an answer the record will hold.
    expect(officeSubmitGate({ ...open, unsavedInformation: true }).blocked).toContain(
      'Save the information first.',
    );
    expect(officeSubmitGate({ ...open, unsavedContact: true }).blocked).toContain(
      'Save the emergency contact',
    );
  });

  it('stays shut while a part of the card is still missing, without a sentence of its own', () => {
    // The list above the Submit button names what is outstanding; the button says nothing twice.
    expect(
      officeSubmitGate({ ...open, readiness: { canSubmit: false, missing: ['photograph'] } }),
    ).toEqual({ allowed: false, blocked: null });
  });

  it('answers the most urgent problem first', () => {
    const everything: Parameters<typeof officeSubmitGate>[0] = {
      ...open,
      submitted: true,
      pending: true,
      hasFieldErrors: true,
      unsavedInformation: true,
      unsavedContact: true,
      readiness: { canSubmit: false, missing: ['signature'] },
    };

    expect(officeSubmitGate(everything).blocked).toBe('This application is already submitted.');
    expect(officeSubmitGate({ ...everything, submitted: false }).blocked).toBe(
      'The submission is on its way.',
    );
    expect(officeSubmitGate({ ...everything, submitted: false, pending: false }).blocked).toBe(
      'Correct the fields marked above.',
    );
  });
});
