import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { testKnex } from './support/db.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  tokenFor,
  upload,
  verifyStudent,
  verifyStudentAccount,
} from './support/live-app.js';

/**
 * The application lifecycle against real rows, real defaults and real row locks.
 *
 * Three things here have no counterpart in the fake-backed suite: the `application_number`
 * that only a sequence can produce, the double-submit that two pooled connections race over,
 * and the before-update trigger that refuses a submission with no photographs attached. The
 * fake repository would happily allow all three.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

async function submit(app: Express, token: string, applicationId: string) {
  return request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${token}`)
    .send();
}

describe('the draft a student starts', () => {
  it('is created once and then continued, with a number from the sequence', async () => {
    const student = await registerStudent(app, { seed: 21 });
    const first = await openDraft(app, student.token);

    expect(first.applicationNumber).toBe(`APP-${new Date().getFullYear()}-000001`);

    const continued = await openDraft(app, student.token, { track: 'Academic Track' });
    expect(continued.id).toBe(first.id);
    expect(await testKnex('id_applications').where({ student_id: student.studentId })).toHaveLength(
      1,
    );

    // The patch went through, and the number did not change with it.
    const row = await testKnex('id_applications').where({ id: first.id }).first();
    expect(row?.track).toBe('Academic Track');
    expect(row?.application_number).toBe(first.applicationNumber);
  });

  it('gives two students two different numbers', async () => {
    const juan = await registerStudent(app, { seed: 22, studentNumber: '2026-06001' });
    const maria = await registerStudent(app, { seed: 23, studentNumber: '2026-06002' });

    const first = await openDraft(app, juan.token);
    const second = await openDraft(app, maria.token);

    expect(second.applicationNumber).toBe(`APP-${new Date().getFullYear()}-000002`);
    expect(first.id).not.toBe(second.id);
  });

  it('ignores a status and a name the client tried to invent', async () => {
    const student = await registerStudent(app, {
      seed: 24,
      firstName: 'Liza',
      lastName: 'Mendoza',
    });
    const response = await request(app)
      .post(`${API}/applications`)
      .set('Authorization', `Bearer ${student.token}`)
      .send({ ...COMPLETE_INFORMATION, status: 'approved', fullName: 'Somebody Else' });

    // Unknown keys are stripped rather than rejected, so the proof is what reached the row:
    // the state machine and the legal name stay the server's.
    expect(response.status).toBe(200);
    expect(response.body.application.status).toBe('draft');

    const row = await testKnex('id_applications')
      .where({ id: response.body.application.id })
      .first();
    expect(row?.status).toBe('draft');
    expect(row?.full_name).toBe('Liza Mendoza');
  });
});

describe('submitting', () => {
  it('refuses while a document is missing and leaves the draft where it was', async () => {
    const student = await registerStudent(app, { seed: 25 });
    const draft = await openDraft(app, student.token);

    await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260));
    await verifyStudentAccount(app, student);

    const attempt = await submit(app, student.token, draft.id);
    expect(attempt.status).toBe(422);
    expect(attempt.body.error.details.map((detail: { path: string }) => detail.path)).toEqual([
      'signature',
    ]);

    const row = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(row?.status).toBe('draft');
    expect(row?.submitted_at).toBeNull();
  });

  it('moves a complete application to submitted, with one submission timestamp', async () => {
    const student = await registerStudent(app, { seed: 26 });
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(200, 80));
    await verifyStudentAccount(app, student);

    const submitted = await submit(app, student.token, draft.id);
    expect(submitted.status).toBe(200);
    expect(submitted.body.application).toMatchObject({ status: 'submitted' });

    const row = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(row?.status).toBe('submitted');
    expect(row?.submitted_at).toBeInstanceOf(Date);
  });

  it('lets only one of two simultaneous submissions through', async () => {
    const student = await registerStudent(app, { seed: 27 });
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(200, 80));
    await verifyStudentAccount(app, student);

    // Two pooled connections, one guarded UPDATE. The loser waits on the row lock, then finds
    // zero rows matching `status in (draft, needs_correction)` and answers 409.
    const [a, b] = await Promise.all([
      submit(app, student.token, draft.id),
      submit(app, student.token, draft.id),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 409]);

    const rows = await testKnex('id_applications').where({ id: draft.id }).select('submitted_at');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.submitted_at).toBeInstanceOf(Date);
  });

  it('refuses a second submission of the same application', async () => {
    const student = await registerStudent(app, { seed: 28 });
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(200, 80));
    await verifyStudentAccount(app, student);
    expect((await submit(app, student.token, draft.id)).status).toBe(200);

    const again = await submit(app, student.token, draft.id);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/already been submitted/iu);
  });

  it('will not let information change afterwards', async () => {
    const student = await registerStudent(app, { seed: 29 });
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(200, 80));
    await verifyStudentAccount(app, student);
    await submit(app, student.token, draft.id);

    const patch = await request(app)
      .patch(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`)
      .send({ track: 'Academic Track', cluster: 'Field Experience' });

    expect(patch.status).toBe(409);
    expect((await testKnex('id_applications').where({ id: draft.id }).first())?.track).not.toBe(
      'Academic Track',
    );
  });

  it('is blocked by the database even when the API is bypassed', async () => {
    const student = await registerStudent(app, { seed: 30 });
    const draft = await openDraft(app, student.token);

    // The readiness gate is a service rule; the trigger underneath it is the schema's. A later
    // phase that writes the table directly - a queue worker, a migration script - hits it.
    await expect(
      testKnex('id_applications')
        .update({ status: 'submitted', submitted_at: testKnex.fn.now() })
        .where({ id: draft.id }),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('submitting before the office has judged the account', () => {
  /**
   * The student's rule, on real rows: an account a self-registration left pending may do
   * everything except submit.
   *
   * The unit suite proves the response shape; what only PostgreSQL can answer is that the verdict
   * is read from `student_accounts` inside the same transaction that flips the application, so the
   * refusal cannot be talked past by an administrator who verifies the account a moment later, and
   * that the refuse leaves the ledger as empty as it found it.
   */
  it('refuses a pending account and leaves the completed draft exactly where it was', async () => {
    const student = await registerStudent(app, { seed: 40 });
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(200, 80));

    const refused = await submit(app, student.token, draft.id);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('VERIFICATION_PENDING');
    expect(refused.body.error.message).toMatch(/administrator still needs to verify/iu);

    const row = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(row?.status).toBe('draft');
    expect(row?.submitted_at).toBeNull();
    expect(
      await testKnex('application_status_history').where({ application_id: draft.id }),
    ).toHaveLength(0);
  });

  it('refuses a rejected account in its own words', async () => {
    const student = await registerStudent(app, { seed: 41 });
    const office = await seedAdmin(app);
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(200, 80));

    // Rejection is a judgement the office makes through its route, so this fixture asks for it
    // rather than writing the row; the schema would refuse a `rejected` account that named nobody.
    const rejected = await request(app)
      .patch(`${API}/students/${student.studentId}/account`)
      .set('Authorization', `Bearer ${office.token}`)
      .send({ status: 'rejected' });
    expect(rejected.status).toBe(200);

    const refused = await submit(app, student.token, draft.id);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('VERIFICATION_PENDING');
    expect(refused.body.error.message).toMatch(/was not accepted/iu);
  });

  it('refuses the student and not the form, while an unverified draft is still incomplete', async () => {
    // Order matters and this is the measurement: the account rule is answered before readiness, so
    // a pending student who has uploaded nothing is told to wait for the office, not nagged about
    // a photograph they are still allowed to attach.
    const student = await registerStudent(app, { seed: 42 });
    const draft = await openDraft(app, student.token, {});

    const refused = await submit(app, student.token, draft.id);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('VERIFICATION_PENDING');
  });

  it('opens the door the moment the administrator signs off, for the same application', async () => {
    const student = await registerStudent(app, { seed: 43 });
    const office = await seedAdmin(app);
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(200, 260));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(200, 80));

    expect((await submit(app, student.token, draft.id)).status).toBe(403);

    await verifyStudent(app, office.token, student.studentId);

    const submitted = await submit(app, student.token, draft.id);
    expect(submitted.status).toBe(200);
    expect(submitted.body.application.status).toBe('submitted');

    // One ledger row, the draft -> submitted the submit itself wrote: the two refusals wrote nothing.
    const ledger = await testKnex('application_status_history')
      .where({ application_id: draft.id })
      .select('from_status', 'to_status');
    expect(ledger).toEqual([{ from_status: 'draft', to_status: 'submitted' }]);
  });

  it('lets a pending student draft, fill in and upload, and only submit is refused', async () => {
    // The ruling was "submit only", so the four requests that come before it have to keep working
    // while the account waits its turn - otherwise the paperwork could not be ready when it does.
    const student = await registerStudent(app, { seed: 44 });
    const draft = await openDraft(app, student.token, {});

    const patched = await request(app)
      .patch(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`)
      .send(COMPLETE_INFORMATION);
    expect(patched.status).toBe(200);

    expect((await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280))).status).toBe(
      201,
    );
    expect(
      (await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90))).status,
    ).toBe(201);

    const detail = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`);
    expect(detail.status).toBe(200);
    expect(detail.body.application.readiness).toEqual({ canSubmit: true, missing: [] });
    expect(detail.body.application.status).toBe('draft');

    expect((await submit(app, student.token, draft.id)).status).toBe(403);
  });
});

