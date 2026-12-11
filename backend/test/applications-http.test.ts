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
  studentIdOf,
  TEST_PASSWORD,
  type TestApp,
  verifyAccount,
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
    const response = await postApplication(juan.email, { grade: '11' });

    expect(response.status).toBe(200);
    const { application } = response.body;
    expect(application).toMatchObject({
      status: 'draft',
      type: 'new',
      isEditable: true,
      information: {
        fullName: 'Juan Dela Cruz',
        studentNumber: juan.number,
        grade: '11',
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
    // The same three answers `COMPLETE_INFORMATION` sent, so the second open is what stored them.
    expect(second.body.application.information.grade).toBe('12');
    expect(second.body.application.information.track).toBe('TechPro Track');
    expect(second.body.application.information.cluster).toBe('Maritime');
  });

  it('answers a draft that stopped being one with the reload hint, not a second application', async () => {
    // The narrow race the locked transaction exposes: the re-read found an editable row, and the
    // guarded UPDATE lost it to a submit or a decision - writers that lock the application and
    // never the student. Creating instead would hand the student a draft whose photo they had
    // already uploaded was left behind.
    const first = await postApplication(juan.email);
    fixture.applications.loseContinueRace = true;

    const response = await postApplication(juan.email, COMPLETE_INFORMATION);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('CONFLICT');
    expect(response.body.error.message).toMatch(/just submitted/);
    expect(fixture.applications.rows).toHaveLength(1);
    expect(fixture.applications.rows[0]).toMatchObject({ id: first.body.application.id });
  });

  it('refuses to snapshot a name it cannot read', async () => {
    // The roster row is read under the same lock as the decision to create, so a student removed
    // in that window answers 404 rather than inserting an application with an empty name.
    fixture.applications.hideStudent = true;

    const response = await postApplication(juan.email);

    expect(response.status).toBe(404);
    expect(response.body.error.message).toBe('Student record was not found.');
    expect(fixture.applications.rows).toHaveLength(0);
  });

  it('refuses an administrator, who files nothing for a student', async () => {
    expect((await postApplication(admin.email)).status).toBe(403);
  });

  it('requires a token', async () => {
    const response = await request(app).post(`${API}/applications`).send({});
    expect(response.status).toBe(401);
  });

  it('rejects a contact number that is not a phone and an address no card could hold', async () => {
    const response = await postApplication(juan.email, {
      contactNumber: 'not a phone',
      address: 'B'.repeat(400),
    });

    expect(response.status).toBe(422);
    const paths = response.body.error.details.map((issue: { path: string }) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(['contactNumber', 'address']));
  });

  it('refuses a programme the school does not offer', async () => {
    // Grade, track and cluster are dropdowns, so the answers are fixed: a value off the list is not
    // a wider education but a typo or a forged body, and a card would have printed it.
    const offList = await postApplication(juan.email, { grade: 'Grade 13' });

    expect(offList.status).toBe(422);
    expect(offList.body.error.details).toContainEqual({
      path: 'grade',
      message: 'Choose 11 or 12.',
    });

    // Maritime is a TechPro cluster, so under the academic track it is a contradiction, not a
    // preference - which is why the pair is judged together and a lone cluster answers for the
    // track already on the row.
    const wrongTrack = await postApplication(juan.email, {
      track: 'Academic Track',
      cluster: 'Maritime',
    });

    expect(wrongTrack.status).toBe(422);
    expect(wrongTrack.body.error.details).toContainEqual({
      path: 'cluster',
      message: 'Choose a cluster that belongs to the track.',
    });

    expect(fixture.applications.rows).toHaveLength(0);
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
      grade: null,
      track: null,
      cluster: null,
    });
  });

  it('holds onto the track a cluster was chosen under when the patch corrects only the cluster', async () => {
    const token = await tokenFor(juan.email);
    await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`)
      .send(COMPLETE_INFORMATION);

    const response = await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ cluster: 'Industrial Technologies' });

    expect(response.status).toBe(200);
    expect(response.body.application.information).toMatchObject({
      cluster: 'Industrial Technologies',
      track: 'TechPro Track',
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
  /**
   * The verdict the submit now asks for before it looks at the application.
   *
   * Every case below that expects an answer *about the application* has to earn the account first,
   * because an unverified student never reaches those branches - the refusal is earlier. The
   * verification is done through the route the office uses, not by writing the row.
   */
  beforeEach(async () => {
    await verifyAccount(app, studentIdOf(juan.email));
  });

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

describe('submitting before the office has verified the account', () => {
  /**
   * A freshly registered student may open a draft, fill it and upload both files; what they may not
   * do is hand it in. These cases are the second half of that sentence.
   *
   * Nothing here verifies an account: the fixture leaves both students pending, as registration
   * does, and the point is what a pending one is refused.
   */
  it('refuses a complete application whose student is still pending', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    await uploadBoth(juan.email, applicationId);
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('VERIFICATION_PENDING');
    expect(response.body.error.message).toMatch(/administrator still needs to verify/i);
    expect(fixture.applications.rows[0]).toMatchObject({ status: 'draft', submittedAt: null });
    expect(fixture.applications.history.entries).toHaveLength(0);
  });

  it('refuses a rejected account in words that say so', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    await uploadBoth(juan.email, applicationId);
    expect(
      (
        await request(app)
          .patch(`${API}/students/${juan.studentId}/account`)
          .set('Authorization', `Bearer ${await tokenFor(admin.email)}`)
          .send({ status: 'rejected' })
      ).status,
    ).toBe(200);
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    // The same code as the pending refusal - it is the same fact, that the office has not accepted
    // this student - with a message a rejected student cannot mistake for "wait a little longer".
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('VERIFICATION_PENDING');
    expect(response.body.error.message).toMatch(/was not accepted/i);
    expect(fixture.applications.rows[0]).toMatchObject({ status: 'draft' });
  });

  it('refuses the student, not the form', async () => {
    // An incomplete application from a pending student gets one answer, not two: saying "you are
    // missing a photograph" to someone who could not submit with a complete one would send them
    // through the whole form to reach a wall that was already there.
    const applicationId = (await openDraft(app, juan.email)).id;
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('VERIFICATION_PENDING');
  });

  it('still lets a pending student draft, fill in and upload', async () => {
    const draft = await openDraft(app, juan.email, COMPLETE_INFORMATION);
    await uploadBoth(juan.email, draft.id);

    const read = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    // The readiness the student is told about still says the form is finished. The refusal is not
    // a missing photograph, and pretending otherwise would send them back over work that is done
    // and waiting. `canSubmit` describes the application; the account is a separate fact, and the
    // submit route is where the two are read together.
    expect(read.status).toBe(200);
    expect(read.body.application).toMatchObject({
      status: 'draft',
      isEditable: true,
      readiness: { canSubmit: true, missing: [] },
      information: { grade: '12', track: 'TechPro Track', cluster: 'Maritime' },
    });
  });

  it('opens the door the moment the account is verified', async () => {
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    await uploadBoth(juan.email, applicationId);
    const token = await tokenFor(juan.email);

    expect(
      (
        await request(app)
          .post(`${API}/applications/${applicationId}/submit`)
          .set('Authorization', `Bearer ${token}`)
      ).status,
    ).toBe(403);

    await verifyAccount(app, juan.studentId);

    const submitted = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(submitted.status).toBe(200);
    expect(submitted.body.application.status).toBe('submitted');
  });

  it('refuses on the verdict the transaction reads, not the one it set out with', async () => {
    // The window the lock order leaves: the service asks first, so an account withdrawn in the
    // meantime is refused by the answer taken under the application lock. The row must stay a
    // draft and the timeline must stay empty - a submission is one transaction, verdict included.
    const applicationId = (await openDraft(app, juan.email, COMPLETE_INFORMATION)).id;
    await uploadBoth(juan.email, applicationId);
    await verifyAccount(app, juan.studentId);
    fixture.applications.verdictChangesAfterPrecheck = 'rejected';
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('VERIFICATION_PENDING');
    expect(response.body.error.message).toMatch(/was not accepted/i);
    expect(fixture.applications.rows[0]).toMatchObject({ status: 'draft' });
    expect(fixture.applications.history.entries).toHaveLength(0);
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

describe('filing a request for a student at the counter', () => {
  /**
   * The walk-in: a student who came to the office instead of the website, so an administrator
   * types the four boxes that identify them and the request is stamped as the office's own.
   *
   * The fixture leaves both students pending, which is what makes the middle of this suite worth
   * running: an office request has to get through the submit gate that stops those two.
   */
  async function fileAtCounter(body: Record<string, unknown>, email = admin.email) {
    const token = await tokenFor(email);
    return request(app)
      .post(`${API}/applications/office`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);
  }

  /** The rest of the journey with the office's token: information, both files, submit. */
  async function finishAsOffice(applicationId: string, studentId: string) {
    const token = await tokenFor(admin.email);

    expect(
      (
        await request(app)
          .patch(`${API}/applications/${applicationId}`)
          .set('Authorization', `Bearer ${token}`)
          .send(COMPLETE_INFORMATION)
      ).status,
    ).toBe(200);

    for (const [type, bytes] of [
      ['photo', jpegBuffer(120, 150)],
      ['signature', pngBuffer(200, 60)],
    ] as const) {
      expect(
        (
          await request(app)
            .post(`${API}/students/${studentId}/documents`)
            .set('Authorization', `Bearer ${token}`)
            .field('applicationId', applicationId)
            .field('type', type)
            .attach('file', bytes, { filename: `${type}.png`, contentType: 'image/png' })
        ).status,
      ).toBe(201);
    }

    return request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);
  }

  it('opens the request against a number the roster already holds', async () => {
    const response = await fileAtCounter({
      studentNumber: juan.number,
      firstName: 'Juan',
      lastName: 'Dela Cruz',
    });

    expect(response.status).toBe(200);
    expect(response.body.application).toMatchObject({
      status: 'draft',
      source: 'office',
      studentId: juan.studentId,
      information: { fullName: 'Juan Dela Cruz', studentNumber: juan.number },
    });
  });

  it('creates the roster row for a number the school never registered', async () => {
    const response = await fileAtCounter({
      studentNumber: '2026-00009',
      firstName: 'Pedro',
      middleName: 'Reyes',
      lastName: 'Bautista',
    });

    expect(response.status).toBe(200);
    // No login, no account, no seat in the portal - only a roster row, which is what the request
    // snapshots its name from, and the paperwork the office is about to attach to it.
    expect(response.body.application.information.fullName).toBe('Pedro Reyes Bautista');
    expect(fixture.auth.students.map((row) => row.studentNumber)).toContain('2026-00009');
    // Two students in the fixture, three rows on the roster, still two accounts: the portal was
    // never asked to admit anybody.
    expect(fixture.auth.students).toHaveLength(3);
    expect(fixture.auth.accounts).toHaveLength(2);
  });

  it('submits with no account to verify, and is approved by the submission itself', async () => {
    const filed = await fileAtCounter({
      studentNumber: '2026-00009',
      firstName: 'Pedro',
      lastName: 'Bautista',
    });
    const { id, studentId } = filed.body.application as { id: string; studentId: string };

    const response = await finishAsOffice(id, studentId);

    expect(response.status).toBe(200);
    // The advisor's ruling of 2026-11-26: the administrator who typed the form is the one who would
    // have approved it, so the request leaves the submit call already approved and waiting at the
    // print desk rather than waiting in the queue.
    expect(response.body.application).toMatchObject({ status: 'approved', source: 'office' });
    expect(response.body.application.review).toMatchObject({
      photo: 'approved',
      signature: 'approved',
      info: 'approved',
    });
    expect(fixture.applications.rows[0]).toMatchObject({
      status: 'approved',
      reviewedBy: expect.any(String),
      decisionReason: null,
    });
    // One row per step the request passed through, which is what a hand-made approval writes too -
    // the timeline of a counter request says the office judged it, because the office did.
    expect(fixture.applications.history.entries.map((entry) => entry.toStatus)).toEqual([
      'submitted',
      'under_review',
      'approved',
    ]);
  });

  it('does not hand the office door to a student', async () => {
    const response = await fileAtCounter(
      { studentNumber: maria.number, firstName: 'Maria', lastName: 'Santos' },
      juan.email,
    );

    expect(response.status).toBe(403);
    expect(fixture.applications.rows).toHaveLength(0);
  });

  it('does not hand a portal draft to the office', async () => {
    // The shared PATCH and submit doors open for an administrator only for a request the office
    // stamped. Without this, "the counter can file paperwork" would quietly be "the counter can
    // rewrite anybody's application".
    const applicationId = (await openDraft(app, juan.email)).id;
    const token = await tokenFor(admin.email);

    const patched = await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ grade: '11' });

    expect(patched.status).toBe(403);
    expect(patched.body.error.message).toMatch(/belongs to the student/i);

    const submitted = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(submitted.status).toBe(403);
    expect(fixture.applications.rows[0]).toMatchObject({ status: 'draft', source: 'student' });
  });

  it('holds a pending student to the account rule even on a draft the office opened', async () => {
    // The half that keeps the exemption honest: the stamp says who filed the request, not who may
    // use it to skip verification. Juan registers next week, finds this draft in his own scope and
    // submits it as himself - which is exactly the case that still needs the office's verdict.
    const filed = await fileAtCounter({
      studentNumber: juan.number,
      firstName: 'Juan',
      lastName: 'Dela Cruz',
    });
    const applicationId = filed.body.application.id as string;
    const token = await tokenFor(juan.email);

    const response = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('VERIFICATION_PENDING');
    expect(fixture.applications.rows[0]).toMatchObject({ status: 'draft' });
  });

  it('gives the counter back the same draft when the form is opened twice', async () => {
    const body = { studentNumber: '2026-00009', firstName: 'Pedro', lastName: 'Bautista' };
    const first = await fileAtCounter(body);
    const second = await fileAtCounter(body);

    expect(second.status).toBe(200);
    expect(second.body.application.id).toBe(first.body.application.id);
    expect(fixture.applications.rows).toHaveLength(1);
  });

  it('points the counter at the portal draft rather than filing a second request', async () => {
    const draft = await openDraft(app, juan.email);

    const response = await fileAtCounter({
      studentNumber: juan.number,
      firstName: 'Juan',
      lastName: 'Dela Cruz',
    });

    // One editable request per student is the invariant every downstream screen assumes; the
    // office's answer is the request that exists, not a second one dangling beside it.
    expect(response.status).toBe(409);
    expect(response.body.error.message).toMatch(/student portal/i);
    expect(fixture.applications.rows.map((row) => row.id)).toEqual([draft.id]);
  });

  it('refuses a number the office removed from the roster', async () => {
    fixture.auth.deleteStudent(maria.studentId);

    const response = await fileAtCounter({
      studentNumber: maria.number,
      firstName: 'Maria',
      lastName: 'Santos',
    });

    // `students_number_unique` is not partial, so PostgreSQL would raise 23505 against the
    // withdrawn row; the repository reads back, finds nothing live and names the real problem.
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('STUDENT_NUMBER_IN_USE');
    expect(fixture.applications.rows).toHaveLength(0);
  });

  it('rejects a number the roster format does not accept', async () => {
    const response = await fileAtCounter({
      studentNumber: 'PEDRO',
      firstName: 'Pedro',
      lastName: 'Bautista',
    });

    expect(response.status).toBe(422);
    expect(response.body.error.details).toContainEqual(
      expect.objectContaining({ path: 'studentNumber' }),
    );
    expect(fixture.applications.rows).toHaveLength(0);
  });
});
