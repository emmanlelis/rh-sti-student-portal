import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * How the grade, tracks and cluster get onto the student's page.
 *
 * The vocabulary itself - what each list holds, which cluster belongs to which track, what the
 * refusal sentences say - is argued in `application-form-model.test.ts` and, one tier down, by the
 * schema tests around `PATCH /applications/:id`. What no unit test can reach is the wiring, because
 * this repository has no DOM runner: three boxes that must be chooses rather than inputs, a cluster
 * list that follows the track above it, and a card that prints the same three answers under the same
 * three questions. Those are each a line or two of a component, and each one is the sort of line
 * that goes quietly wrong while every test in the suite stays green - a `<select` typed back into an
 * `<input` still renders, and a second copy of the lists still fills a dropdown until the day the
 * school adds a cluster to one of them.
 */

const submission = readFileSync(
  new URL('../../components/applications/ApplicationSubmission.tsx', import.meta.url),
  'utf8',
);
const model = readFileSync(new URL('./application-form-model.ts', import.meta.url), 'utf8');
const studentPage = readFileSync(
  new URL('../../pages/StudentApplicationPage.tsx', import.meta.url),
  'utf8',
);
const cardFace = readFileSync(
  new URL('../../components/print-id/IdCardFace.tsx', import.meta.url),
  'utf8',
);

describe('the three chosen boxes', () => {
  it('are mounted from the shared lists, not from a copy held by the page', () => {
    // The school's own vocabulary exists once, in `shared`, and the API validates against the same
    // arrays. A local list would be free to offer an answer the server refuses.
    expect(model).toContain("if (field === 'grade') return GRADES;");
    expect(model).toContain("if (field === 'track') return TRACKS;");
    expect(model).toContain('clustersForTrack(values.track)');
    expect(submission).toContain('optionsFor(field, values)');
    expect(submission).not.toContain('Grade 11');
  });

  it('render as selects, and the typed boxes stay inputs', () => {
    const bothBoxes = submission.slice(submission.indexOf('{options ? ('));

    expect(bothBoxes).toContain('<select');
    // Built from the list rather than written into the markup, which is what keeps this page and
    // the API answering from one vocabulary.
    expect(bothBoxes).toContain('{options.map((option) => (');
    expect(bothBoxes).toContain('<input');
    expect(bothBoxes.indexOf('<select')).toBeLessThan(bothBoxes.indexOf('<input'));
  });

  it('ask for the track before they offer a cluster', () => {
    // A cluster is a division of a track, so with no track chosen there is nothing honest to list.
    // The box says what to do instead rather than offering fifteen answers from both tracks.
    expect(submission).toContain("field === 'cluster' && values.track.length === 0");
    expect(submission).toContain("'Choose the tracks first'");
    expect(submission).toContain('disabled={options.length === 0}');
  });

  it('keep an answer filed before the lists existed, but not choosable', () => {
    // A student whose programme predates the lists must not be told their own answer is empty, and
    // must not be able to file it again once they have moved off it.
    expect(submission).toContain('const asFiled =');
    expect(submission).toContain('<option value={asFiled} disabled>');
  });
});

describe('what one change does to the others', () => {
  it('routes every box through the rule that clears the cluster', () => {
    // The one place the dependency is stated, so a fourth box added later cannot forget it; if the
    // component set `values[field] = value` directly the cluster would survive a change of track.
    expect(submission).toContain('setValues((current) => withChoice(current, field, value))');
    expect(submission.match(/edit\(field, event\.target\.value\)/gu)?.length).toBe(2);
    expect(model).toContain("if (field === 'track') next.cluster = '';");
  });
});

describe('the same three answers everywhere else', () => {
  it('are read back on the student page in the order the form asks', () => {
    const grade = studentPage.indexOf('<Field label="Grade"');
    const section = studentPage.indexOf('<Field label="Section"');
    const track = studentPage.indexOf('<Field label="Tracks"');
    const cluster = studentPage.indexOf('<Field label="Cluster"');

    expect(grade).toBeGreaterThan(-1);
    expect(section).toBeGreaterThan(grade);
    expect(track).toBeGreaterThan(section);
    expect(cluster).toBeGreaterThan(track);
    expect(studentPage).not.toContain('label="Course"');
    expect(studentPage).not.toContain('label="Year level"');
  });

  it('are printed on the card under the same questions', () => {
    // The student reads these words on the form and then on the plastic; a caption renamed on one of
    // the two is a document that answers a question nobody asked.
    for (const caption of ['Grade', 'Section', 'Tracks', 'Cluster']) {
      expect(cardFace).toContain(`<DetailLine label="${caption}"`);
      expect(studentPage).toContain(`<Field label="${caption}"`);
    }
  });

  it('names the programme the same way in the outstanding list', () => {
    expect(submission).toContain('Grade, section, tracks, cluster, address and contact number.');
    expect(studentPage).toContain('Grade, section, tracks, cluster, address and contact number.');
  });
});
