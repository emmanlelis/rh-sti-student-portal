import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { APPLICATION_STATUSES, ID_RECORD_STATUSES, STUDENT_ACCOUNT_STATUSES } from '@rh-sti/shared';

import { testKnex, uniqueStudentNumber } from './support/db.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
  type RegisteredStudent,
} from './support/live-app.js';
import { submitApplication } from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * The dashboard's two reads against PostgreSQL.
 *
 * The unit suite proves what the service does with grouped rows; what only this database can
 * answer is whether the grouped reads are the tables they claim to count - and whether the newest
 * request per student is what the programme circles actually group by. So the journey test ends by
 * comparing every total against a direct count of the table it describes, and the roster tests use
 * the two states only SQL can make here: a student the office typed in with no login behind them,
 * and a roster row withdrawn through `students.deleted_at` - a column no implemented route writes,
 * supplied the same way the roster-list suite supplies it.
 *
 * The badges get the same treatment from the other side. Each counter is read as one row, so only
 * a live database can show that the number is the size of the queue rather than the size of the
 * page; the pipeline case checks every one of the five against the rows that table actually holds
 * in that stage, as one card walks past all of them.
 *
 * Everything else is earned through the routes: registration, the account verdict, the two
 * uploads, the submit, the approval, the card's creation and each step of its pipeline, one real
 * request per step. As in the rest of the suite, `resetTestData`
 * truncates before every test, so each test seeds the administrator it asserts with.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to add the system up against "${name}".`);
  }
});

type Breakdown = { total: number; byStatus: Record<string, number> };
type Programme = { byValue: Record<string, number>; unrecorded: number };
type Body = {
  accounts: Breakdown;
  applications: Breakdown;
  idRecords: Breakdown;
  programme: { grades: Programme; tracks: Programme };
  students: { total: number };
};

async function statistics(token: string): Promise<Body> {
  const response = await request(app)
    .get(`${API}/dashboard/statistics`)
    .set('Authorization', `Bearer ${token}`);

  expect(response.status).toBe(200);
  return response.body as Body;
}

async function countRows(table: string, where: Record<string, unknown> = {}): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

/**
 * A roster row the way the registrar's office makes one: typed in from the class list, with no
 * login and no account behind it. Registration writes all three rows or none, so the only honest
 * way to have this state is to write it - the same fixture the roster-list suite uses.
 */
async function typedInStudent(seed: number, course: string | null): Promise<string> {
  const [row] = await testKnex('students')
    .insert({
      student_number: uniqueStudentNumber(seed),
      first_name: 'Cedric',
      last_name: 'Villamor',
      course,
    })
    .returning('id');

  return String(row?.id);
}

/** Everything up to the submit, with the account verified and both documents on disk. */
async function submittedApplicationOf(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
  await verifyStudent(app, adminToken, student.studentId);
  await submitApplication(app, student.token, draft.id);

  return draft.id;
}

/** All of the above, plus the office's yes. */
async function approvedApplicationOf(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  const applicationId = await submittedApplicationOf(student, adminToken);

  const decided = await request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'approve' });

  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }
  return applicationId;
}

describe('the statistics on an empty system', () => {
  it('answers every status at zero, with empty programme circles', async () => {
    const admin = await seedAdmin(app);

    const body = await statistics(admin.token);

    expect(body.accounts.total).toBe(0);
    expect(body.applications.total).toBe(0);
    expect(body.idRecords.total).toBe(0);
    expect(body.students).toEqual({ total: 0 });
    expect(body.programme.grades).toEqual({ byValue: { '11': 0, '12': 0 }, unrecorded: 0 });
    expect(body.programme.tracks).toEqual({
      byValue: { 'Academic Track': 0, 'TechPro Track': 0 },
      unrecorded: 0,
    });
    expect(Object.keys(body.accounts.byStatus).sort()).toEqual(
      [...STUDENT_ACCOUNT_STATUSES].sort(),
    );
    expect(Object.keys(body.applications.byStatus).sort()).toEqual(
      [...APPLICATION_STATUSES].sort(),
    );
    expect(Object.keys(body.idRecords.byStatus).sort()).toEqual([...ID_RECORD_STATUSES].sort());
    for (const breakdown of [body.accounts, body.applications, body.idRecords]) {
      for (const count of Object.values(breakdown.byStatus)) expect(count).toBe(0);
    }
  });

  it('is the office’s read: a student is refused and an anonymous caller is refused', async () => {
    const admin = await seedAdmin(app);
    const student = await registerStudent(app, { seed: 1 });

    expect(
      (
        await request(app)
          .get(`${API}/dashboard/statistics`)
          .set('Authorization', `Bearer ${student.token}`)
      ).status,
    ).toBe(403);
    expect((await request(app).get(`${API}/dashboard/statistics`)).status).toBe(401);
    expect(
      (
        await request(app)
          .get(`${API}/dashboard/statistics`)
          .set('Authorization', `Bearer ${admin.token}`)
      ).status,
    ).toBe(200);
  });
});

describe('the counts follow the write paths', () => {
  it('counts registrations, the office’s verdicts and the programme buckets', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 2 });
    const rosa = await registerStudent(app, { seed: 3 });

    // A programme is what the student answered on their own request, so the row typed in from the
    // class list - which filed nothing - belongs to the roster count and to neither circle.
    await typedInStudent(20, 'BS Computer Engineering');
    await openDraft(app, juan.token, { track: 'Academic Track' });
    await openDraft(app, rosa.token, { track: 'TechPro Track' });

    let body = await statistics(admin.token);
    expect(body.accounts).toMatchObject({ total: 2, byStatus: { pending: 2, verified: 0 } });
    expect(body.students).toEqual({ total: 3 });
    // Neither draft recorded a grade, so both students are the footnote's to name, not a wedge's.
    expect(body.programme.grades).toEqual({ byValue: { '11': 0, '12': 0 }, unrecorded: 2 });
    expect(body.programme.tracks).toEqual({
      byValue: { 'Academic Track': 1, 'TechPro Track': 1 },
      unrecorded: 0,
    });

    await verifyStudent(app, admin.token, juan.studentId);
    body = await statistics(admin.token);
    expect(body.accounts).toMatchObject({ total: 2, byStatus: { pending: 1, verified: 1 } });
    expect(body.accounts.total).toBe(await countRows('student_accounts'));
  });

  it('walks the whole card pipeline and agrees with the tables it counts', async () => {
    const admin = await seedAdmin(app);
    const student = await registerStudent(app, { seed: 4 });
    const applicationId = await approvedApplicationOf(student, admin.token);

    let body = await statistics(admin.token);
    expect(body.applications.byStatus.approved).toBe(1);
    expect(body.idRecords.total).toBe(0);

    const created = await request(app)
      .post(`${API}/id-records`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ applicationId });
    expect(created.status).toBe(200);
    const recordId = created.body.record.id as string;

    body = await statistics(admin.token);
    expect(body.idRecords.byStatus.pending_print).toBe(1);
    expect(body.applications.byStatus).toMatchObject({ approved: 0, for_printing: 1 });

    // One real request per stage, rather than `advanceCard`: that helper replays every step from
    // the start, and a replayed print is refused once the card has been released.
    const step = async (path: string, send: Record<string, unknown> = {}) => {
      const response = await request(app)
        .post(`${API}/id-records/${recordId}/${path}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send(send);
      expect(response.status).toBe(200);
      return statistics(admin.token);
    };

    body = await step('print', { result: 'printed_ok' });
    expect(body.idRecords.byStatus).toMatchObject({ pending_print: 0, printed: 1 });

    body = await step('ready-for-release');
    expect(body.idRecords.byStatus).toMatchObject({ printed: 0, ready_for_release: 1 });
    expect(body.applications.byStatus.ready_for_release).toBe(1);

    body = await step('release');
    expect(body.idRecords.byStatus).toMatchObject({ ready_for_release: 0, released: 1 });
    expect(body.applications.byStatus.released).toBe(1);

    body = await step('deactivate');
    expect(body.idRecords.byStatus).toMatchObject({ released: 0, deactivated: 1 });
    // The withdrawal is a fact about the card; the application keeps the release it earned.
    expect(body.applications.byStatus.released).toBe(1);

    // And the same is true of the circles: the request that earned the card is still the student's
    // newest, so nothing about the card's journey moves them out of their grade or their track.
    expect(body.programme.grades).toEqual({ byValue: { '11': 0, '12': 1 }, unrecorded: 0 });
    expect(body.programme.tracks).toEqual({
      byValue: { 'Academic Track': 0, 'TechPro Track': 1 },
      unrecorded: 0,
    });

    // The four totals are the four tables, counted a second way. A GROUP BY that dropped or
    // double-counted a row would disagree with one of these.
    expect(body.accounts.total).toBe(await countRows('student_accounts'));
    expect(body.applications.total).toBe(await countRows('id_applications'));
    expect(body.idRecords.total).toBe(await countRows('id_records'));
    const liveStudents = await testKnex('students')
      .whereNull('deleted_at')
      .count('* as n')
      .first<{ n: string }>();
    expect(body.students.total).toBe(Number(liveStudents?.n ?? 0));
  });
});

