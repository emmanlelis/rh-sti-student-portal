import { readFileSync } from 'node:fs';

import {
  ACADEMIC_CLUSTERS,
  APPLICATION_TEXT_LIMITS,
  GRADES,
  STUDENT_ACCOUNT_STATUSES,
  TECHPRO_CLUSTERS,
  TRACKS,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import type { WireApplicationInformation } from './types';
import {
  FIELD_LABELS,
  MISSING_ITEM_SECTION,
  accountStartNotice,
  accountSubmitNotice,
  buildInformationPatch,
  emptyInformation,
  informationFromApplication,
  isChoiceField,
  issuesFromServer,
  normalizeInformation,
  optionsFor,
  readinessFor,
  submitGate,
  validateDraft,
  validateInformation,
  withChoice,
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
  grade: '12',
  section: 'Sto. Domingo',
  track: 'Academic Track',
  cluster: 'Business and Entrepreneurship',
  address: 'Purok 4, Brgy. San Roque',
  contactNumber: '+63 917 555 0123',
};

const IDENTITY = { fullName: 'Juan Dela Cruz', studentNumber: '2026-00001' };

const BOTH_DOCUMENTS = { hasPhotograph: true, hasSignature: true };

function information(
  overrides: Partial<WireApplicationInformation> = {},
): WireApplicationInformation {
  return {
    fullName: 'Juan Dela Cruz',
    studentNumber: '2026-00001',
    grade: null,
    section: null,
    track: null,
    cluster: null,
    address: null,
    contactNumber: null,
    ...overrides,
  };
}

describe('values taken from a saved application', () => {
  it('reads the editable fields and nothing else', () => {
    const values = informationFromApplication(information({ grade: '11' }));

    expect(values).toEqual({
      grade: '11',
      section: '',
      track: '',
      cluster: '',
      address: '',
      contactNumber: '',
    });
    // The identity is displayed, never typed: no name and no student number in the form state.
    expect(values).not.toHaveProperty('fullName');
    expect(values).not.toHaveProperty('studentNumber');
  });

  it('starts empty rather than undefined, so a controlled input always has a value', () => {
    expect(emptyInformation()).toEqual({
      grade: '',
      section: '',
      track: '',
      cluster: '',
      address: '',
      contactNumber: '',
    });
  });
});

/**
 * The three chosen boxes.
 *
 * Grade, tracks and cluster are the school's own lists rather than free text, which moves two
 * questions onto the form that it used not to have to answer: what a box may offer, and what
 * happens to the answer of the box below it when the one above changes.
 */
describe('the chosen fields', () => {
  it('offers the school lists and types the three as choices', () => {
    expect(optionsFor('grade', COMPLETE)).toEqual(GRADES);
    expect(optionsFor('track', COMPLETE)).toEqual(TRACKS);
    expect(optionsFor('address', COMPLETE)).toBeNull();
    expect(isChoiceField('grade')).toBe(true);
    expect(isChoiceField('track')).toBe(true);
    expect(isChoiceField('cluster')).toBe(true);
    expect(isChoiceField('address')).toBe(false);
    expect(isChoiceField('contactNumber')).toBe(false);
  });

  it('offers only the clusters of the track that was chosen', () => {
    expect(optionsFor('cluster', COMPLETE)).toEqual(ACADEMIC_CLUSTERS);
    expect(optionsFor('cluster', { ...COMPLETE, track: 'TechPro Track' })).toEqual(
      TECHPRO_CLUSTERS,
    );
    // Nothing honest to offer before a track is picked - which is why the box is shut, not full.
    expect(optionsFor('cluster', { ...COMPLETE, track: '' })).toEqual([]);
  });

  it('refuses an answer that is not on the list', () => {
    expect(validateInformation({ ...COMPLETE, grade: 'Grade 10' }).grade).toBe('Choose 11 or 12.');
    expect(validateInformation({ ...COMPLETE, track: 'Academic' }).track).toBeDefined();
  });

  it('refuses a cluster that belongs to the other track', () => {
    expect(validateInformation({ ...COMPLETE, cluster: 'Maritime' }).cluster).toBe(
      'Choose a cluster that belongs to the track.',
    );
    expect(validateInformation({ ...COMPLETE, cluster: 'Maritime' }).track).toBeUndefined();
  });

  it('clears the cluster the moment the track changes', () => {
    // A cluster is a division of a track, so the one already typed stops describing the student the
    // second the track moves - and leaving it in place would ask them to notice that themselves.
    const switched = withChoice(COMPLETE, 'track', 'TechPro Track');

    expect(switched.track).toBe('TechPro Track');
    expect(switched.cluster).toBe('');
    expect(withChoice(COMPLETE, 'grade', '11')).toEqual({ ...COMPLETE, grade: '11' });
    expect(switched.address).toBe(COMPLETE.address);
  });

  it('refuses a wrong choice in a draft, but never a blank one', () => {
    // A draft may be unfinished, so a cleared grade costs nothing. An answer the API would reject
    // is still worth saying before the save rather than after it.
    expect(validateDraft({ ...COMPLETE, grade: '', cluster: '' })).toEqual({});
    expect(validateDraft({ ...COMPLETE, grade: 'Grade 10' })).toEqual({
      grade: 'Choose 11 or 12.',
    });
    expect(Object.keys(validateDraft({ ...COMPLETE, track: 'TechPro Track' }))).toEqual([
      'cluster',
    ]);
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

  it('leaves what the student typed untouched, so a failed submit preserves the input', () => {
    const typed: InformationValues = {
      ...COMPLETE,
      address: '  Purok 4, Brgy. San Roque  ',
      contactNumber: 'not a phone',
    };
    const errors = validateInformation(typed);

    expect(typed).toEqual({
      ...COMPLETE,
      address: '  Purok 4, Brgy. San Roque  ',
      contactNumber: 'not a phone',
    });
    expect(errors.contactNumber).toBeDefined();
    expect(normalizeInformation(typed).address).toBe('Purok 4, Brgy. San Roque');
  });
});

describe('the patch sent to the API', () => {
  it('is null when nothing was edited, because an empty PATCH is refused', () => {
    expect(buildInformationPatch(COMPLETE, COMPLETE)).toBeNull();
    expect(
      buildInformationPatch({ ...COMPLETE, address: '  Purok 4, Brgy. San Roque  ' }, COMPLETE),
    ).toBeNull();
  });

  it('carries only the fields that changed', () => {
    expect(buildInformationPatch({ ...COMPLETE, grade: '11' }, COMPLETE)).toEqual({
      grade: '11',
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
      { path: 'contactNumber', message: 'Enter a valid mobile number.' },
      { path: 'grade', message: 'Choose 11 or 12.' },
    ]);

    expect(fields).toEqual({
      contactNumber: 'Enter a valid mobile number.',
      grade: 'Choose 11 or 12.',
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
        message: 'Complete the grade, track, cluster, address and contact number.',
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
        accountStatus: 'verified',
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
        accountStatus: 'verified',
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
        accountStatus: 'verified',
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
      accountStatus: 'verified',
      hasFieldErrors: true,
      readiness: ready,
      confirmed: true,
      pending: false,
      submitted: false,
    });
    expect(withError.allowed).toBe(false);
    expect(withError.blocked).toBe('Correct the fields marked above.');

    const incomplete = submitGate({
      accountStatus: 'verified',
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

  it('allows exactly one submission: verified, complete, confirmed, nothing in flight, not yet sent', () => {
    expect(
      submitGate({
        accountStatus: 'verified',
        hasFieldErrors: false,
        readiness: ready,
        confirmed: true,
        pending: false,
        submitted: false,
      }),
    ).toEqual({ allowed: true, blocked: null });
  });

  it('holds the button shut for every account status but a verified one', () => {
    for (const accountStatus of STUDENT_ACCOUNT_STATUSES) {
      const gate = submitGate({
        accountStatus,
        hasFieldErrors: false,
        readiness: ready,
        confirmed: true,
        pending: false,
        submitted: false,
      });

      expect(gate.allowed).toBe(accountStatus === 'verified');
      if (accountStatus !== 'verified') {
        // Unlike a missing photograph, this refusal has to be said out loud: there is nothing on
        // the form the student can do about it.
        expect(gate.blocked).toMatch(/verify|accept/i);
      }
    }
  });

  it('says the account before it says anything about the form', () => {
    // A student who is both unverified and incomplete has one problem, not two: telling them to
    // upload a photograph they cannot submit would send them to the wrong desk.
    const unverifiedAndBroken = submitGate({
      accountStatus: 'pending',
      hasFieldErrors: true,
      readiness: readinessFor(COMPLETE, { hasPhotograph: false, hasSignature: false }, IDENTITY),
      confirmed: false,
      pending: false,
      submitted: false,
    });

    expect(unverifiedAndBroken.blocked).toBe(accountSubmitNotice('pending'));
  });

  it('names the two verdicts apart, because what the student does next differs', () => {
    expect(accountSubmitNotice('pending')).toMatch('An administrator still needs to verify');
    expect(accountSubmitNotice('disabled')).toBe(accountSubmitNotice('pending'));
    expect(accountSubmitNotice('rejected')).toBe(
      'Your account was not accepted, so you cannot submit an application.',
    );
    expect(accountSubmitNotice('verified')).toBeNull();
  });

  it('opens the button the moment the verdict changes, on the same form', () => {
    const waiting = submitGate({
      accountStatus: 'pending',
      hasFieldErrors: false,
      readiness: ready,
      confirmed: true,
      pending: false,
      submitted: false,
    });
    const accepted = submitGate({
      accountStatus: 'verified',
      hasFieldErrors: false,
      readiness: ready,
      confirmed: true,
      pending: false,
      submitted: false,
    });

    expect(waiting.allowed).toBe(false);
    expect(accepted).toEqual({ allowed: true, blocked: null });
  });

  it('treats a missing account row as not verified, which is what the API does', () => {
    expect(
      submitGate({
        accountStatus: null,
        hasFieldErrors: false,
        readiness: ready,
        confirmed: true,
        pending: false,
        submitted: false,
      }).allowed,
    ).toBe(false);
  });
});

/**
 * The same verdict at the other end of the flow: the button that brings a draft into existence.
 *
 * Submit was gated on 2026-11-14; the start button beside an empty account was not, so a student who
 * had never been verified could still create an application and only meet the refusal at the last
 * step. These cases hold the corrected rule, and - because this suite has no DOM - read the page as
 * text to prove it is the polled status that drives the control rather than a second local guess.
 */
const STUDENT_PAGE_SOURCE = readFileSync(
  new URL('../../pages/StudentApplicationPage.tsx', import.meta.url),
  'utf8',
);

describe('starting an application with an account that has not been accepted', () => {
  it('opens for a verified account and names the two verdicts apart', () => {
    expect(accountStartNotice('verified')).toBeNull();
    expect(accountStartNotice('rejected')).toBe(
      'Your account was not accepted, so you cannot start an application.',
    );
    expect(
      STUDENT_ACCOUNT_STATUSES.filter((status) => accountStartNotice(status) !== null),
    ).toEqual(['pending', 'rejected', 'disabled']);
  });

  it('treats a missing account row as not verified, which is what the API does', () => {
    expect(accountStartNotice(null)).toBe(accountStartNotice('pending'));
  });

  it('disables the start button from the account status the page already polls', () => {
    const startButton =
      STUDENT_PAGE_SOURCE.match(/id="start-application"[\s\S]*?<\/button>/u)?.[0] ?? '';

    expect(startButton).toContain('disabled={start.isPending || isWaiting}');
    expect(STUDENT_PAGE_SOURCE).toContain('<StartDraftPanel accountStatus={accountStatus} />');
    expect(STUDENT_PAGE_SOURCE).toContain("const isWaiting = accountStatus !== 'verified';");
  });

  it('tells the student why the button will not act', () => {
    expect(STUDENT_PAGE_SOURCE).toContain('const notice = accountStartNotice(accountStatus);');
    expect(STUDENT_PAGE_SOURCE).toContain('id="account-verification-heading"');
    expect(STUDENT_PAGE_SOURCE).toContain("'Account not accepted' : 'Waiting for verification'");
  });
});
