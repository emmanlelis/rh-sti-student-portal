import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { APPLICATION_TEXT_LIMITS } from '@rh-sti/shared';

import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { testKnex } from './support/db.js';
import {
  API,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
  verifyStudentAccount,
  type RegisteredStudent,
} from './support/live-app.js';

/**
 * Phase 4: the requests the student's form makes, in the order it makes them.
 *
 * The endpoints are not new - Phase 2 built the draft, the patch, the upload and the
 * submission, and Phase 3 built the round trip a send-back takes. What is new is that a
 * browser now drives them in sequence, and a sequence is a different thing to prove: the form
 * sends one field at a time, replaces an image before it submits, and after a correction it
 * edits the same application it started with. Against a fake, an ordering mistake looks like
 * a passing test; here the second upload is a real second row, the sequence-generated number is
 * a real number, and the row lock on the resubmission is a real lock.
 *
 * One test in here is not about order but about a shared constant: the field ceiling the form
 * counts against is the ceiling this API refuses, and it is worth proving that on the wire and
 * not only in the schema.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

/**
 * What this student's form types, as one legal programme.
 *
 * The application asks for a grade, the track that grade is organised under and the cluster inside
 * it, so all three are named here and they name one school answer rather than three free boxes: this
 * student is in the Academic Track, so the cluster is one of the five that track offers.
 */
const INFORMATION = {
  grade: '11',
  section: 'Rizal',
  track: 'Academic Track',
  cluster: 'Business and Entrepreneurship',
  address: 'Purok 4, Brgy. San Isidro',
  contactNumber: '09171234567',
};

function patch(applicationId: string, token: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/applications/${applicationId}`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function submit(applicationId: string, token: string) {
  return request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${token}`)
    .send();
}

function detail(applicationId: string, token: string) {
  return request(app)
    .get(`${API}/applications/${applicationId}`)
    .set('Authorization', `Bearer ${token}`);
}