describe('the roster count and the circles drawn from it', () => {
  it('counts the typed-in student on the roster and in no wedge', async () => {
    const admin = await seedAdmin(app);
    await typedInStudent(6, 'BS Computer Engineering');

    // The self-registered row answers the programme questions on its request; the registrar's own
    // course column says nothing to the circles, which read what the student filed.
    const student = await registerStudent(app, { seed: 5 });
    await openDraft(app, student.token, COMPLETE_INFORMATION);

    const body = await statistics(admin.token);

    // Three numbers, three different questions: a roster of two, one sign-up, one student who said
    // what grade they are in.
    expect(body.students).toEqual({ total: 2 });
    expect(body.accounts.total).toBe(1);
    expect(body.programme.grades).toEqual({ byValue: { '11': 0, '12': 1 }, unrecorded: 0 });
    expect(body.programme.tracks).toEqual({
      byValue: { 'Academic Track': 0, 'TechPro Track': 1 },
      unrecorded: 0,
    });
  });

  it('counts a student once, from the request they filed last', async () => {
    const admin = await seedAdmin(app);
    const student = await registerStudent(app, { seed: 11 });

    // A Grade 11 request sent to the office, then a fresh one for the year they moved up to. Both
    // rows are live, so a read that grouped the table by row rather than by student would say two
    // students on the strength of one.
    const first = await openDraft(app, student.token, {
      ...COMPLETE_INFORMATION,
      grade: '11',
      track: 'Academic Track',
      cluster: 'Field Experience',
    });
    await upload(app, student.token, first.id, 'photo', jpegBuffer(220, 280));
    await upload(app, student.token, first.id, 'signature', pngBuffer(260, 90));
    await verifyStudent(app, admin.token, student.studentId);
    await submitApplication(app, student.token, first.id);
    await openDraft(app, student.token, COMPLETE_INFORMATION);

    const body = await statistics(admin.token);

    expect(body.applications.total).toBe(2);
    expect(body.students).toEqual({ total: 1 });
    expect(body.programme.grades).toEqual({ byValue: { '11': 0, '12': 1 }, unrecorded: 0 });
    expect(body.programme.tracks).toEqual({
      byValue: { 'Academic Track': 0, 'TechPro Track': 1 },
      unrecorded: 0,
    });
  });

  it('leaves a withdrawn roster row out of the count and out of the circles', async () => {
    const admin = await seedAdmin(app);
    const kept = await registerStudent(app, { seed: 7 });
    await openDraft(app, kept.token, COMPLETE_INFORMATION);
    // Withdrawn *and* carded: were the row still read, its own programme would show as its wedge
    // rather than the circle holding one student less.
    const gone = await registerStudent(app, { seed: 10 });
    await openDraft(app, gone.token, {
      ...COMPLETE_INFORMATION,
      grade: '11',
      track: 'Academic Track',
      cluster: 'Field Experience',
    });
    await typedInStudent(9, 'BS Information Technology');

    // No implemented route writes `students.deleted_at`; the withdrawal is supplied here the
    // same way the roster-list suite supplies it.
    await testKnex('students').where({ id: gone.studentId }).update({ deleted_at: new Date() });

    const body = await statistics(admin.token);
    expect(body.students).toEqual({ total: 2 });
    expect(body.programme.grades).toEqual({ byValue: { '11': 0, '12': 1 }, unrecorded: 0 });
    expect(body.programme.tracks).toEqual({
      byValue: { 'Academic Track': 0, 'TechPro Track': 1 },
      unrecorded: 0,
    });
  });
});

