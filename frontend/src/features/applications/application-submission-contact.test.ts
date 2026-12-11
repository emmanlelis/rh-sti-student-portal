import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * What the emergency-contact section of the student's page is allowed to look like.
 *
 * The behaviour itself - which box is blamed, what a patch body contains, what one line of text
 * looks like - is argued in `emergency-contact-form.test.ts` and, one tier down, by the HTTP tests
 * around `PATCH /students/:id/emergency-contact`. What no unit test can reach is the wiring, because
 * this repository has no DOM runner: three inputs mounted from the right table, a write aimed at the
 * account instead of the draft, and a review step that refuses a number nobody has sent. Those are
 * each a line or two of a component, and each one is the sort of line that goes quietly wrong while
 * every test in the suite stays green.
 *
 * So these read the sources. They assert ordering and identity, not layout - the order of the gates
 * in `toReview` is a rule about what a student is told, and which of two `formatEmergencyContact`
 * arguments a screen passes is the difference between showing the school's answer and showing what
 * happens to be typed in a box.
 */

const submission = readFileSync(
  new URL('../../components/applications/ApplicationSubmission.tsx', import.meta.url),
  'utf8',
);
const studentPage = readFileSync(
  new URL('../../pages/StudentApplicationPage.tsx', import.meta.url),
  'utf8',
);
const reviewPage = readFileSync(
  new URL('../../pages/admin/ReviewDetailPage.tsx', import.meta.url),
  'utf8',
);
const hooks = readFileSync(new URL('./use-application-form.ts', import.meta.url), 'utf8');
const informationModel = readFileSync(
  new URL('./application-form-model.ts', import.meta.url),
  'utf8',
);

describe('the boxes on the submission page', () => {
  it('are mounted from the table that describes them', async () => {
    // One list of labels, ceilings and input types, rendered rather than restated: a local copy
    // here would be free to disagree with the validation that reads the same table.
    expect(submission).toContain("from '../../features/applications/emergency-contact-form'");
    expect(submission).toContain('EMERGENCY_CONTACT_FIELDS.map');
    expect(submission).not.toContain('emergencyContactName');
  });

  it('are given the account they write to', () => {
    // The route is addressed by student id and the session already holds it, so the page has to
    // hand it down; without it every box on the section is stranded behind a disabled button.
    expect(studentPage).toContain('studentId={student?.id ?? null}');
  });
});

describe('where the contact is saved', () => {
  it('is the student record, and only the student record', () => {
    expect(hooks).toContain('/api/v1/students/${studentId}/emergency-contact');
    expect(hooks).toContain('apiPatch<WireStudentRecord>');
    // Both screens that show the value are invalidated: the record itself, and the application
    // whose detail read carries it. A queue that kept the old number would be a stale row with a
    // fresh save notice on it.
    expect(hooks).toContain("queryKey: ['student-record', studentId]");
    expect(hooks).toContain('refreshApplication(queryClient, applicationId');
  });

  it('never travels with the snapshot the submit freezes', () => {
    // The five information fields are the application's own payload. If the contact ever joined
    // them it would be copied into `application_information` at submit and the account would stop
    // being the one authority - which is the whole reason this write exists.
    expect(informationModel).not.toContain('emergencyContact');
  });
});

describe('what the review step is allowed to show', () => {
  it('reads the saved value, never the typed one', () => {
    expect(submission).toContain(
      'const savedContactText = formatEmergencyContact(application.emergencyContact);',
    );
    expect(submission).toContain(
      "value={savedContactText.length > 0 ? savedContactText : 'Nothing on file'}",
    );
  });

  it('refuses to open while the boxes and the record disagree', () => {
    const informationGate = submission.indexOf('Object.keys(submitErrors).length > 0');
    const unsavedGate = submission.indexOf('if (patch !== null)');
    const contactGate = submission.indexOf('if (contactPatch !== null)');
    const uploadGate = submission.indexOf('if (!readiness.canSubmit)');

    // In page order, so the student is told about the first thing on the screen that is wrong, and
    // ahead of the uploads: an unfinished contact is fixable in ten seconds and should not be
    // discovered behind a photograph error.
    expect(informationGate).toBeGreaterThan(-1);
    expect(contactGate).toBeGreaterThan(informationGate);
    expect(uploadGate).toBeGreaterThan(contactGate);

    // The unsaved-information gate belongs between them, and exists because of what it replaced:
    // a student who typed all five fields and never pressed Save reached the review step, and the
    // submit the school runs judged the empty columns behind it. `readinessFor` reads the boxes,
    // so nothing else on this page can notice the difference.
    expect(unsavedGate).toBeGreaterThan(informationGate);
    expect(unsavedGate).toBeLessThan(contactGate);
    expect(unsavedGate).toBeLessThan(submission.indexOf(`setStage('review')`));
  });

  it('names the control that clears the refusal', () => {
    const gate = submission.slice(
      submission.indexOf('if (patch !== null)'),
      submission.indexOf('if (contactPatch !== null)'),
    );

    // A refusal that does not say what to press is a dead end: the button it wants is labelled
    // "Save for later", three words that do not appear anywhere in the sentence the student reads.
    expect(gate).toContain('"Save for later"');
    expect(gate).toContain('setNote(');
    expect(gate).toContain('return;');
  });

  it('holds the Save shut on an incomplete or unchanged contact', () => {
    const disabled = submission.slice(
      submission.indexOf('id="save-emergency-contact"'),
      submission.indexOf('id="save-emergency-contact"') + 400,
    );

    expect(disabled).toContain('studentId === null');
    expect(disabled).toContain('contactPatch === null');
    expect(disabled).toContain('Object.keys(contactErrors).length > 0');
    expect(disabled).toContain('saveContact.isPending');
  });
});

describe('what the screens may promise', () => {
  it('says the school holds the number, and does not promise the card prints it', () => {
    // `IdCardFace` renders the frozen snapshot - name, course, student number, email, signature -
    // and has no emergency block. A sentence telling a student that their mother's number is going
    // on plastic is a claim about a feature that does not exist yet.
    for (const source of [submission, studentPage, reviewPage]) {
      expect(source).not.toMatch(/prints? on (your|the) ID/iu);
      expect(source).not.toContain('card prints');
    }

    expect(submission).toContain('Saved to your student record.');
  });

  it('shows the reviewer the live account value outside the answers as filed', () => {
    const asFiled = reviewPage.indexOf('Student record as filed');
    const asFiledEnds = reviewPage.indexOf('</dl>', asFiled);
    const contact = reviewPage.indexOf('Emergency contact on the account now');

    expect(asFiled).toBeGreaterThan(-1);
    expect(contact).toBeGreaterThan(asFiledEnds);
    expect(reviewPage).toContain('formatEmergencyContact(application.emergencyContact)');
  });
});
