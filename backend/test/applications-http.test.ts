import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword } from '../src/modules/auth/password.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeTestApp,
  openDraft,
  people,
  TEST_PASSWORD,
  type TestApp,
} from './support/make-test-app.js';
import { jpegBuffer, pngBuffer } from './support/image-fixtures.js';

/**
 * The application lifecycle over HTTP: draft, information, readiness, submit, and who may
 * see which row.
 *
 * Requirement 5's "missing information must be identified before the application may
 * proceed" is the interesting part, and it is a property of the assembled service - the
 * shared readiness function, the documents the student uploaded and the guarded status
 * update all have to agree. Nothing short of a request proves that.
 */

const { juan, maria, admin } = people;

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
});

async function tokenFor(email: string): Promise<string> {
  const response = await request(app)
    .post(`${API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });
  return response.body.accessToken as string;
}

async function postApplication(email: string, body: Record<string, unknown> = {}) {
  const token = await tokenFor(email);
  return request(app)
    .post(`${API}/applications`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

async function uploadBoth(email: string, applicationId: string): Promise<void> {
  const token = await tokenFor(email);
  for (const [type, bytes] of [
    ['photo', jpegBuffer(120, 150)],
    ['signature', pngBuffer(200, 60)],
  ] as const) {
    const response = await request(app)
      .post(`${API}/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('type', type)
      .attach('file', bytes, { filename: `${type}.png`, contentType: 'image/png' });
    expect(response.status).toBe(201);
  }
}

describe('starting an application', () => {
  it('gives a student a draft that carries their verified identity, not the form', async () => {
    const response = await postApplication(juan.email, { course: 'BSIT' });

    expect(response.status).toBe(200);
    const { application } = response.body;
    expect(application).toMatchObject({
      status: 'draft',
      type: 'new',
      isEditable: true,
      information: {
        fullName: 'Juan Dela Cruz',
        studentNumber: juan.number,
        course: 'BSIT',
      },
    });
    expect(application.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(application.applicationNumber).toMatch(/^APP-\d{4}-\d{6}$/);
    expect(application.submittedAt).toBeNull();
  });

  it('names the outstanding items instead of a generic incomplete error', async () => {
    const response = await postApplication(juan.email);

    expect(response.body.application.readiness).toMatchObject({
      canSubmit: false,
      missing: expect.arrayContaining(['student_information', 'photograph', 'signature']),
    });
  });

  it('continues the same draft when the form is opened again', async () => {
    const first = await postApplication(juan.email);
    const second = await postApplication(juan.email, COMPLETE_INFORMATION);

    expect(second.body.application.id).toBe(first.body.application.id);
    expect(fixture.applications.rows).toHaveLength(1);
    expect(second.body.application.information.course).toBe('BSIT');
  });

  it('refuses an administrator, who files nothing for a student', async () => {
    expect((await postApplication(admin.email)).status).toBe(403);
  });

  it('requires a token', async () => {
    const response = await request(app).post(`${API}/applications`).send({});
    expect(response.status).toBe(401);
  });

  it('rejects values that are not a phone number or an email', async () => {
    const response = await postApplication(juan.email, {
      contactNumber: 'not a phone',
      schoolEmail: 'not-an-email',
    });

    expect(response.status).toBe(422);
    const paths = response.body.error.details.map((issue: { path: string }) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(['contactNumber', 'schoolEmail']));
  });
});

describe('correcting the information', () => {
  let applicationId: string;

  beforeEach(async () => {
    applicationId = (await openDraft(app, juan.email)).id;
  });

  it('patches only what the student sends', async () => {
    const token = await tokenFor(juan.email);
    const response = await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ address: 'Purok 4' });

    expect(response.status).toBe(200);
    expect(response.body.application.information).toMatchObject({
      address: 'Purok 4',
      course: null,
    });
  });

  it('refuses an empty patch', async () => {
    const token = await tokenFor(juan.email);
    const response = await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(response.status).toBe(422);
  });

  it('does not let a student rewrite their own name or number', async () => {
    const token = await tokenFor(juan.email);
    const response = await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ fullName: 'Somebody Else', studentNumber: '2026-99999', address: 'Purok 4' });

    expect(response.status).toBe(200);
    expect(response.body.application.information.fullName).toBe('Juan Dela Cruz');
    expect(response.body.application.information.studentNumber).toBe(juan.number);
  });

  it('refuses to change an application belonging to another student', async () => {
    const token = await tokenFor(maria.email);
    const response = await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ address: 'somewhere else' });

    expect(response.status).toBe(403);
    expect((await fixture.applications.findById(applicationId))?.address).toBeNull();
  });
});