type Badges = {
  accounts: number;
  applications: number;
  printing: number;
  tagging: number;
  release: number;
};

/** The rail's five counters, read the way the menu reads them. */
async function badges(token: string): Promise<Badges> {
  const response = await request(app)
    .get(`${API}/dashboard/badges`)
    .set('Authorization', `Bearer ${token}`);

  expect(response.status).toBe(200);
  return response.body as Badges;
}

describe('the counters the administrator’s rail wears', () => {
  it('answers the five keys the menu renders, and answers them for the office alone', async () => {
    const admin = await seedAdmin(app);
    const student = await registerStudent(app, { seed: 41 });

    expect(Object.keys(await badges(admin.token))).toEqual([
      'accounts',
      'applications',
      'printing',
      'tagging',
      'release',
    ]);
    expect(
      (
        await request(app)
          .get(`${API}/dashboard/badges`)
          .set('Authorization', `Bearer ${student.token}`)
      ).status,
    ).toBe(403);
    expect((await request(app).get(`${API}/dashboard/badges`)).status).toBe(401);
  });

  it('follows one card along the four desks that wear a counter', async () => {
    const admin = await seedAdmin(app);
    const student = await registerStudent(app, { seed: 42 });

    // Signed up and not yet believed: an account is the only queue the office is behind on.
    expect(await badges(admin.token)).toEqual({
      accounts: 1,
      applications: 0,
      printing: 0,
      tagging: 0,
      release: 0,
    });

    await verifyStudent(app, admin.token, student.studentId);
    expect((await badges(admin.token)).accounts).toBe(
      await countRows('student_accounts', { status: 'pending' }),
    );

    const applicationId = await submittedApplicationOf(student, admin.token);
    expect((await badges(admin.token)).applications).toBe(
      await countRows('id_applications', { status: 'submitted' }),
    );

    const decided = await request(app)
      .post(`${API}/applications/${applicationId}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'approve' });
    expect(decided.status).toBe(200);

    const created = await request(app)
      .post(`${API}/id-records`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ applicationId });
    expect(created.status).toBe(200);
    const recordId = created.body.record.id as string;

    // The desk still owes this request paper, whether the card is cut or not; both stages of that
    // one fact are the same number, and neither of them is the RFID counter.
    const print = async () => {
      const response = await request(app)
        .post(`${API}/id-records/${recordId}/print`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ result: 'printed_ok' });
      expect(response.status).toBe(200);
      return badges(admin.token);
    };
    const setStage = async (path: string) => {
      const response = await request(app)
        .post(`${API}/id-records/${recordId}/${path}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({});
      expect(response.status).toBe(200);
      return badges(admin.token);
    };

    const printed = await print();
    expect(printed).toEqual({
      accounts: 0,
      applications: 0,
      printing: 0,
      tagging: 1,
      release: 0,
    });
    // No assignment exists anywhere in this database, so the register's `not exists` says the card
    // is untagged - and an empty register must not read as a queue with nothing in it.
    expect(printed.tagging).toBe(await countRows('id_records', { status: 'printed' }));

    const ready = await setStage('ready-for-release');
    expect(ready.tagging).toBe(0);
    expect(ready.release).toBe(await countRows('id_records', { status: 'ready_for_release' }));

    const handedOver = await setStage('release');
    expect(handedOver).toEqual({
      accounts: 0,
      applications: 0,
      printing: 0,
      tagging: 0,
      release: 0,
    });
  });

  it('counts the whole queue rather than the one row it asked for', async () => {
    const admin = await seedAdmin(app);
    const first = await registerStudent(app, { seed: 43 });
    const second = await registerStudent(app, { seed: 44 });

    const ids = [
      await submittedApplicationOf(first, admin.token),
      await submittedApplicationOf(second, admin.token),
    ];

    // Both accounts were verified on the way to the submit, so the only two rows in the system
    // waiting on the office are these two - counted from a read that asked for a single row.
    const queued = await badges(admin.token);
    expect(queued).toMatchObject({ accounts: 0, applications: 2, printing: 0 });
    expect(queued.applications).toBe(await countRows('id_applications', { status: 'submitted' }));

    for (const applicationId of ids) {
      const decided = await request(app)
        .post(`${API}/applications/${applicationId}/decision`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ decision: 'approve' });
      expect(decided.status).toBe(200);
    }

    const after = await badges(admin.token);
    expect(after.applications).toBe(0);
    expect(after.printing).toBe(2);
    expect(after.printing).toBe(await countRows('id_applications', { status: 'approved' }));
  });
});