describe('who may see an application', () => {
  it('shows a student only their own', async () => {
    const juan = await registerStudent(app, { seed: 31, studentNumber: '2026-07001' });
    const maria = await registerStudent(app, { seed: 32, studentNumber: '2026-07002' });
    const juansDraft = await openDraft(app, juan.token);

    const list = await request(app)
      .get(`${API}/applications`)
      .set('Authorization', `Bearer ${maria.token}`);
    expect(list.status).toBe(200);
    expect(list.body.items.map((item: { id: string }) => item.id)).not.toContain(juansDraft.id);

    const peek = await request(app)
      .get(`${API}/applications/${juansDraft.id}`)
      .set('Authorization', `Bearer ${maria.token}`);
    expect(peek.status).toBe(403);
  });

  it('lists every application for an administrator', async () => {
    const juan = await registerStudent(app, { seed: 33, studentNumber: '2026-07003' });
    const maria = await registerStudent(app, { seed: 34, studentNumber: '2026-07004' });
    await openDraft(app, juan.token);
    const mariasDraft = await openDraft(app, maria.token);
    const admin = await seedAdmin(app);

    const list = await request(app)
      .get(`${API}/applications?perPage=10`)
      .set('Authorization', `Bearer ${admin.token}`);

    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);
    expect(list.body.items.map((item: { id: string }) => item.id)).toContain(mariasDraft.id);

    // Scope by student is the reviewer's normal request, and the parameter is validated.
    const scoped = await request(app)
      .get(`${API}/applications?studentId=${mariasDraft.id}`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(scoped.status).toBe(200);

    const byStudent = await request(app)
      .get(`${API}/applications?studentId=${maria.studentId}`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(byStudent.body.items).toHaveLength(1);
    expect(byStudent.body.items[0].id).toBe(mariasDraft.id);
  });

  it('reports a well-formed id that does not exist as missing', async () => {
    const student = await registerStudent(app, { seed: 35 });

    const missing = await request(app)
      .get(`${API}/applications/00000000-0000-4000-8000-000000000000`)
      .set('Authorization', `Bearer ${student.token}`);

    expect(missing.status).toBe(404);
  });

  it('reads the readiness the shared rule computes, straight from the rows', async () => {
    const student = await registerStudent(app, { seed: 36 });
    const draft = await openDraft(app, student.token, {});

    const detail = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.application.readiness.canSubmit).toBe(false);
    expect(detail.body.application.readiness.missing).toEqual(
      expect.arrayContaining(['student_information', 'photograph', 'signature']),
    );
  });
});

