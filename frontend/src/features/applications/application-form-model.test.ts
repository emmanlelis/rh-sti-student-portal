import { APPLICATION_TEXT_LIMITS } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import type { WireApplicationInformation } from './types';
import {
  FIELD_LABELS,
  MISSING_ITEM_SECTION,
  buildInformationPatch,
  emptyInformation,
  informationFromApplication,
  issuesFromServer,
  normalizeInformation,
  readinessFor,
  submitGate,
  validateInformation,
  type InformationValues,
} from './application-form-model';

/**
 * The rules that decide when a student may press Submit, tested as data.
 *
 * There is no browser in this suite, and that is the point: every case below is a state the
 * screen can be in, worked out without clicking through a component. The visual half - the
 * preview, the progress bar, the confirmation tick - is checked in a real browser instead.
 */

const COMPLETE: InformationValues = {
  course: 'BS Computer Engineering',
  yearLevel: '3',
  address: 'Purok 4, Brgy. San Roque',
  contactNumber: '+63 917 555 0123',
  schoolEmail: 'student@rh-sti.edu.ph',
};

const IDENTITY = { fullName: 'Juan Dela Cruz', studentNumber: '2026-00001' };

const BOTH_DOCUMENTS = { hasPhotograph: true, hasSignature: true };

function information(
  overrides: Partial<WireApplicationInformation> = {},
): WireApplicationInformation {
  return {
    fullName: 'Juan Dela Cruz',
    studentNumber: '2026-00001',
    course: null,
    yearLevel: null,
    address: null,
    contactNumber: null,
    schoolEmail: null,
    ...overrides,
  };
}

describe('values taken from a saved application', () => {
  it('reads the five editable fields and nothing else', () => {
    const values = informationFromApplication(
      information({ course: 'BSIT', schoolEmail: 'a@b.com' }),
    );

    expect(values).toEqual({
      course: 'BSIT',
      yearLevel: '',
      address: '',
      contactNumber: '',
      schoolEmail: 'a@b.com',
    });
    // The identity is displayed, never typed: no name and no student number in the form state.
    expect(values).not.toHaveProperty('fullName');
    expect(values).not.toHaveProperty('studentNumber');
  });

  it('starts empty rather than undefined, so a controlled input always has a value', () => {
    expect(emptyInformation()).toEqual({
      course: '',
      yearLevel: '',
      address: '',
      contactNumber: '',
      schoolEmail: '',
    });
  });
});

describe('validation of typed information', () => {
  it('names every field that is still blank', () => {
    const errors = validateInformation(emptyInformation());

    expect(Object.keys(errors).sort()).toEqual(Object.keys(COMPLETE).sort());
    for (const field of Object.keys(COMPLETE) as (keyof InformationValues)[]) {
      expect(errors[field]).toBe(`${FIELD_LABELS[field]} is required.`);
    }
  });

  it('accepts a complete set of values', () => {
    expect(validateInformation(COMPLETE)).toEqual({});
  });

  it('accepts a value at exactly the shared limit and refuses one character more', () => {
    const atLimit: InformationValues = {
      ...COMPLETE,
      course: 'x'.repeat(APPLICATION_TEXT_LIMITS.course),
      yearLevel: 'y'.repeat(APPLICATION_TEXT_LIMITS.yearLevel),
      address: 'z'.repeat(APPLICATION_TEXT_LIMITS.address),
    };
    expect(validateInformation(atLimit)).toEqual({});

    const over = validateInformation({ ...atLimit, address: `${atLimit.address}!` });
    expect(Object.keys(over)).toEqual(['address']);
  });

  it('judges a contact number the way the API will', () => {
    expect(validateInformation({ ...COMPLETE, contactNumber: '+63-917-123-4567' })).toEqual({});
    expect(validateInformation({ ...COMPLETE, contactNumber: '12345' }).contactNumber).toBeTypeOf(
      'string',
    );
    // A landline in brackets is refused by the shared schema too - the form must not promise it.
    expect(
      validateInformation({ ...COMPLETE, contactNumber: '(02) 8123 4567' }).contactNumber,
    ).toBeDefined();
  });

  it('never vetoes an email the API would take', () => {
    for (const value of ['student@rh-sti.edu.ph', 'a.b+c@sub.example.org', 'A@B.COM']) {
      expect(validateInformation({ ...COMPLETE, schoolEmail: value }), value).toEqual({});
    }
    expect(validateInformation({ ...COMPLETE, schoolEmail: 'a@b' }).schoolEmail).toBeDefined();
    expect(
      validateInformation({ ...COMPLETE, schoolEmail: 'student at rh sti' }).schoolEmail,
    ).toBeDefined();
  });

  it('leaves what the student typed untouched, so a failed submit preserves the input', () => {
    const typed: InformationValues = {
      ...COMPLETE,
      course: '  BSIT  ',
      schoolEmail: 'not an email',
    };
    const errors = validateInformation(typed);

    expect(typed).toEqual({ ...COMPLETE, course: '  BSIT  ', schoolEmail: 'not an email' });
    expect(errors.schoolEmail).toBeDefined();
    expect(normalizeInformation(typed).course).toBe('BSIT');
  });
});

