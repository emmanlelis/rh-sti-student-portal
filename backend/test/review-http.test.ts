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
 * The administrator's review surface over HTTP (requirements section 6).
 *
 * What is under test is the assembled service again, because the interesting promises are
 * the ones that only hold across modules: the decision verb the reviewer presses, the
 * transition table the application has to obey, the per-item verdicts stored on the row and
 * the history rows written beside it all have to agree. A queue that shows an application
 * somebody already decided, or an approval that leaves the photograph "pending", would each
 * pass a test of one module in isolation.
 */

const { juan, maria, admin } = people;

let fixture: TestApp;
let app: Express;
let storedHash: string;
let adminToken: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(async () => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
  adminToken = await tokenFor(admin.email);
});

async function tokenFor(email: string): Promise<string> {
  const response = await request(app)
    .post(`${API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });
  return response.body.accessToken as string;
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

/** The state a review decision starts from: a complete application a student has submitted. */
async function submitApplication(email = juan.email): Promise<string> {
  const applicationId = (await openDraft(app, email, COMPLETE_INFORMATION)).id;
  await uploadBoth(email, applicationId);

  const response = await request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${await tokenFor(email)}`);
  expect(response.status).toBe(200);
  return applicationId;
}

async function getQueue(query = '') {
  return request(app)
    .get(`${API}/review/queue${query}`)
    .set('Authorization', `Bearer ${adminToken}`);
}