describe('submitting', () => {
  it('refers an incomplete application back to the missing items', async () => {
    const applicationId = (await openDraft(app, juan.email)).id;
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('DOCUMENT_REQUIRED');
    expect(response.body.error.details.map((issue: { path: string }) => issue.path)).toEqual(
      expect.arrayContaining(['information', 'photo', 'signature']),
    );
    expect(fixture.applications.rows[0]).toMatchObject({ status: 'draft' });
  });

  it('accepts a complete one and stamps the time', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    await uploadBoth(juan.email, applicationId);
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.application).toMatchObject({ status: 'submitted', isEditable: false });
    expect(response.body.application.submittedAt).toBeTypeOf('string');
  });

  it('counts a photo and a signature, not two photos', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    const token = await tokenFor(juan.email);

    await request(app)
      .post(`${API}/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('type', 'photo')
      .attach('file', jpegBuffer(), { filename: 'a.jpg', contentType: 'image/jpeg' });

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(422);
    expect(response.body.error.details.map((issue: { path: string }) => issue.path)).toEqual([
      'signature',
    ]);
  });

  it('refuses a second submission of the same application', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    await uploadBoth(juan.email, applicationId);
    const token = await tokenFor(juan.email);

    await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    const again = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('APPLICATION_NOT_EDITABLE');
  });

  it('survives two requests that both think they won', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    await uploadBoth(juan.email, applicationId);
    fixture.applications.loseSubmitRace = true;
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(409);
  });

  it('refuses an application that belongs to somebody else', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    const token = await tokenFor(maria.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(403);
  });

  it('rejects a malformed id before looking it up', async () => {
    const token = await tokenFor(juan.email);
    const response = await request(app)
      .post(`${API}/applications/not-an-uuid/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('applicationId');
  });
});

describe('listing and reading', () => {
  it('shows a student only their own applications', async () => {
    const juansDraft = await openDraft(app, juan.email);
    await openDraft(app, maria.email);
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .get(`${API}/applications`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.items.map((row: { id: string }) => row.id)).toEqual([juansDraft.id]);
    expect(response.body.total).toBe(1);
  });

  it('shows an administrator every application', async () => {
    await openDraft(app, juan.email);
    await openDraft(app, maria.email);
    const token = await tokenFor(admin.email);

    const response = await request(app)
      .get(`${API}/applications`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(2);
    expect(response.body.totalPages).toBe(1);
    expect(response.body.items).toHaveLength(2);
  });

  it('narrows the review queue to one student for an administrator', async () => {
    await openDraft(app, juan.email);
    await openDraft(app, maria.email);
    const token = await tokenFor(admin.email);

    const response = await request(app)
      .get(`${API}/applications?studentId=${maria.studentId}`)
      .set('Authorization', `Bearer ${token}`);

    const numbers = response.body.items.map(
      (row: { information: { studentNumber: string } }) => row.information.studentNumber,
    );
    expect(numbers).toEqual([maria.number]);
  });

  it('validates the student id an administrator filters by', async () => {
    const token = await tokenFor(admin.email);
    const response = await request(app)
      .get(`${API}/applications?studentId=1-or-everybody`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('studentId');
  });

  it('ignores a student id an ordinary student tries to filter by', async () => {
    await openDraft(app, juan.email);
    await openDraft(app, maria.email);
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .get(`${API}/applications?studentId=${maria.studentId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.items.map((row: { id: string }) => row.id)).toHaveLength(1);
    expect(response.body.total).toBe(1);
  });

  it('embeds the current photo and signature in the detail view', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    await uploadBoth(juan.email, applicationId);
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.application.documents.photo).toMatchObject({
      documentType: 'photo',
      version: 1,
      isCurrent: true,
    });
    expect(response.body.application.documents.photo.contentPath).toBe(
      `/api/v1/documents/${response.body.application.documents.photo.id}/content`,
    );
    expect(response.body.application.documents.signature).toMatchObject({
      documentType: 'signature',
    });
    expect(response.body.application.readiness.canSubmit).toBe(true);
  });

  it('refuses a student reading an application that is not theirs', async () => {
    const applicationId = (await openDraft(app, juan.email)).id;
    const token = await tokenFor(maria.email);

    const response = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain('Juan');
  });

  it('lets an administrator read any application', async () => {
    const applicationId = (await openDraft(app, juan.email)).id;
    const token = await tokenFor(admin.email);

    const response = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.application.information.studentNumber).toBe(juan.number);
  });
});