describe('the whole flow, in one transaction-per-request sequence', () => {
  it('register, draft, upload both documents, submit, and an administrator reads it', async () => {
    const student = await registerStudent(app, { seed: 37, firstName: 'Pedro', lastName: 'Reyes' });
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(300, 380));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(300, 120));
    await verifyStudentAccount(app, student);
    expect((await submit(app, student.token, draft.id)).status).toBe(200);

    const admin = await seedAdmin(app);
    const adminToken = await tokenFor(app, admin.email);
    const detail = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(detail.status).toBe(200);
    expect(detail.body.application).toMatchObject({
      status: 'submitted',
      information: { fullName: 'Pedro Reyes', studentNumber: student.studentNumber },
      readiness: { canSubmit: true },
    });
    expect(detail.body.application.documents.photo.widthPx).toBe(300);
    expect(detail.body.application.documents.signature.mimeType).toBe('image/png');

    const documents = await testKnex('student_documents')
      .where({ application_id: draft.id, is_current: true })
      .select('document_type');
    expect(documents.map((row) => row.document_type).sort()).toEqual(['photo', 'signature']);
  });
});

describe('the roster row a programme on an application never touches', () => {
  /** The two columns the office groups the roster by, for one student. Only the import writes them. */
  async function programmeOf(studentId: string): Promise<{
    course: string | null;
    year_level: string | null;
  }> {
    return await testKnex('students')
      .where({ id: studentId })
      .select('course', 'year_level')
      .first<{ course: string | null; year_level: string | null }>();
  }

  /** The columns the application does carry the programme in. */
  async function filedProgramme(applicationId: string): Promise<{
    grade: string | null;
    section: string | null;
    track: string | null;
    cluster: string | null;
  }> {
    return await testKnex('id_applications')
      .where({ id: applicationId })
      .select('grade', 'section', 'track', 'cluster')
      .first<{
        grade: string | null;
        section: string | null;
        track: string | null;
        cluster: string | null;
      }>();
  }

  it('is left as sign-up made it, even when the draft is created with a programme', async () => {
    const student = await registerStudent(app, { seed: 41 });

    // Sign-up stopped asking, so a self-registered roster row starts as blank here. It stays blank:
    // the student's answer is `"TechPro Track"`, and a track is not a course.
    expect(await programmeOf(student.studentId)).toMatchObject({ course: null, year_level: null });

    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);

    expect(await programmeOf(student.studentId)).toMatchObject({ course: null, year_level: null });
    // Stated once, on the row that asked for it - which is the row the card and the queue read.
    expect(await filedProgramme(draft.id)).toMatchObject({
      grade: COMPLETE_INFORMATION.grade,
      section: COMPLETE_INFORMATION.section,
      track: COMPLETE_INFORMATION.track,
      cluster: COMPLETE_INFORMATION.cluster,
    });
  });

  it('is left alone by a later save too, whichever column that save carries', async () => {
    const student = await registerStudent(app, { seed: 42 });
    const draft = await openDraft(app, student.token, { track: 'Academic Track' });

    const patched = await request(app)
      .patch(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`)
      .send({ grade: '11' });
    expect(patched.status).toBe(200);

    // Two saves, both programme columns written, and the roster has not moved by one value.
    expect(await filedProgramme(draft.id)).toMatchObject({
      grade: '11',
      track: 'Academic Track',
    });
    expect(await programmeOf(student.studentId)).toMatchObject({ course: null, year_level: null });
  });

  it('keeps the programme the office recorded when the student names a different one', async () => {
    // The state an import leaves behind: a roster row that already knows what its student studies.
    const [recorded] = await testKnex('students')
      .insert({
        student_number: '2026-06100',
        first_name: 'Nena',
        last_name: 'Bactol',
        course: 'BS Hospitality Management',
        year_level: '4',
      })
      .returning('id');
    const rosterId = String(recorded?.id);

    const student = await registerStudent(app, {
      seed: 43,
      studentNumber: '2026-06100',
      firstName: 'Nena',
      lastName: 'Bactol',
    });
    expect(student.studentId).toBe(rosterId);

    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);

    // The card is cut from the application, which keeps the student's own words; the roster keeps
    // the office's. There is no longer any path from one to the other to test for precedence.
    expect(await programmeOf(rosterId)).toMatchObject({
      course: 'BS Hospitality Management',
      year_level: '4',
    });
    expect(await filedProgramme(draft.id)).toMatchObject({
      grade: COMPLETE_INFORMATION.grade,
      section: COMPLETE_INFORMATION.section,
      track: COMPLETE_INFORMATION.track,
      cluster: COMPLETE_INFORMATION.cluster,
    });
  });
});