async function decide(applicationId: string, body: Record<string, unknown>, token = adminToken) {
  return request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

/** The timeline as the fake recorded it, oldest first. */
function historyOf(applicationId: string) {
  return fixture.applications.history.forApplication(applicationId);
}

describe('the review queue', () => {
  it('holds only applications a student has actually submitted', async () => {
    await openDraft(app, juan.email);
    expect((await getQueue()).body.total).toBe(0);

    const applicationId = await submitApplication();
    const response = await getQueue();

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);
    expect(response.body.items[0]).toMatchObject({
      applicationId,
      studentId: juan.studentId,
      studentNumber: juan.number,
      fullName: 'Juan Dela Cruz',
      course: 'BSIT',
      status: 'submitted',
      accountStatus: 'pending',
      review: { photo: 'pending', signature: 'pending', info: 'pending', reason: null },
    });
  });

  it('clears an application as soon as it is decided', async () => {
    const applicationId = await submitApplication();
    expect((await getQueue()).body.total).toBe(1);

    await decide(applicationId, { decision: 'reject', reason: 'The photograph is unreadable.' });

    const queue = await getQueue();
    expect(queue.body).toMatchObject({ total: 0, items: [] });
  });

  it('serves the oldest submission first, not the newest arrival', async () => {
    // Written straight onto the fake, because two submissions through HTTP land in the same
    // millisecond and a fair-queue test would then prove nothing.
    const newer = fixture.applications.add({
      studentId: maria.studentId,
      fullName: 'Maria Santos',
      status: 'submitted',
      submittedAt: new Date('2026-03-04T09:00:00.000Z'),
      updatedAt: new Date('2026-03-04T09:00:00.000Z'),
    });
    const older = fixture.applications.add({
      studentId: juan.studentId,
      fullName: 'Juan Dela Cruz',
      status: 'submitted',
      submittedAt: new Date('2026-03-01T09:00:00.000Z'),
      updatedAt: new Date('2026-03-01T09:00:00.000Z'),
    });

    const queue = await getQueue();

    // The row created second was submitted first, so the queue has to return it second from
    // last - neither insertion order nor application number.
    expect(queue.body.items.map((item: { applicationId: string }) => item.applicationId)).toEqual([
      older.id,
      newer.id,
    ]);
    expect(queue.body.items.map((item: { studentNumber: string }) => item.studentNumber)).toEqual([
      juan.number,
      maria.number,
    ]);
  });

  it('pages without losing the total', async () => {
    const dates = ['2026-03-01', '2026-03-02', '2026-03-03'] as const;
    for (const [index, day] of dates.entries()) {
      fixture.applications.add({
        studentId: index % 2 === 0 ? juan.studentId : maria.studentId,
        fullName: index % 2 === 0 ? 'Juan Dela Cruz' : 'Maria Santos',
        status: index === 1 ? 'under_review' : 'submitted',
        submittedAt: new Date(`${day}T09:00:00.000Z`),
        updatedAt: new Date(`${day}T09:00:00.000Z`),
      });
    }
    const newest = fixture.applications.rows[2];

    const first = await getQueue('?perPage=2');
    expect(first.body).toMatchObject({ page: 1, perPage: 2, total: 3, totalPages: 2 });
    expect(first.body.items).toHaveLength(2);
    expect(first.body.items[0].submittedAt).toBe('2026-03-01T09:00:00.000Z');

    const second = await getQueue('?perPage=2&page=2');
    expect(second.body).toMatchObject({ page: 2, total: 3, totalPages: 2 });
    expect(second.body.items.map((item: { applicationId: string }) => item.applicationId)).toEqual([
      newest?.id,
    ]);
  });

  it('filters by status and by student', async () => {
    const submitted = await submitApplication();
    fixture.applications.setStatus(submitted, 'under_review');
    await submitApplication(maria.email);

    const byStatus = await getQueue('?status=under_review');
    expect(
      byStatus.body.items.map((item: { applicationId: string }) => item.applicationId),
    ).toEqual([submitted]);

    const byStudent = await getQueue(`?studentId=${maria.studentId}`);
    expect(byStudent.body.total).toBe(1);
    expect(byStudent.body.items[0].studentNumber).toBe(maria.number);
  });

  it('answers a filter the queue can never hold instead of showing an empty screen', async () => {
    const response = await getQueue('?status=draft');

    expect(response.status).toBe(422);
    expect(response.body.error.details[0]).toMatchObject({ path: 'status' });
  });

  it('is closed to everyone but an administrator', async () => {
    const token = await tokenFor(juan.email);
    const asStudent = await request(app)
      .get(`${API}/review/queue`)
      .set('Authorization', `Bearer ${token}`);
    expect(asStudent.status).toBe(403);

    const anonymous = await request(app).get(`${API}/review/queue`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('recording a decision', () => {
  it('walks a submitted application through under_review and records both steps', async () => {
    const applicationId = await submitApplication();

    const response = await decide(applicationId, { decision: 'approve' });

    expect(response.status).toBe(200);
    expect(response.body.application).toMatchObject({
      status: 'approved',
      review: { photo: 'approved', signature: 'approved', info: 'approved' },
    });

    // Requirement 7: every transition, not only the outcome. The middle step exists because
    // section 3 allows no direct edge from submitted to approved.
    expect(historyOf(applicationId).slice(1)).toMatchObject([
      { fromStatus: 'submitted', toStatus: 'under_review', changedByRole: 'admin', reason: null },
      { fromStatus: 'under_review', toStatus: 'approved', changedByRole: 'admin', reason: null },
    ]);
    expect(historyOf(applicationId)[1]?.changedBy).toBe(admin.id);
  });

  it('rejects in a single step, because section 3 allows that edge from submitted', async () => {
    const applicationId = await submitApplication();

    const response = await decide(applicationId, {
      decision: 'reject',
      reason: 'Not enrolled this term.',
    });

    expect(response.body.application).toMatchObject({
      status: 'rejected',
      review: {
        photo: 'pending',
        signature: 'pending',
        info: 'pending',
        reason: 'Not enrolled this term.',
      },
    });
    expect(historyOf(applicationId).slice(1)).toMatchObject([
      {
        fromStatus: 'submitted',
        toStatus: 'rejected',
        changedByRole: 'admin',
        reason: 'Not enrolled this term.',
      },
    ]);
  });

  it('sends an application back with the verdicts it typed, and only those', async () => {
    const applicationId = await submitApplication();

    const response = await decide(applicationId, {
      decision: 'request_correction',
      reason: 'Retake the photo without a cap; the address is missing the city.',
      items: { photo: 'rejected', info: 'rejected' },
    });

    expect(response.body.application).toMatchObject({
      status: 'needs_correction',
      isEditable: true,
      review: { photo: 'rejected', signature: 'pending', info: 'rejected' },
    });

    // The send-back step carries the remark; the step that merely opened the file does not.
    expect(historyOf(applicationId).slice(1)).toMatchObject([
      { toStatus: 'under_review', reason: null },
      {
        toStatus: 'needs_correction',
        reason: 'Retake the photo without a cap; the address is missing the city.',
      },
    ]);
  });

  it('approves the items nobody argued about rather than leaving them pending', async () => {
    const applicationId = await submitApplication();

    const response = await decide(applicationId, {
      decision: 'approve',
      items: { photo: 'approved' },
    });

    expect(response.body.application.review).toMatchObject({
      photo: 'approved',
      signature: 'approved',
      info: 'approved',
    });
  });

  it('refuses to approve an application it was told a part of is bad', async () => {
    const applicationId = await submitApplication();

    const response = await decide(applicationId, {
      decision: 'approve',
      items: { photo: 'rejected' },
    });

    expect(response.status).toBe(422);
    expect(response.body.error.message).toMatch(/request corrections instead/iu);
    expect((await fixture.applications.findById(applicationId))?.status).toBe('submitted');
    expect(historyOf(applicationId)).toHaveLength(1);
  });

  it('needs an explanation for a refusal or a send-back, and only then', async () => {
    const rejected = await decide(await submitApplication(), { decision: 'reject' });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error.details[0]).toMatchObject({ path: 'reason' });

    const blank = await decide(await submitApplication(), {
      decision: 'request_correction',
      reason: '   ',
    });
    expect(blank.status).toBe(422);

    const approved = await decide(await submitApplication(), { decision: 'approve' });
    expect(approved.status).toBe(200);
  });

  it('makes a send-back name the part to correct', async () => {
    const applicationId = await submitApplication();

    // The remark is there and the decision is a real one, but nothing is marked wrong, so the
    // student would be sent away to fix an unspecified part - and the resubmission resets the
    // verdicts, so the fault would vanish from the row entirely.
    const vague = await decide(applicationId, {
      decision: 'request_correction',
      reason: 'Something needs changing.',
    });
    expect(vague.status).toBe(422);
    expect(vague.body.error.details).toContainEqual({
      path: 'items',
      message: 'Say which part needs correcting by marking it rejected.',
    });

    const pendingOnly = await decide(applicationId, {
      decision: 'request_correction',
      reason: 'Something needs changing.',
      items: { photo: 'pending', info: 'approved' },
    });
    expect(pendingOnly.status).toBe(422);

    // The application was never moved, and no step was recorded.
    expect((await fixture.applications.findById(applicationId))?.status).toBe('submitted');
    expect(historyOf(applicationId)).toHaveLength(1);

    const specific = await decide(applicationId, {
      decision: 'request_correction',
      reason: 'The address needs the city.',
      items: { info: 'rejected' },
    });
    expect(specific.status).toBe(200);
  });

  it('lets a rejection stand without a rejected part, and says why in the limit it keeps', async () => {
    // Deliberate: an application can be refused for something that is none of the three parts.
    const applicationId = await submitApplication();

    const response = await decide(applicationId, {
      decision: 'reject',
      reason: 'This is a duplicate of an application already decided.',
    });

    expect(response.status).toBe(200);
    expect(response.body.application).toMatchObject({
      status: 'rejected',
      review: { photo: 'pending', signature: 'pending', info: 'pending' },
    });
  });

  it('clears the previous round when the student resubmits', async () => {
    const applicationId = await submitApplication();
    await decide(applicationId, {
      decision: 'request_correction',
      reason: 'Retake the photograph without the cap.',
      items: { photo: 'rejected', info: 'approved' },
    });

    const studentToken = await tokenFor(juan.email);
    const resubmitted = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${studentToken}`);

    expect(resubmitted.status).toBe(200);
    expect(resubmitted.body.application).toMatchObject({
      status: 'submitted',
      review: {
        photo: 'pending',
        signature: 'pending',
        info: 'pending',
        reason: null,
      },
    });
    expect((await fixture.applications.findById(applicationId))?.reviewedBy).toBeNull();

    // The refused round is not rewritten, only superseded: the timeline still carries the
    // verdicts that were given, the remark, and the new submission on top of them.
    expect(
      historyOf(applicationId).map((entry) => `${entry.fromStatus}->${entry.toStatus}`),
    ).toEqual([
      'draft->submitted',
      'submitted->under_review',
      'under_review->needs_correction',
      'needs_correction->submitted',
    ]);
    expect(historyOf(applicationId)[2]).toMatchObject({
      reason: 'Retake the photograph without the cap.',
      changedByRole: 'admin',
    });
  });

  it('applies to exactly the application in the URL', async () => {
    const juansApplication = await submitApplication();
    const mariasApplication = await submitApplication(maria.email);

    await decide(juansApplication, { decision: 'reject', reason: 'Duplicate request.' });

    expect((await fixture.applications.findById(juansApplication))?.status).toBe('rejected');
    expect((await fixture.applications.findById(mariasApplication))?.status).toBe('submitted');
    expect(historyOf(mariasApplication)).toHaveLength(1);
    expect(historyOf(juansApplication)).toHaveLength(2);
  });

  it('takes the target status from the verb, never from the body', async () => {
    const applicationId = await submitApplication();

    const response = await decide(applicationId, {
      decision: 'approve',
      status: 'released',
      toStatus: 'rfid_assigned',
    });

    expect(response.body.application.status).toBe('approved');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('approved');
  });

  it('refuses a decision about an application that is not in the queue', async () => {
    const draft = await openDraft(app, juan.email);

    for (const status of ['draft', 'needs_correction', 'released'] as const) {
      fixture.applications.setStatus(draft.id, status);
      const response = await decide(draft.id, { decision: 'approve' });

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('APPLICATION_NOT_EDITABLE');
    }
  });

  it('refuses a second decision about the same application', async () => {
    const applicationId = await submitApplication();
    expect((await decide(applicationId, { decision: 'approve' })).status).toBe(200);

    const again = await decide(applicationId, { decision: 'reject', reason: 'Changed my mind.' });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/"approved"/u);
    expect(historyOf(applicationId)).toHaveLength(3);
  });

  it('refuses the decision a colleague made first instead of overwriting it', async () => {
    const applicationId = await submitApplication();
    fixture.applications.loseDecisionRace = true;

    const response = await decide(applicationId, { decision: 'approve' });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('CONFLICT');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('submitted');
    expect((await fixture.applications.findById(applicationId))?.reviewedBy).toBeNull();
    // Only the student's own submission is recorded; the refused decision added nothing.
    expect(historyOf(applicationId)).toHaveLength(1);
  });

  it('reports a well-formed id with no application as missing', async () => {
    const response = await decide('00000000-0000-4000-8000-000000000000', {
      decision: 'approve',
    });
    expect(response.status).toBe(404);
  });

  it('rejects a verb that does not exist', async () => {
    const applicationId = await submitApplication();

    const response = await decide(applicationId, { decision: 'release' });

    expect(response.status).toBe(422);
    expect(response.body.error.details[0]).toMatchObject({ path: 'decision' });
    expect((await fixture.applications.findById(applicationId))?.status).toBe('submitted');
  });

  it('is closed to a student, even about their own application', async () => {
    const applicationId = await submitApplication();
    const studentToken = await tokenFor(juan.email);

    const response = await decide(applicationId, { decision: 'approve' }, studentToken);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN');
    expect((await fixture.applications.findById(applicationId))?.status).toBe('submitted');
  });

  it('validates the application id before deciding anything', async () => {
    const response = await decide('not-an-uuid', { decision: 'approve' });
    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('applicationId');
  });
});

describe('what the student sees afterwards', () => {
  it('shows the student the status, the verdicts and the remark', async () => {
    const applicationId = await submitApplication();
    await decide(applicationId, {
      decision: 'request_correction',
      reason: 'The signature is unreadable. Please redraw it.',
      items: { signature: 'rejected' },
    });

    const response = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(response.status).toBe(200);
    expect(response.body.application).toMatchObject({
      status: 'needs_correction',
      isEditable: true,
      review: { signature: 'rejected', reason: 'The signature is unreadable. Please redraw it.' },
    });

    const timeline = response.body.application.history;
    expect(timeline.map((entry: { toStatus: string }) => entry.toStatus)).toEqual([
      'submitted',
      'under_review',
      'needs_correction',
    ]);
    expect(timeline[2]).toMatchObject({
      changedByRole: 'admin',
      reason: 'The signature is unreadable. Please redraw it.',
    });
  });

  it('tells the student that an administrator decided without naming which one', async () => {
    const applicationId = await submitApplication();
    await decide(applicationId, { decision: 'approve' });

    const response = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(response.body.application.history[0]).not.toHaveProperty('changedBy');
    expect(JSON.stringify(response.body)).not.toContain(admin.id);
  });

  it('shows the student their own submission on the timeline', async () => {
    const applicationId = await submitApplication();

    const response = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(response.body.application.history).toMatchObject([
      { fromStatus: 'draft', toStatus: 'submitted', changedByRole: 'student', reason: null },
    ]);
  });

  it('does not let one student read the decision on another application', async () => {
    const applicationId = await submitApplication();
    await decide(applicationId, { decision: 'reject', reason: 'Not enrolled this term.' });

    const response = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(maria.email)}`);

    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain('Not enrolled');
  });

  it('shows a not-yet-reviewed application with nothing decided on it', async () => {
    const applicationId = await submitApplication();

    const response = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(response.body.application.review).toEqual({
      photo: 'pending',
      signature: 'pending',
      info: 'pending',
      reason: null,
    });
  });

  it('brings a corrected application back to the queue with the whole history behind it', async () => {
    const applicationId = await submitApplication();
    await decide(applicationId, {
      decision: 'request_correction',
      reason: 'The address needs the city.',
      items: { info: 'rejected' },
    });

    const studentToken = await tokenFor(juan.email);
    const corrected = await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({ address: 'Purok 4, Cebu City' });
    expect(corrected.status).toBe(200);

    const resubmitted = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${studentToken}`);
    expect(resubmitted.status).toBe(200);

    // Back where an administrator can see it - with the previous verdicts cleared, because the
    // row now describes work in progress, not the round that was refused. The send-back itself
    // is still on the timeline, remark and all, which is what makes the reset safe.
    const queue = await getQueue();
    expect(queue.body.items.map((item: { applicationId: string }) => item.applicationId)).toEqual([
      applicationId,
    ]);
    expect(queue.body.items[0].review).toMatchObject({
      info: 'pending',
      photo: 'pending',
      signature: 'pending',
      reason: null,
    });

    const detail = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${studentToken}`);

    expect(detail.body.application.review).toMatchObject({
      info: 'pending',
      reason: null,
    });

    expect(
      detail.body.application.history.map(
        (entry: { fromStatus: string; toStatus: string; reason: string | null }) => [
          `${entry.fromStatus}->${entry.toStatus}`,
          entry.reason,
        ],
      ),
    ).toEqual([
      ['draft->submitted', null],
      ['submitted->under_review', null],
      ['under_review->needs_correction', 'The address needs the city.'],
      ['needs_correction->submitted', null],
    ]);
  });
});
