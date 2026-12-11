import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { sqlErrorCode, testKnex, uniqueStudentNumber } from './support/db.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeLiveApp,
  registerStudent,
  type RegisteredStudent,
  seedAdmin,
  verifyStudent,
} from './support/live-app.js';

/**
 * The walk-in - an administrator filing the ID request for a student standing at the counter -
 * against the real table, the real unique index and the real submit gate.
 *
 * The unit suite already proves the rules of this feature on fakes. What it cannot prove is the
 * three things the fakes approximate: `source` is a column with a CHECK and a default that only
 * PostgreSQL enforces, `ensureForOffice` answers `withdrawn` because `students_number_unique` is
 * not partial and raises a genuine `23505`, and the exemption on submit is a read of
 * `student_accounts` inside the transaction that holds the row lock.
 *
 * The last section belongs to the advisor's ruling of 2026-11-26, which made the counter's request
 * the one submission that is also an approval: the row lands at `approved`, so it is listed by the
 * print desk and not by the review queue, and only PostgreSQL can show that both read surfaces agree
 * about which of the two a given row is in.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

/** The four boxes the desk types first. Everything else arrives through the student's own routes. */
async function fileAtCounter(
  adminToken: string,
  body: { studentNumber: string; firstName: string; middleName?: string; lastName: string },
) {
  return request(app)
    .post(`${API}/applications/office`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send(body);
}

/** Information, both files and submit - the rest of the journey with the office's token. */
async function finishAsOffice(adminToken: string, applicationId: string, studentId: string) {
  const patched = await request(app)
    .patch(`${API}/applications/${applicationId}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send(COMPLETE_INFORMATION);

  if (patched.status !== 200) {
    throw new Error(`Information failed: ${patched.status} ${JSON.stringify(patched.body)}`);
  }

  for (const [type, bytes] of [
    ['photo', jpegBuffer(200, 260)],
    ['signature', pngBuffer(200, 80)],
  ] as const) {
    const uploaded = await request(app)
      .post(`${API}/students/${studentId}/documents`)
      .set('Authorization', `Bearer ${adminToken}`)
      .field('applicationId', applicationId)
      .field('type', type)
      .attach('file', bytes, { filename: `${type}.png`, contentType: 'image/png' });

    if (uploaded.status !== 201) {
      throw new Error(`${type} upload failed: ${uploaded.status} ${JSON.stringify(uploaded.body)}`);
    }
  }

  return request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send();
}

describe('the stamp on the row', () => {
  it('is written on the office draft and defaults to the portal for everybody else', async () => {
    const office = await seedAdmin(app);
    const number = uniqueStudentNumber(6101);

    const filed = await fileAtCounter(office.token, {
      studentNumber: number,
      firstName: 'Pedro',
      lastName: 'Bautista',
    });

    expect(filed.status).toBe(200);
    const officeRow = await testKnex('id_applications')
      .where({ id: filed.body.application.id })
      .first<{ source: string; application_number: string }>();

    expect(officeRow?.source).toBe('office');
    // One sequence for both doors: the counter's request is numbered exactly like a student's.
    expect(officeRow?.application_number).toBe(`APP-${new Date().getFullYear()}-000001`);

    const portal = await registerStudent(app, {
      seed: 6102,
      studentNumber: uniqueStudentNumber(6102),
    });
    const draft = await request(app)
      .post(`${API}/applications`)
      .set('Authorization', `Bearer ${portal.token}`)
      .send({});

    const portalRow = await testKnex('id_applications')
      .where({ id: draft.body.application.id })
      .first<{ source: string; application_number: string }>();

    expect(portalRow).toMatchObject({
      source: 'student',
      application_number: `APP-${new Date().getFullYear()}-000002`,
    });
  });

  it('refuses a filing party the school does not have, at the database', async () => {
    const student = await registerStudent(app, { seed: 6103 });

    // The value would decide which verified-account gate stands down, so a third answer is a bug
    // rather than a new policy - and the CHECK, not the code around it, is what refuses it.
    const attempt = await testKnex('id_applications')
      .insert({ student_id: student.studentId, full_name: 'X', source: 'front_desk' })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(sqlErrorCode(attempt)).toBe('23514');
  });
});

describe('the roster row the walk-in needs', () => {
  it('creates the record and nothing else - no login, no account', async () => {
    const office = await seedAdmin(app);
    const number = uniqueStudentNumber(6104);

    const filed = await fileAtCounter(office.token, {
      studentNumber: number,
      firstName: 'Pedro',
      middleName: 'Reyes',
      lastName: 'Bautista',
    });

    expect(filed.status).toBe(200);
    expect(filed.body.application).toMatchObject({
      status: 'draft',
      source: 'office',
      information: { fullName: 'Pedro Reyes Bautista', studentNumber: number },
    });

    const roster = await testKnex('students').where({ student_number: number }).first<{
      first_name: string;
      middle_name: string;
      last_name: string;
      date_of_birth: unknown;
    }>();

    expect(roster).toMatchObject({
      first_name: 'Pedro',
      middle_name: 'Reyes',
      last_name: 'Bautista',
    });
    // Sign-up asks whom to call and when the student was born; the counter form does not, so the
    // row is created with those columns empty rather than with the fixture inventing answers.
    expect(roster?.date_of_birth).toBeNull();

    // One user in this database - the administrator who typed the request - and no account at all.
    expect(await testKnex('users')).toHaveLength(1);
    expect(await testKnex('student_accounts')).toHaveLength(0);
  });

  it('reuses a number the roster already holds, overwriting names and keeping its blanks', async () => {
    const office = await seedAdmin(app);
    const student = await registerStudent(app, {
      seed: 6105,
      studentNumber: uniqueStudentNumber(6105),
      firstName: 'Juan',
      middleName: 'Reyes',
      lastName: 'Dela Cruz',
      dateOfBirth: '2006-03-14',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
    });

    // The student misspelled their own name online and now stands at the desk. The two names are
    // the office's say-so and go in outright; the middle name it left blank, and every fact this
    // form never asks about, keep what the record holds.
    const filed = await fileAtCounter(office.token, {
      studentNumber: student.studentNumber,
      firstName: 'Jon',
      lastName: 'Dela Cruz-Santos',
    });

    expect(filed.status).toBe(200);
    expect(filed.body.application.studentId).toBe(student.studentId);

    const rows = await testKnex('students').where({ student_number: student.studentNumber });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      first_name: 'Jon',
      middle_name: 'Reyes',
      last_name: 'Dela Cruz-Santos',
      address: 'Purok 4, Brgy. San Roque, Bacolod City',
    });
    // The driver hands a `date` column back as a Date; spelled out so the assertion is about the
    // day recorded, not about the shape of a timestamp string.
    const born = rows[0]?.date_of_birth as Date;
    expect([born.getFullYear(), born.getMonth() + 1, born.getDate()]).toEqual([2006, 3, 14]);

    // The application snapshots the name as written by the same transaction that corrected it -
    // three parts, because the middle name the desk left blank is still the record's.
    const application = await testKnex('id_applications')
      .where({ id: filed.body.application.id })
      .first<{ full_name: string }>();
    expect(application?.full_name).toBe('Jon Reyes Dela Cruz-Santos');
  });

  it('refuses a number held by a withdrawn row, because the unique index is not partial', async () => {
    const office = await seedAdmin(app);
    const student = await registerStudent(app, {
      seed: 6106,
      studentNumber: uniqueStudentNumber(6106),
    });

    await testKnex('students')
      .where({ id: student.studentId })
      .update({ deleted_at: testKnex.fn.now() });

    const attempt = await fileAtCounter(office.token, {
      studentNumber: student.studentNumber,
      firstName: 'Juan',
      lastName: 'Dela Cruz',
    });

    // The read finds nothing live, the insert collides with the withdrawn row, and the re-read
    // after `23505` says which of the two it lost to. Restoring the record is the office's call,
    // not a side effect of somebody filing a request.
    expect(attempt.status).toBe(409);
    expect(attempt.body.error.code).toBe('STUDENT_NUMBER_IN_USE');

    expect(await testKnex('id_applications')).toHaveLength(0);
    expect(
      await testKnex('students').where({ student_number: student.studentNumber }),
    ).toHaveLength(1);
  });
});

describe('submitting a request the office filed', () => {
  it('goes through with no account to verify, past the trigger that demands both files', async () => {
    const office = await seedAdmin(app);
    const filed = await fileAtCounter(office.token, {
      studentNumber: uniqueStudentNumber(6107),
      firstName: 'Pedro',
      lastName: 'Bautista',
    });
    const { id, studentId } = filed.body.application as { id: string; studentId: string };

    // The completeness and document rules are unchanged for a counter request - this is the same
    // UPDATE, so the same before-update trigger refuses it while the signature is missing.
    const early = await request(app)
      .post(`${API}/applications/${id}/submit`)
      .set('Authorization', `Bearer ${office.token}`)
      .send();

    expect(early.status).toBe(422);
    expect(early.body.error.details.map((d: { path: string }) => d.path)).toEqual(
      expect.arrayContaining(['photo', 'signature']),
    );

    const submitted = await finishAsOffice(office.token, id, studentId);

    expect(submitted.status).toBe(200);
    // Approved as it is sent, per the advisor's ruling of 2026-11-26: the office filed the form, so
    // there is no verdict left for a reviewer to add and the request goes to the print desk instead.
    expect(submitted.body.application).toMatchObject({ status: 'approved', source: 'office' });
    expect(submitted.body.application.review).toMatchObject({
      photo: 'approved',
      signature: 'approved',
      info: 'approved',
    });

    const row = await testKnex('id_applications').where({ id }).first();
    expect(row?.submitted_at).not.toBeNull();
    // The desk that filed the form is the desk answerable for the verdict, recorded on the same
    // UPDATE that wrote it.
    expect(row?.reviewed_by).toBe(office.id);
    expect(
      await testKnex('application_status_history')
        .where({ application_id: id })
        .orderBy('occurred_at'),
    ).toMatchObject([
      { from_status: 'draft', to_status: 'submitted' },
      { from_status: 'submitted', to_status: 'under_review' },
      { from_status: 'under_review', to_status: 'approved' },
    ]);
    // Still nobody behind a login: the exemption is the office's judgement, not a hidden account.
    expect(await testKnex('student_accounts')).toHaveLength(0);
  });

  it('keeps the verified-account rule when a student with an account submits the office draft', async () => {
    const office = await seedAdmin(app);
    const student = await registerStudent(app, {
      seed: 6108,
      studentNumber: uniqueStudentNumber(6108),
    });

    const filed = await fileAtCounter(office.token, {
      studentNumber: student.studentNumber,
      firstName: 'Juan',
      lastName: 'Dela Cruz',
    });
    const applicationId = filed.body.application.id as string;

    await request(app)
      .patch(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${student.token}`)
      .send(COMPLETE_INFORMATION);

    for (const [type, bytes] of [
      ['photo', jpegBuffer(200, 260)],
      ['signature', pngBuffer(200, 80)],
    ] as const) {
      await request(app)
        .post(`${API}/applications/${applicationId}/documents`)
        .set('Authorization', `Bearer ${student.token}`)
        .field('type', type)
        .attach('file', bytes, { filename: `${type}.png`, contentType: 'image/png' });
    }

    // The stamp says who filed the request, not who may use it to skip the office's verdict.
    const pending = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${student.token}`)
      .send();

    expect(pending.status).toBe(403);
    expect(pending.body.error.code).toBe('VERIFICATION_PENDING');

    await verifyStudent(app, office.token, student.studentId);

    const verified = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${student.token}`)
      .send();

    expect(verified.status).toBe(200);
    expect(verified.body.application).toMatchObject({ status: 'submitted', source: 'office' });
  });

  it('stays on the ID applications list the desk reads', async () => {
    const office = await seedAdmin(app);
    const filed = await fileAtCounter(office.token, {
      studentNumber: uniqueStudentNumber(6109),
      firstName: 'Pedro',
      lastName: 'Bautista',
    });
    const { id, studentId } = filed.body.application as { id: string; studentId: string };
    await finishAsOffice(office.token, id, studentId);

    const portal = await registerStudent(app, {
      seed: 6110,
      studentNumber: uniqueStudentNumber(6110),
    });
    await verifyStudent(app, office.token, portal.studentId);
    const portalDraft = await request(app)
      .post(`${API}/applications`)
      .set('Authorization', `Bearer ${portal.token}`)
      .send(COMPLETE_INFORMATION);

    const list = await request(app)
      .get(`${API}/applications`)
      .set('Authorization', `Bearer ${office.token}`)
      .query({ page: 1, perPage: 20 });

    // The applications list is the desk's own record of every request it can still see, whatever the
    // status, so the counter row stays here - it simply does not stay in the reviewer's queue, which
    // is a different read and is proved below.
    expect(list.status).toBe(200);
    expect(list.body.items.map((item: { id: string }) => item.id).sort()).toEqual(
      [id, portalDraft.body.application.id].sort(),
    );
    expect(list.body.total).toBe(2);
    expect(
      list.body.items.find((item: { id: string }) => item.id === id),
      // The stamped row on the same screen the reviewer used to open it, now with the verdict on it.
    ).toMatchObject({ status: 'approved', source: 'office' });
  });
});

