import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { testKnex } from './support/db.js';
import {
  API,
  fetchBytes,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
  type RegisteredStudent,
} from './support/live-app.js';

/**
 * Phase 3 review, against the real schema.
 *
 * The unit suite proves the service asks for the right writes; this one proves the database
 * keeps its half of the bargain, which is where the interesting cases live. Four of them have
 * no counterpart on a fake: `now()` is frozen inside a transaction, so the order of the two
 * history rows one approval writes is decided by the per-step stagger in
 * `appendStatusHistory` and nowhere else; the append-only trigger outlives every code path,
 * including the ones written in SQL by hand; a decision that cannot finish rolls its status
 * change back; and two administrators pressing the same button are resolved by a real row
 * lock, not by whichever `if` statement the fake happened to run.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

type Draft = { id: string; applicationNumber: string };

/**
 * The state a decision starts from, reached through the API: a submitted application.
 *
 * Submitting is no longer something a student may do on their own - the account has to be verified
 * first - so this helper brings the student to the office before it brings the application to the
 * queue. The administrator it seeds is its own: a caller that goes on to decide the application
 * uses the one it seeded itself, and the queue records whoever pressed each button.
 */
async function submitApplication(student: RegisteredStudent): Promise<Draft> {
  const office = await seedAdmin(app);
  await verifyStudent(app, office.token, student.studentId);

  const draft = await openDraft(app, student.token);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));

  const response = await request(app)
    .post(`${API}/applications/${draft.id}/submit`)
    .set('Authorization', `Bearer ${student.token}`)
    .send();

  if (response.status !== 200) {
    throw new Error(`Submission failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return draft;
}

function decide(token: string, applicationId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function queue(token: string, query = '') {
  return request(app).get(`${API}/review/queue${query}`).set('Authorization', `Bearer ${token}`);
}

/** The recorded transitions, in the order the timeline renders them. */
function historyOf(applicationId: string) {
  return testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')
    .select(
      'id',
      'from_status',
      'to_status',
      'changed_by',
      'changed_by_role',
      'reason',
      'occurred_at',
    );
}

function applicationRow(applicationId: string) {
  return testKnex('id_applications').where({ id: applicationId }).first();
}

describe('the history the review API writes', () => {
  it('records the student submission as one transition, attributed to the student', async () => {
    const student = await registerStudent(app, { seed: 41 });
    const draft = await submitApplication(student);

    const rows = await historyOf(draft.id);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      from_status: 'draft',
      to_status: 'submitted',
      changed_by: student.userId,
      changed_by_role: 'student',
      reason: null,
    });
  });

  it('records an approval as both steps, each with its own timestamp', async () => {
    const student = await registerStudent(app, { seed: 42 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);

    expect((await decide(admin.token, draft.id, { decision: 'approve' })).status).toBe(200);

    const rows = await historyOf(draft.id);
    expect(rows.map((row) => `${row.from_status}->${row.to_status}`)).toEqual([
      'draft->submitted',
      'submitted->under_review',
      'under_review->approved',
    ]);
    expect(rows[2]).toMatchObject({ changed_by: admin.id, changed_by_role: 'admin', reason: null });

    // The proof that the stagger works, which only a database can give: `now()` returns the
    // transaction start time to every statement inside it, so without the per-step
    // milliseconds these two rows would share a timestamp and `ORDER BY occurred_at` would
    // return them in an arbitrary order - a timeline that reads "approved" before
    // "under review".
    const times = rows.map((row) => new Date(row.occurred_at as Date).getTime());
    expect(new Set(times).size).toBe(times.length);
  });

  it('attaches the remark to the step that lands, and to the row as well', async () => {
    const student = await registerStudent(app, { seed: 43 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);

    const response = await decide(admin.token, draft.id, {
      decision: 'request_correction',
      reason: 'The photograph is a screenshot with a watermark.',
      items: { photo: 'rejected', info: 'approved' },
    });
    expect(response.status).toBe(200);

    const rows = await historyOf(draft.id);
    expect(rows[2]).toMatchObject({
      to_status: 'needs_correction',
      reason: 'The photograph is a screenshot with a watermark.',
    });
    expect(rows[1]?.reason).toBeNull();

    // Requirements 5 and 8: the verdicts given, and who gave them.
    expect(await applicationRow(draft.id)).toMatchObject({
      status: 'needs_correction',
      photo_review_status: 'rejected',
      info_review_status: 'approved',
      signature_review_status: 'pending',
      reviewed_by: admin.id,
      decision_reason: 'The photograph is a screenshot with a watermark.',
    });
  });

  it('writes nothing when the transition table refuses the decision', async () => {
    const student = await registerStudent(app, { seed: 44 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);

    // An approved application is outside the queue, so the second request is answered before
    // it reaches the write.
    expect((await decide(admin.token, draft.id, { decision: 'approve' })).status).toBe(200);
    expect(
      (await decide(admin.token, draft.id, { decision: 'reject', reason: 'Too late.' })).status,
    ).toBe(409);

    expect(await historyOf(draft.id)).toHaveLength(3);
    expect((await applicationRow(draft.id))?.status).toBe('approved');
  });
});

describe('the rules the database enforces by itself', () => {
  it('refuses to rewrite or remove a recorded transition', async () => {
    const student = await registerStudent(app, { seed: 45 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);
    await decide(admin.token, draft.id, { decision: 'approve' });

    const rows = await historyOf(draft.id);
    expect(rows).toHaveLength(3);
    const middle = String(rows[1]?.id);

    // Requirement 17: an audit trail is only an audit trail if the row cannot be edited - not
    // by a route, and not by anyone holding the database password either.
    await expect(
      testKnex('application_status_history')
        .where({ id: middle })
        .update({ to_status: 'rejected' }),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      testKnex('application_status_history').where({ id: middle }).del(),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      testKnex('application_status_history').where({ application_id: draft.id }).del(),
    ).rejects.toMatchObject({ code: '23514' });

    expect(await historyOf(draft.id)).toHaveLength(3);
  });

  it('refuses a send-back recorded without an explanation', async () => {
    const student = await registerStudent(app, { seed: 46 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);

    const silent = {
      application_id: draft.id,
      from_status: 'under_review',
      to_status: 'needs_correction',
      changed_by: admin.id,
      changed_by_role: 'admin',
      reason: '   ',
    };

    // The API's own check can be skipped by a caller that writes SQL; this one cannot.
    await expect(testKnex('application_status_history').insert(silent)).rejects.toMatchObject({
      code: '23514',
    });

    await testKnex('application_status_history').insert({
      ...silent,
      reason: 'Resubmit with a real photograph.',
    });

    const explained = await testKnex('application_status_history')
      .where({ to_status: 'needs_correction' })
      .select('reason');
    expect(explained).toHaveLength(1);
    expect(explained[0]?.reason).toBe('Resubmit with a real photograph.');
  });

  it('refuses a history row that is not a legal transition', async () => {
    const student = await registerStudent(app, { seed: 47 });
    const draft = await submitApplication(student);

    const base = {
      application_id: draft.id,
      changed_by: student.userId,
      changed_by_role: 'student',
      reason: null,
    };

    await expect(
      testKnex('application_status_history').insert({
        ...base,
        from_status: 'submitted',
        to_status: 'submitted',
      }),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      testKnex('application_status_history').insert({
        ...base,
        from_status: 'submitted',
        to_status: 'not_a_status',
      }),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      testKnex('application_status_history').insert({
        ...base,
        changed_by_role: 'registrar',
        from_status: 'submitted',
        to_status: 'under_review',
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses to delete an application that has a history', async () => {
    const student = await registerStudent(app, { seed: 48 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);
    await decide(admin.token, draft.id, { decision: 'approve' });
    expect(await historyOf(draft.id)).toHaveLength(3);

    // Requirement 17 against requirement 3: `ON DELETE RESTRICT`, so the record of a decision
    // outlives every attempt to remove the row it describes. The append-only trigger cannot be
    // argued around by deleting the parent instead, which is what it did before
    // `20261105000002_history_deletion_restricted`.
    await expect(testKnex('id_applications').where({ id: draft.id }).del()).rejects.toMatchObject({
      code: '23503',
    });

    expect(await historyOf(draft.id)).toHaveLength(3);
    expect(await applicationRow(draft.id)).toBeDefined();
  });

  it('still lets a draft with no history be deleted', async () => {
    const student = await registerStudent(app, { seed: 61 });
    const draft = await openDraft(app, student.token);

    // Nothing was ever decided about a draft, so there is no record to preserve and an operator
    // clearing a stray empty application must not be blocked. The student's files go with it.
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    expect(await historyOf(draft.id)).toHaveLength(0);

    await testKnex('id_applications').where({ id: draft.id }).del();

    expect(await applicationRow(draft.id)).toBeUndefined();
    expect(
      await testKnex('student_documents').where({ application_id: draft.id }).select('id'),
    ).toHaveLength(0);
  });

  it('resets the verdicts of a resubmitted application and keeps the round that refused it', async () => {
    const student = await registerStudent(app, { seed: 62 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);

    expect(
      (
        await decide(admin.token, draft.id, {
          decision: 'request_correction',
          reason: 'The photograph is a screenshot with a watermark.',
          items: { photo: 'rejected', info: 'approved', signature: 'approved' },
        })
      ).status,
    ).toBe(200);

    const resubmitted = await request(app)
      .post(`${API}/applications/${draft.id}/submit`)
      .set('Authorization', `Bearer ${student.token}`)
      .send();
    expect(resubmitted.status).toBe(200);

    // The row describes the round in progress, so the previous verdicts are gone from it...
    expect(await applicationRow(draft.id)).toMatchObject({
      status: 'submitted',
      photo_review_status: 'pending',
      signature_review_status: 'pending',
      info_review_status: 'pending',
      decision_reason: null,
      reviewed_by: null,
    });

    // ...and the round itself is still on the record, remark and attribution included.
    const rows = await historyOf(draft.id);
    expect(rows.map((row) => `${row.from_status}->${row.to_status}`)).toEqual([
      'draft->submitted',
      'submitted->under_review',
      'under_review->needs_correction',
      'needs_correction->submitted',
    ]);
    expect(rows[2]).toMatchObject({
      changed_by: admin.id,
      changed_by_role: 'admin',
      reason: 'The photograph is a screenshot with a watermark.',
    });
    expect(rows[3]?.changed_by).toBe(student.userId);
  });

  it('outlives the administrator who decided', async () => {
    const student = await registerStudent(app, { seed: 49 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);
    await decide(admin.token, draft.id, { decision: 'approve' });

    await testKnex('users').where({ id: admin.id }).del();

    const rows = await historyOf(draft.id);
    expect(rows).toHaveLength(3);
    expect(rows[2]?.changed_by).toBeNull();
    expect(rows[2]?.changed_by_role).toBe('admin');
    expect((await applicationRow(draft.id))?.reviewed_by).toBeNull();
  });

  it('rolls a decision back when its history row cannot be written', async () => {
    const student = await registerStudent(app, { seed: 50 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);

    // Requirement 10, tested the only way that means anything: the status UPDATE and the
    // history INSERTs commit together or not at all. A forced insert failure inside the
    // transaction is what shows the pairing, because no request body can produce one.
    await testKnex.raw(`
      CREATE OR REPLACE FUNCTION test_fail_history_insert() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        RAISE EXCEPTION 'forced history failure' USING ERRCODE = 'check_violation';
      END;
      $fn$
    `);
    await testKnex.raw(`
      CREATE TRIGGER test_application_status_history_fails
        BEFORE INSERT ON application_status_history
        FOR EACH ROW EXECUTE FUNCTION test_fail_history_insert()
    `);

    try {
      const response = await decide(admin.token, draft.id, { decision: 'approve' });
      expect(response.status).toBe(500);

      expect((await applicationRow(draft.id))?.status).toBe('submitted');
      expect((await applicationRow(draft.id))?.reviewed_by).toBeNull();
      // Still only the student's own submission: the approval left no trace anywhere.
      expect(await historyOf(draft.id)).toHaveLength(1);
    } finally {
      await testKnex.raw(
        'DROP TRIGGER IF EXISTS test_application_status_history_fails ON application_status_history',
      );
      await testKnex.raw('DROP FUNCTION IF EXISTS test_fail_history_insert()');
    }
  });
});

describe('the queue', () => {
  it('holds only submitted work, oldest first, with the student joined in', async () => {
    const juan = await registerStudent(app, { seed: 51, studentNumber: '2026-08001' });
    const maria = await registerStudent(app, { seed: 52, studentNumber: '2026-08002' });
    const stillTyping = await registerStudent(app, { seed: 53, studentNumber: '2026-08003' });
    const admin = await seedAdmin(app);

    const mariasDraft = await submitApplication(maria);
    const juansDraft = await submitApplication(juan);
    await openDraft(app, stillTyping.token);

    // Fairness is a property of the column, not of the insert order, and both submissions
    // above happen "now" - so the queue's ordering is pinned by setting the timestamps.
    await testKnex('id_applications')
      .where({ id: mariasDraft.id })
      .update({ submitted_at: new Date('2026-03-02T09:00:00.000Z') });
    await testKnex('id_applications')
      .where({ id: juansDraft.id })
      .update({ submitted_at: new Date('2026-03-01T09:00:00.000Z') });

    const response = await queue(admin.token);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(2);
    expect(
      response.body.items.map((item: { applicationId: string }) => item.applicationId),
    ).toEqual([juansDraft.id, mariasDraft.id]);

    const first = response.body.items[0] as Record<string, unknown>;
    expect(first).toMatchObject({
      applicationNumber: juansDraft.applicationNumber,
      studentNumber: '2026-08001',
      // Not the account a student signs up with: a submitted row in this queue is proof the office
      // has already judged the account, because that verdict is what the submit refuses to work without.
      accountStatus: 'verified',
      fullName: 'Juan Dela Cruz',
      status: 'submitted',
      review: { photo: 'pending', signature: 'pending', info: 'pending', reason: null },
    });
    expect(new Date(first.submittedAt as string).getTime()).toBe(
      new Date('2026-03-01T09:00:00.000Z').getTime(),
    );

    // The draft a third student never submitted is not work, and does not appear as though
    // it were: exactly one row in the table is still a draft, and none is in this queue.
    expect(await testKnex('id_applications').where({ status: 'draft' }).select('id')).toHaveLength(
      1,
    );
  });

  it('wears the picture the student chose, on a path the office can walk', async () => {
    const withAPicture = await registerStudent(app, {
      seed: 61,
      studentNumber: '2026-08011',
      firstName: 'Lorna',
      lastName: 'Magsaysay',
    });
    const withoutOne = await registerStudent(app, { seed: 62, studentNumber: '2026-08012' });
    const admin = await seedAdmin(app);

    const bytes = jpegBuffer(160, 213);
    const uploaded = await request(app)
      .post(`${API}/students/${withAPicture.studentId}/profile-photo`)
      .set('Authorization', `Bearer ${withAPicture.token}`)
      .attach('file', bytes, { filename: 'me.jpg', contentType: 'application/octet-stream' });
    expect(uploaded.status).toBe(200);

    const pictured = await submitApplication(withAPicture);
    const bare = await submitApplication(withoutOne);

    const response = await queue(admin.token);
    const rows = response.body.items as {
      applicationId: string;
      profilePhoto: { contentPath: string; mimeType: string; updatedAt: string } | null;
    }[];

    const row = rows.find((item) => item.applicationId === pictured.id);
    expect(row?.profilePhoto).toMatchObject({
      mimeType: 'image/jpeg',
      contentPath: `${API}/students/${withAPicture.studentId}/profile-photo/content`,
    });
    // The date arrives as a real `timestamptz`, and the row's answer is the instant the student
    // uploaded, not the moment the office looked: a value built from a `Date` the driver never
    // filled would surface here as an invalid date rather than a wrong one.
    expect(new Date(String(row?.profilePhoto?.updatedAt)).getTime()).toBe(
      new Date(uploaded.body.profilePhoto.updatedAt).getTime(),
    );

    // The whole body, not only the row that carries a picture: a storage key is a filename inside
    // the uploads directory, and the queue read has never said one.
    const wire = JSON.stringify(response.body);
    expect(wire).not.toContain('profile-photos/');
    expect(wire).not.toContain('profile_photo_key');

    // The path is the point of the field, so it is asked for: an administrator's session is the one
    // holding this queue, and a picture that only the student could load is a broken image at the desk.
    const content = await fetchBytes(app, String(row?.profilePhoto?.contentPath), admin.token);
    expect(content.status).toBe(200);
    expect(content.body).toEqual(bytes);
    expect(content.headers['cache-control']).toBe('private, no-store');

    // The student who never chose a picture is still work, and answers with the field present and
    // null rather than missing it - the row renders initials, and a missing field renders nothing.
    const bareRow = rows.find((item) => item.applicationId === bare.id);
    expect(bareRow).toBeDefined();
    expect(bareRow?.profilePhoto).toBeNull();
  });

  it('answers a filter the queue cannot hold', async () => {
    const admin = await seedAdmin(app);

    const response = await queue(admin.token, '?status=approved');
    expect(response.status).toBe(422);
    expect(response.body.error.details[0]).toMatchObject({ path: 'status' });
  });

  it('is closed to a student', async () => {
    const student = await registerStudent(app, { seed: 54 });
    const draft = await submitApplication(student);

    const seen = await queue(student.token);
    expect(seen.status).toBe(403);
    expect(seen.body.error.code).toBe('FORBIDDEN');

    const decided = await decide(student.token, draft.id, { decision: 'approve' });
    expect(decided.status).toBe(403);
    expect((await applicationRow(draft.id))?.status).toBe('submitted');
    expect(await historyOf(draft.id)).toHaveLength(1);
  });

  it('requires a token', async () => {
    expect((await request(app).get(`${API}/review/queue`)).status).toBe(401);
  });
});

describe('two administrators, one queue item', () => {
  it('lets exactly one decision through, and records only that one', async () => {
    const student = await registerStudent(app, { seed: 55 });
    const first = await seedAdmin(app);
    const second = await seedAdmin(app);
    const draft = await submitApplication(student);

    // Nothing in the service resolves this: both requests read `submitted`, both pass the
    // status check, and the row lock is what makes the loser see the winner's status instead
    // of overwriting it.
    const [a, b] = await Promise.all([
      decide(first.token, draft.id, { decision: 'approve' }),
      decide(second.token, draft.id, { decision: 'reject', reason: 'Not enrolled this term.' }),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 409]);

    const winner = a.status === 200 ? first : second;
    const approvalWon = a.status === 200;
    expect(await applicationRow(draft.id)).toMatchObject({
      status: approvalWon ? 'approved' : 'rejected',
      reviewed_by: winner.id,
    });

    const rows = await historyOf(draft.id);
    expect(rows).toHaveLength(approvalWon ? 3 : 2);
    expect(rows.map((row) => row.changed_by)).toEqual(
      approvalWon ? [student.userId, winner.id, winner.id] : [student.userId, winner.id],
    );
    // The refused decision is absent from the record, including its explanation.
    expect(rows.map((row) => row.reason)).toEqual(
      approvalWon ? [null, null, null] : [null, 'Not enrolled this term.'],
    );
  });

  it('keeps a decided application out of the queue for good', async () => {
    const student = await registerStudent(app, { seed: 56 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);
    await decide(admin.token, draft.id, { decision: 'approve' });

    expect((await queue(admin.token)).body.total).toBe(0);
  });
});

describe('a student reading their own decision', () => {
  it('sees the timeline without the administrator identifier', async () => {
    const student = await registerStudent(app, { seed: 57 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);
    await decide(admin.token, draft.id, {
      decision: 'reject',
      reason: 'The enrolment records show no course for this term.',
    });

    const detail = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.application).toMatchObject({
      status: 'rejected',
      review: { reason: 'The enrolment records show no course for this term.' },
    });
    expect(detail.body.application.history).toHaveLength(2);
    expect(JSON.stringify(detail.body)).not.toContain(admin.id);
    for (const entry of detail.body.application.history as Record<string, unknown>[]) {
      expect(entry).not.toHaveProperty('changedBy');
    }
  });

  it('does not let another student read the decision', async () => {
    const student = await registerStudent(app, { seed: 58, studentNumber: '2026-08100' });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);
    await decide(admin.token, draft.id, { decision: 'reject', reason: 'Not enrolled.' });

    const otherStudent = await registerStudent(app, { seed: 59, studentNumber: '2026-08101' });
    const peek = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${otherStudent.token}`);

    expect(peek.status).toBe(403);
    expect(JSON.stringify(peek.body)).not.toContain('Not enrolled');
  });

  it('reads back the whole round trip after a correction', async () => {
    const student = await registerStudent(app, { seed: 60 });
    const admin = await seedAdmin(app);
    const draft = await submitApplication(student);
    await decide(admin.token, draft.id, {
      decision: 'request_correction',
      reason: 'Add the city to your address.',
      items: { info: 'rejected' },
    });

    await request(app)
      .patch(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`)
      .send({ address: 'Purok 4, Mandaue City' });

    expect(
      (
        await request(app)
          .post(`${API}/applications/${draft.id}/submit`)
          .set('Authorization', `Bearer ${student.token}`)
      ).status,
    ).toBe(200);

    expect(
      (await historyOf(draft.id)).map((row) => `${row.from_status}->${row.to_status}`),
    ).toEqual([
      'draft->submitted',
      'submitted->under_review',
      'under_review->needs_correction',
      'needs_correction->submitted',
    ]);

    // Back in the queue for a second look, with a clean sheet: the verdicts describe the round
    // being judged, and the round that sent it away is in the history above - which is where a
    // decision is kept for good. Carrying the old `rejected` forward would let the student fix
    // the address and still arrive with the fault on the row.
    const response = await queue(admin.token);
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toMatchObject({ applicationId: draft.id, status: 'submitted' });
    expect(response.body.items[0].review).toMatchObject({
      info: 'pending',
      photo: 'pending',
      signature: 'pending',
      reason: null,
    });

    const rows = await historyOf(draft.id);
    expect(rows[2]).toMatchObject({
      to_status: 'needs_correction',
      reason: 'Add the city to your address.',
      changed_by: admin.id,
    });
    expect(rows[3]?.reason).toBeNull();
  });
});