describe('the patch sent to the API', () => {
  it('is null when nothing was edited, because an empty PATCH is refused', () => {
    expect(buildInformationPatch(COMPLETE, COMPLETE)).toBeNull();
    expect(
      buildInformationPatch({ ...COMPLETE, course: '  BS Computer Engineering ' }, COMPLETE),
    ).toBeNull();
  });

  it('carries only the fields that changed', () => {
    expect(buildInformationPatch({ ...COMPLETE, yearLevel: '4' }, COMPLETE)).toEqual({
      yearLevel: '4',
    });
  });

  it('sends a field the student cleared, rather than dropping it', () => {
    expect(buildInformationPatch({ ...COMPLETE, address: '' }, COMPLETE)).toEqual({ address: '' });
  });
});

describe('completeness', () => {
  it('lists everything outstanding in the same order the API does', () => {
    const readiness = readinessFor(
      emptyInformation(),
      {
        hasPhotograph: false,
        hasSignature: false,
      },
      IDENTITY,
    );

    expect(readiness.canSubmit).toBe(false);
    expect(readiness.missing).toEqual(['student_information', 'photograph', 'signature']);
  });

  it('counts information as present without a signature, and points at the signature', () => {
    const readiness = readinessFor(
      COMPLETE,
      { hasPhotograph: true, hasSignature: false },
      IDENTITY,
    );

    expect(readiness.missing).toEqual(['signature']);
    expect(MISSING_ITEM_SECTION[readiness.missing[0]!]).toBe('signature');
  });

  it('is satisfied once every field and both documents are there', () => {
    expect(readinessFor(COMPLETE, BOTH_DOCUMENTS, IDENTITY).canSubmit).toBe(true);
  });

  it('is not satisfied when the roster itself has no number to snapshot', () => {
    const readiness = readinessFor(COMPLETE, BOTH_DOCUMENTS, { ...IDENTITY, studentNumber: '' });

    expect(readiness.canSubmit).toBe(false);
    expect(readiness.missing).toEqual(['student_information']);
  });
});

describe('failures reported by the API', () => {
  it('keys field problems to the box they belong to, keeping the server sentence', () => {
    const { fields, sections } = issuesFromServer([
      { path: 'schoolEmail', message: 'Enter a valid school email address.' },
      { path: 'course', message: 'Too long.' },
    ]);

    expect(fields).toEqual({
      schoolEmail: 'Enter a valid school email address.',
      course: 'Too long.',
    });
    expect(sections).toEqual([]);
  });

  it('treats an incomplete-submission refusal as a section, not as a field error', () => {
    // This is the 422 the readiness gate raises: the paths are parts of the application, and
    // printing one under a text box would be describing a box that is already filled in.
    const { fields, sections } = issuesFromServer([
      { path: 'photo', message: 'Upload your ID photograph.' },
      {
        path: 'information',
        message: 'Complete the course, year level, address, contact number and email.',
      },
    ]);

    expect(fields).toEqual({});
    expect(sections).toEqual(['photo', 'information']);
  });

  it('keeps the first sentence a field reports', () => {
    const { fields } = issuesFromServer([
      { path: 'address', message: 'first' },
      { path: 'address', message: 'second' },
    ]);

    expect(fields.address).toBe('first');
  });
});

describe('the submit control', () => {
  const ready = readinessFor(COMPLETE, BOTH_DOCUMENTS, IDENTITY);

  it('refuses before the student confirms, in words', () => {
    expect(
      submitGate({
        hasFieldErrors: false,
        readiness: ready,
        confirmed: false,
        pending: false,
        submitted: false,
      }),
    ).toEqual({ allowed: false, blocked: 'Tick the confirmation to submit.' });
  });

  it('refuses while a submission is in flight, which is the accidental double-click', () => {
    expect(
      submitGate({
        hasFieldErrors: false,
        readiness: ready,
        confirmed: true,
        pending: true,
        submitted: false,
      }),
    ).toEqual({ allowed: false, blocked: 'Your submission is on its way.' });
  });

  it('refuses again once the application has been submitted', () => {
    expect(
      submitGate({
        hasFieldErrors: false,
        readiness: ready,
        confirmed: true,
        pending: false,
        submitted: true,
      }),
    ).toEqual({ allowed: false, blocked: 'This application is already submitted.' });
  });

  it('refuses when a field is wrong, and says nothing when a part of the application is missing', () => {
    const withError = submitGate({
      hasFieldErrors: true,
      readiness: ready,
      confirmed: true,
      pending: false,
      submitted: false,
    });
    expect(withError.allowed).toBe(false);
    expect(withError.blocked).toBe('Correct the fields marked above.');

    const incomplete = submitGate({
      hasFieldErrors: false,
      readiness: readinessFor(COMPLETE, { hasPhotograph: true, hasSignature: false }, IDENTITY),
      confirmed: true,
      pending: false,
      submitted: false,
    });
    expect(incomplete.allowed).toBe(false);
    // No sentence: the page shows what is outstanding instead of a message under a button.
    expect(incomplete.blocked).toBeNull();
  });

  it('allows exactly one submission: complete, confirmed, nothing in flight, not yet sent', () => {
    expect(
      submitGate({
        hasFieldErrors: false,
        readiness: ready,
        confirmed: true,
        pending: false,
        submitted: false,
      }),
    ).toEqual({ allowed: true, blocked: null });
  });
});