/** The reviewer's verdict, from the administrator who stands at the desk in every one of these. */
async function approve(adminToken: string, applicationId: string) {
  return request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'approve' });
}

function cutCard(adminToken: string, applicationId: string) {
  return request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ applicationId });
}

/**
 * The journey a student takes for themselves: the office's verdict on the account, the two pictures
 * and the student's own submit.
 *
 * A portal request cannot reach the queue without the account the counter's request has no login to
 * sit on, which is exactly the asymmetry the stamp is there to answer.
 */
async function submitFromPortal(student: RegisteredStudent, adminToken: string): Promise<string> {
  await verifyStudent(app, adminToken, student.studentId);

  const draft = await request(app)
    .post(`${API}/applications`)
    .set('Authorization', `Bearer ${student.token}`)
    .send(COMPLETE_INFORMATION);
  const applicationId = draft.body.application.id as string;

  for (const [type, bytes] of [
    ['photo', jpegBuffer(200, 260)],
    ['signature', pngBuffer(200, 80)],
  ] as const) {
    await request(app)
      .post(`${API}/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${student.token}`)
      .field('type', type)
      .attach('file', bytes, { filename: `${type}.png`, contentType: 'image/png' });
  }

  const submitted = await request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${student.token}`)
    .send();

  if (submitted.status !== 200) {
    throw new Error(`Submit failed: ${submitted.status} ${JSON.stringify(submitted.body)}`);
  }

  return applicationId;
}

/**
 * The two things the fakes cannot say about the stamp.
 *
 * The unit suite proves the gate reads `source` and skips the account when it is `office`; it proves
 * it against a fake whose account question is a function the test hands it. What only PostgreSQL
 * settles is that the column the gate reads is the column on the locked row - the exemption cannot
 * be claimed by a request, because the row that grants it is written by the office's own insert and
 * nothing else - and that a walk-in's student reaches `id_records` with no `student_accounts` row at
 * all, which is the state the online door refuses.
 */
describe('cutting the card the office filed', () => {
  it('prints a walk-in who has no account, because the stamp is the whole exemption', async () => {
    const office = await seedAdmin(app);
    const number = uniqueStudentNumber(6111);

    const filed = await fileAtCounter(office.token, {
      studentNumber: number,
      firstName: 'Pedro',
      lastName: 'Bautista',
    });
    const { id, studentId } = filed.body.application as { id: string; studentId: string };
    await finishAsOffice(office.token, id, studentId);
    // No decision pressed on the review screen: the submit that approved the row is the one the
    // desk made, which is what puts this request in front of the printer without a second step.
    expect(
      await testKnex('id_applications').where({ id }).first<{ status: string }>(),
    ).toMatchObject({ status: 'approved' });

    const issued = await cutCard(office.token, id);

    expect(issued.status).toBe(200);
    expect(issued.body.record).toMatchObject({
      applicationId: id,
      studentId,
      status: 'pending_print',
      issueType: 'new',
      // The roster number, not a generated one: the card carries what the desk typed.
      idNumber: number,
    });

    const card = await testKnex('id_records')
      .where({ application_id: id })
      .first<{ student_id: string; id_number: string; issue_type: string }>();
    expect(card).toMatchObject({ student_id: studentId, id_number: number, issue_type: 'new' });
    expect(
      await testKnex('id_applications').where({ id }).first<{ status: string }>(),
    ).toMatchObject({ status: 'for_printing' });

    // The point of the whole feature, stated as an absence: a card exists, and there is no login, no
    // account and no verification anywhere in the database except the desk's own.
    expect(await testKnex('student_accounts')).toHaveLength(0);
    expect(await testKnex('users')).toHaveLength(1);
  });

  it('refuses the portal request whose account the office has since judged again', async () => {
    const office = await seedAdmin(app);
    const student = await registerStudent(app, {
      seed: 6112,
      studentNumber: uniqueStudentNumber(6112),
    });

    const id = await submitFromPortal(student, office.token);
    expect((await approve(office.token, id)).status).toBe(200);

    // An application is approved and its student is no longer verified - a state the online door can
    // reach (the verdict on the account is polled, never remembered by the application), and the one
    // the exemption must not swallow. `pending` cannot be typed into this route, so the office says
    // `rejected`, which is the same refusal with an audit trail.
    const unverified = await request(app)
      .patch(`${API}/students/${student.studentId}/account`)
      .set('Authorization', `Bearer ${office.token}`)
      .send({ status: 'rejected' });
    expect(unverified.status).toBe(200);

    const refused = await cutCard(office.token, id);

    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(refused.body.error.message).toContain('rejected');
    expect(await testKnex('id_records')).toHaveLength(0);
    expect(
      await testKnex('id_applications').where({ id }).first<{ status: string }>(),
    ).toMatchObject({ status: 'approved' });
  });

  it('leaves the queue to the portal and hands the counter row to the print desk', async () => {
    const office = await seedAdmin(app);

    const counter = await fileAtCounter(office.token, {
      studentNumber: uniqueStudentNumber(6113),
      firstName: 'Pedro',
      lastName: 'Bautista',
    });
    const { id: counterId, studentId: counterStudentId } = counter.body.application as {
      id: string;
      studentId: string;
    };
    await finishAsOffice(office.token, counterId, counterStudentId);

    const portal = await registerStudent(app, {
      seed: 6114,
      studentNumber: uniqueStudentNumber(6114),
    });
    const portalId = await submitFromPortal(portal, office.token);

    // The two reads the ruling of 2026-11-26 separates. The queue is the reviewer's list and holds
    // only what still needs a verdict; the print desk's waiting list holds the request that arrived
    // with one already pressed.
    const queue = await request(app)
      .get(`${API}/review/queue`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(queue.status).toBe(200);
    expect(
      (queue.body.items as { applicationId: string }[]).map((item) => item.applicationId),
    ).toEqual([portalId]);

    // The door filter still works - it simply has nothing left to find, because a request the desk
    // sends for itself never waits to be judged.
    const officeOnly = await request(app)
      .get(`${API}/review/queue`)
      .set('Authorization', `Bearer ${office.token}`)
      .query({ source: 'office' });
    expect(officeOnly.status).toBe(200);
    expect(officeOnly.body).toMatchObject({ total: 0, items: [] });

    const waiting = await request(app)
      .get(`${API}/id-records/waiting-to-print`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(waiting.status).toBe(200);
    expect(
      (waiting.body.items as { applicationId: string }[]).map((item) => item.applicationId),
    ).toEqual([counterId]);
    expect(waiting.body.items[0]).toMatchObject({ source: 'office' });

    // The portal request is not on the print desk yet - it still has a verdict to collect, and the
    // two lists above are the two halves of the hand-off rather than one list drawn twice.
    const both = await request(app)
      .get(`${API}/id-records/waiting-to-print`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(both.body.total).toBe(1);

    // The desk read of the student's own paperwork, and the detail the office opens from it, both
    // still carry the stamp - this is the column that tells `direct-preparation` to stop asking about
    // an account the walk-in has no login to have.
    const atTheDesk = await request(app)
      .get(`${API}/applications`)
      .set('Authorization', `Bearer ${office.token}`)
      .query({ studentId: counterStudentId });
    expect(atTheDesk.status).toBe(200);
    expect(atTheDesk.body.items).toHaveLength(1);
    expect(atTheDesk.body.items[0]).toMatchObject({ id: counterId, source: 'office' });

    const detail = await request(app)
      .get(`${API}/applications/${counterId}`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(detail.status).toBe(200);
    expect(detail.body.application).toMatchObject({ source: 'office', status: 'approved' });
  });
});
