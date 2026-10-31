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

    const continued = await openDraft(app, student.token, { course: 'BSCS' });
    expect(continued.id).toBe(first.id);
    expect(await testKnex('id_applications').where({ student_id: student.studentId })).toHaveLength(
      1,
    );

    // The patch went through, and the number did not change with it.
    const row = await testKnex('id_applications').where({ id: first.id }).first();
    expect(row?.course).toBe('BSCS');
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
    await submit(app, student.token, draft.id);

    const patch = await request(app)
      .patch(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`)
      .send({ course: 'BSHRM' });

    expect(patch.status).toBe(409);
    expect((await testKnex('id_applications').where({ id: draft.id }).first())?.course).not.toBe(
      'BSHRM',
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