function decide(token: string, applicationId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function queue(token: string) {
  return request(app).get(`${API}/review/queue`).set('Authorization', `Bearer ${token}`);
}

function historyOf(applicationId: string) {
  return testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')
    .select('from_status', 'to_status', 'changed_by_role', 'reason');
}

function documentsOf(applicationId: string) {
  return testKnex('student_documents')
    .where({ application_id: applicationId })
    .orderBy('id', 'asc')
    .select('document_type', 'version', 'is_current', 'replaced_at');
}

/** A submitted application, reached the way the form reaches it. */
async function submittedApplication(
  student: RegisteredStudent,
): Promise<{ id: string; applicationNumber: string }> {
  const draft = await openDraft(app, student.token, INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
  // The office judges the account before the student may ask: an unverified one is refused below.
  await verifyStudentAccount(app, student);

  const response = await submit(draft.id, student.token);
  if (response.status !== 200) {
    throw new Error(`Submission failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return draft;
}

describe('the sequence the form sends', () => {
  it('opens a draft with no body, edits one field at a time, then submits', async () => {
    const student = await registerStudent(app, { seed: 71 });

    // The Start button: nothing typed yet, and the form says so with an empty JSON object.
    const opened = await openDraft(app, student.token, {});
    expect(opened.applicationNumber).toBe(`APP-${new Date().getFullYear()}-000001`);

    const first = await patch(opened.id, student.token, { track: INFORMATION.track });
    expect(first.status).toBe(200);
    expect(first.body.application.readiness.missing).toEqual(
      expect.arrayContaining(['student_information', 'photograph', 'signature']),
    );

    await patch(opened.id, student.token, { grade: INFORMATION.grade });
    await patch(opened.id, student.token, { section: INFORMATION.section });
    // A cluster on its own is a legal save: the track it belongs under is already on the row, and
    // the request that cannot see it does not get to veto the answer.
    await patch(opened.id, student.token, { cluster: INFORMATION.cluster });
    await patch(opened.id, student.token, { address: INFORMATION.address });
    await patch(opened.id, student.token, { contactNumber: INFORMATION.contactNumber });

    await upload(app, student.token, opened.id, 'photo', jpegBuffer(240, 320));
    const replaced = await upload(app, student.token, opened.id, 'photo', pngBuffer(300, 400));
    expect(replaced.status).toBe(201);
    await upload(app, student.token, opened.id, 'signature', pngBuffer(300, 110));

    const before = await detail(opened.id, student.token);
    expect(before.body.application.readiness).toEqual({ canSubmit: true, missing: [] });
    expect(before.body.application.documents.photo).toMatchObject({
      version: 2,
      mimeType: 'image/png',
      widthPx: 300,
    });

    await verifyStudentAccount(app, student);
    const submitted = await submit(opened.id, student.token);
    expect(submitted.status).toBe(200);
    expect(submitted.body.application).toMatchObject({ status: 'submitted' });

    const row = await testKnex('id_applications').where({ id: opened.id }).first();
    expect(row?.status).toBe('submitted');
    expect(row?.track).toBe(INFORMATION.track);
    expect(row?.grade).toBe(INFORMATION.grade);
    // The column the rename added, proven to survive the whole trip: typed in a PATCH of its own,
    // read back off the row the submission froze.
    expect(row?.cluster).toBe(INFORMATION.cluster);
    expect(row?.section).toBe(INFORMATION.section);
    expect(row?.submitted_at).toBeInstanceOf(Date);

    // Two photographs on the table, one of them current: replacing is not deleting.
    const documents = await documentsOf(opened.id);
    expect(documents.filter((document) => document.document_type === 'photo')).toHaveLength(2);
    expect(
      documents
        .filter((document) => document.is_current)
        .map((d) => d.document_type)
        .sort(),
    ).toEqual(['photo', 'signature']);
  });

  it('refuses a form whose boxes were filled but never saved', async () => {
    // The submit judges the columns; the form judged the typing. A student who entered all six
    // fields, uploaded both documents and pressed nothing but Review reached this refusal and
    // read it as a lie - the boxes on their screen said complete - so the API's side of the
    // difference is worth pinning next to the gate in `toReview` that now prevents it.
    const student = await registerStudent(app, { seed: 79 });
    const draft = await openDraft(app, student.token, {});

    await upload(app, student.token, draft.id, 'photo', jpegBuffer(240, 320));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(300, 110));
    await verifyStudentAccount(app, student);

    const refused = await submit(draft.id, student.token);
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toBe('The application is not complete yet.');
    expect(refused.body.error.details).toEqual([
      {
        path: 'information',
        message: 'Grade, section, track, cluster, address and contact number.',
      },
    ]);

    // Nothing about what the student typed changed between the two requests - only where the
    // school could read it. One PATCH and the same submit is accepted.
    const saved = await patch(draft.id, student.token, INFORMATION);
    expect(saved.status).toBe(200);
    expect(saved.body.application.readiness).toEqual({ canSubmit: true, missing: [] });

    const submitted = await submit(draft.id, student.token);
    expect(submitted.status).toBe(200);
    expect(submitted.body.application.status).toBe('submitted');
  });

  it('refuses a request that carries no body, which is why the form sends an empty object', async () => {
    const student = await registerStudent(app, { seed: 78 });

    // Found by clicking the real Start button: a POST with no body at all reaches the schema as
    // `undefined`, not as `{}`, and every field is optional rather than absent. The form has to
    // say "no information yet" in words the API can read.
    const bodyless = await request(app)
      .post(`${API}/applications`)
      .set('Authorization', `Bearer ${student.token}`)
      .send();

    expect(bodyless.status).toBe(422);
    expect(await testKnex('id_applications').where({ student_id: student.studentId })).toHaveLength(
      0,
    );

    const opened = await openDraft(app, student.token, {});
    expect(opened.applicationNumber).toBe(`APP-${new Date().getFullYear()}-000001`);
  });

  it('refuses an address one character past the limit the form counts down to', async () => {
    const student = await registerStudent(app, { seed: 72 });
    const draft = await openDraft(app, student.token, {});

    const atLimit = await patch(draft.id, student.token, {
      address: 'x'.repeat(APPLICATION_TEXT_LIMITS.address),
    });
    expect(atLimit.status).toBe(200);

    const over = await patch(draft.id, student.token, {
      address: `${'x'.repeat(APPLICATION_TEXT_LIMITS.address)}y`,
    });
    expect(over.status).toBe(422);
    expect(over.body.error.details.map((detail: { path: string }) => detail.path)).toContain(
      'address',
    );

    // The refused value never reached the row.
    const row = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(row?.address).toBe('x'.repeat(APPLICATION_TEXT_LIMITS.address));

    // The three choices the school owns are refused in the same place and for the same reason: not
    // for length, but because a TechPro cluster under the Academic Track is a contradiction the card
    // would have to print. Nothing of the refused pair reached the row either.
    const mismatched = await patch(draft.id, student.token, {
      track: 'TechPro Track',
      cluster: INFORMATION.cluster,
    });
    expect(mismatched.status).toBe(422);
    expect(mismatched.body.error.details.map((detail: { path: string }) => detail.path)).toContain(
      'cluster',
    );

    const afterMismatch = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(afterMismatch?.track).toBeNull();
    expect(afterMismatch?.cluster).toBeNull();
  });

  it('keeps a draft out of the review queue until the student submits', async () => {
    const student = await registerStudent(app, { seed: 73 });
    const admin = await seedAdmin(app);
    const draft = await openDraft(app, student.token, INFORMATION);

    expect((await queue(admin.token)).body.items).toHaveLength(0);

    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
    expect((await queue(admin.token)).body.items).toHaveLength(0);

    await verifyStudent(app, admin.token, student.studentId);
    await submit(draft.id, student.token);

    const items = (await queue(admin.token)).body.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      applicationId: draft.id,
      status: 'submitted',
      grade: INFORMATION.grade,
      track: INFORMATION.track,
      review: { photo: 'pending', signature: 'pending', info: 'pending', reason: null },
    });
  });
});

describe('a correction round, driven by the same form', () => {
  it('refuses edits while submitted and allows them again once sent back', async () => {
    const student = await registerStudent(app, { seed: 74 });
    const admin = await seedAdmin(app);
    const draft = await submittedApplication(student);

    expect((await patch(draft.id, student.token, { address: 'Somewhere else' })).status).toBe(409);
    expect((await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260))).status).toBe(
      409,
    );

    // The refused upload left nothing behind, because the editability check runs before the
    // bytes reach the storage provider: no third document row, and no version 2 to confuse the
    // reviewer who reads this application next.
    const afterRefusal = await documentsOf(draft.id);
    expect(afterRefusal).toHaveLength(2);
    expect(afterRefusal.map((document) => document.document_type).sort()).toEqual([
      'photo',
      'signature',
    ]);
    expect(afterRefusal.every((document) => document.version === 1 && document.is_current)).toBe(
      true,
    );

    const sent = await decide(admin.token, draft.id, {
      decision: 'request_correction',
      reason: 'The photograph is too dark, and add the city to your address.',
      items: { photo: 'rejected', info: 'rejected' },
    });
    expect(sent.status).toBe(200);

    expect((await patch(draft.id, student.token, { address: 'Mandaue City' })).status).toBe(200);
    expect((await upload(app, student.token, draft.id, 'photo', pngBuffer(320, 400))).status).toBe(
      201,
    );
  });

  it('continues the sent-back application instead of opening a second draft', async () => {
    const student = await registerStudent(app, { seed: 75 });
    const admin = await seedAdmin(app);
    const draft = await submittedApplication(student);
    await decide(admin.token, draft.id, {
      decision: 'request_correction',
      reason: 'Add the city to your address.',
      items: { info: 'rejected' },
    });

    // What the page does when a student returns to it: the same id, and still one row.
    const again = await openDraft(app, student.token, {});
    expect(again.id).toBe(draft.id);
    expect(await testKnex('id_applications').where({ student_id: student.studentId })).toHaveLength(
      1,
    );
  });

  it('resubmits with the replaced photograph, a clean sheet of verdicts and both rounds kept', async () => {
    const student = await registerStudent(app, { seed: 76 });
    const admin = await seedAdmin(app);
    const draft = await submittedApplication(student);
    await decide(admin.token, draft.id, {
      decision: 'request_correction',
      reason: 'Retake the photograph and add the city.',
      items: { photo: 'rejected', info: 'rejected' },
    });

    await patch(draft.id, student.token, { address: 'Purok 4, Mandaue City' });
    const replacement = await upload(app, student.token, draft.id, 'photo', pngBuffer(320, 400));
    expect(replacement.body.document).toMatchObject({ version: 2, isCurrent: true });

    expect((await submit(draft.id, student.token)).status).toBe(200);

    const row = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(row?.status).toBe('submitted');
    expect(row?.address).toBe('Purok 4, Mandaue City');
    // The verdicts describe the round being judged, not the one that was refused.
    expect(row?.photo_review_status).toBe('pending');
    expect(row?.info_review_status).toBe('pending');
    expect(row?.decision_reason).toBeNull();
    expect(row?.reviewed_by).toBeNull();

    // What the student sees before resubmitting, and what the timeline holds afterwards.
    const corrections = await detail(draft.id, student.token);
    expect(corrections.body.application.documents.photo.version).toBe(2);

    const history = await historyOf(draft.id);
    expect(history.map((entry) => `${entry.from_status}->${entry.to_status}`)).toEqual([
      'draft->submitted',
      'submitted->under_review',
      'under_review->needs_correction',
      'needs_correction->submitted',
    ]);
    expect(history[2]).toMatchObject({
      to_status: 'needs_correction',
      reason: 'Retake the photograph and add the city.',
      changed_by_role: 'admin',
    });
    expect(history[3]?.reason).toBeNull();

    // The queue shows the second round with the new photograph and nothing decided.
    const items = (await queue(admin.token)).body.items;
    expect(items).toHaveLength(1);
    expect(items[0].review).toMatchObject({ photo: 'pending', info: 'pending', reason: null });

    const adminDetail = await detail(draft.id, admin.token);
    expect(adminDetail.body.application.documents.photo).toMatchObject({
      version: 2,
      mimeType: 'image/png',
    });
  });
});

describe('ownership, at every endpoint the form touches', () => {
  it('refuses another student a patch, an upload and a submission', async () => {
    const owner = await registerStudent(app, { seed: 77, studentNumber: '2026-08001' });
    const other = await registerStudent(app, { seed: 78, studentNumber: '2026-08002' });
    const draft = await openDraft(app, owner.token, {});

    // The intruder's account is judged first, so the 403 on the submit is the ownership rule and
    // not the account rule wearing the same status code.
    await verifyStudentAccount(app, other);

    expect((await patch(draft.id, other.token, { track: 'Academic Track' })).status).toBe(403);
    expect((await upload(app, other.token, draft.id, 'photo', jpegBuffer(200, 260))).status).toBe(
      403,
    );
    expect((await submit(draft.id, other.token)).status).toBe(403);

    // Nothing at all was written by the three refusals.
    expect(await testKnex('student_documents').where({ application_id: draft.id })).toHaveLength(0);
    const row = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(row?.track).toBeNull();
    expect(row?.status).toBe('draft');
  });

  it('reads back only the student number that belongs to the caller', async () => {
    const owner = await registerStudent(app, { seed: 79, studentNumber: '2026-08003' });
    const other = await registerStudent(app, { seed: 80, studentNumber: '2026-08004' });
    const draft = await openDraft(app, owner.token, INFORMATION);

    const own = await detail(draft.id, owner.token);
    expect(own.body.application.information.studentNumber).toBe('2026-08003');
    expect(own.body.application.history).toHaveLength(0);

    const peek = await detail(draft.id, other.token);
    expect(peek.status).toBe(403);

    const list = await request(app)
      .get(`${API}/applications?perPage=1`)
      .set('Authorization', `Bearer ${other.token}`);
    expect(list.body.items).toHaveLength(0);
  });
});
