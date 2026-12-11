import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { APPLICATION_STATUSES, ID_RECORD_STATUSES, STUDENT_ACCOUNT_STATUSES } from '@rh-sti/shared';

import { createApp } from '../src/app.js';
import { hashPassword } from '../src/modules/auth/password.js';
import type { DashboardCounts, DashboardRepository } from '../src/modules/dashboard/repository.js';
import {
  createDashboardService,
  type DashboardQueuePorts,
} from '../src/modules/dashboard/service.js';
import type { Actor } from '../src/http/request-context.js';
import {
  API,
  COMPLETE_INFORMATION,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  openDraft,
  people,
  studentIdOf,
  verifyAccount,
  type TestApp,
} from './support/make-test-app.js';
import { uploadBoth } from './support/replacement-fixtures.js';

/**
 * The dashboard statistics: the one read that adds the whole system up.
 *
 * Two layers are tested here. The service is tested against a repository stub holding exactly the
 * grouped rows a query would answer with, because the promises under test - every vocabulary key
 * present even at zero, totals that are the sums of the groups, the role refusal - are about what
 * the service does with those rows and nothing else. The assembled route is then tested on the
 * fakes, where the counts have to follow the real write paths: a verification through the account
 * route, a submission through the student's submit, a card through issuance, print, readiness,
 * release and deactivation. The SQL itself - the GROUP BY reads and the one repeatable-read
 * snapshot they share - belongs to the integration suite.
 */

const { juan, maria, admin } = people;

const ADMIN_ACTOR: Actor = { userId: admin.id, role: 'admin', studentId: null };
const STUDENT_ACTOR: Actor = { userId: juan.id, role: 'student', studentId: juan.studentId };

/** A repository answering with exactly the rows given, the way four grouped reads would. */
function stubRepository(counts: DashboardCounts): DashboardRepository {
  return { counts: async () => counts };
}

/**
 * The queue ports, empty.
 *
 * These cases are about the grouped tiles, and the service refuses a student before it reaches any
 * of these reads, so an answering-with-nothing stub keeps the statistics story free of the badges
 * one. `dashboard-badges.test.ts` is where the five queues are put under test.
 */
const NO_QUEUES: DashboardQueuePorts = {
  students: {
    list: async () => ({ items: [], page: 1, perPage: 1, total: 0, totalPages: 0 }),
  },
  review: { queue: async () => ({ items: [], page: 1, perPage: 1, total: 0, totalPages: 0 }) },
  idRecords: {
    queue: async () => ({ items: [], page: 1, perPage: 1, total: 0, totalPages: 0 }),
    waitingToPrint: async () => ({ items: [], page: 1, perPage: 1, total: 0, totalPages: 0 }),
  },
};

const EMPTY_COUNTS: DashboardCounts = {
  accounts: [],
  applications: [],
  idRecords: [],
  studentsByGrade: [],
  studentsByTrack: [],
  studentsTotal: 0,
};

describe('the statistics service', () => {
  it('answers every status at zero when the system is empty', async () => {
    const service = createDashboardService({
      repository: stubRepository(EMPTY_COUNTS),
      queues: NO_QUEUES,
    });

    const statistics = await service.statistics(ADMIN_ACTOR);

    expect(statistics.accounts.total).toBe(0);
    expect(statistics.applications.total).toBe(0);
    expect(statistics.idRecords.total).toBe(0);
    expect(statistics.students).toEqual({ total: 0 });
    // Both pies always have both buckets, so a school with no paperwork draws an empty circle
    // rather than a legend with one slice missing.
    expect(statistics.programme.grades).toEqual({ byValue: { '11': 0, '12': 0 }, unrecorded: 0 });
    expect(statistics.programme.tracks).toEqual({
      byValue: { 'Academic Track': 0, 'TechPro Track': 0 },
      unrecorded: 0,
    });
    for (const status of STUDENT_ACCOUNT_STATUSES) {
      expect(statistics.accounts.byStatus[status]).toBe(0);
    }
    for (const status of APPLICATION_STATUSES) {
      expect(statistics.applications.byStatus[status]).toBe(0);
    }
    for (const status of ID_RECORD_STATUSES) {
      expect(statistics.idRecords.byStatus[status]).toBe(0);
    }
  });

  it('zero-fills the missing statuses and totals the groups it was given', async () => {
    const service = createDashboardService({
      repository: stubRepository({
        accounts: [
          { status: 'pending', count: 3 },
          { status: 'verified', count: 5 },
        ],
        applications: [{ status: 'submitted', count: 2 }],
        idRecords: [
          { status: 'released', count: 4 },
          { status: 'deactivated', count: 1 },
        ],
        studentsByGrade: [
          { value: '11', count: 4 },
          { value: '12', count: 2 },
          // The wording the column held before Grade became a bare number, and the blank the desk
          // never asked about. Neither is a grade, so neither may be drawn as one.
          { value: 'Grade 11', count: 1 },
          { value: null, count: 3 },
        ],
        studentsByTrack: [{ value: 'Academic Track', count: 5 }],
        studentsTotal: 12,
      }),
      queues: NO_QUEUES,
    });

    const statistics = await service.statistics(ADMIN_ACTOR);

    expect(statistics.accounts.total).toBe(8);
    expect(statistics.accounts.byStatus).toMatchObject({
      pending: 3,
      verified: 5,
      rejected: 0,
      disabled: 0,
    });
    expect(statistics.applications.total).toBe(2);
    expect(statistics.applications.byStatus.submitted).toBe(2);
    expect(statistics.applications.byStatus.draft).toBe(0);
    expect(statistics.idRecords.total).toBe(5);
    expect(statistics.idRecords.byStatus.released).toBe(4);
    expect(statistics.idRecords.byStatus.pending_print).toBe(0);
    // Six students the pies can place, four it cannot, and the answer says which is which.
    expect(statistics.programme.grades).toEqual({
      byValue: { '11': 4, '12': 2 },
      unrecorded: 4,
    });
    expect(statistics.programme.tracks).toEqual({
      byValue: { 'Academic Track': 5, 'TechPro Track': 0 },
      unrecorded: 0,
    });
    // The roster is its own count, not the buckets' sum: 6 + 4 students have filed paperwork and
    // the school has 12, and the difference is the students who never opened a request.
    expect(statistics.students).toEqual({ total: 12 });
  });

  it('refuses a student before it reads anything', async () => {
    let read = false;
    const service = createDashboardService({
      repository: {
        counts: async () => {
          read = true;
          return EMPTY_COUNTS;
        },
      },
      queues: NO_QUEUES,
    });

    await expect(service.statistics(STUDENT_ACTOR)).rejects.toMatchObject({ status: 403 });
    expect(read).toBe(false);
  });
});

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

const tokenFor = (email: string) => bearerToken(app, email);
const adminToken = () => tokenFor(admin.email);

function statistics(token: string) {
  return request(app).get(`${API}/dashboard/statistics`).set('Authorization', `Bearer ${token}`);
}

/** Draft, upload, verify, submit, approve - the state a first-issue card is cut from. */
async function approvedApplication(email = juan.email): Promise<string> {
  const draft = await openDraft(app, email, COMPLETE_INFORMATION);
  await uploadBoth(app, email, draft.id);
  await verifyAccount(app, studentIdOf(email));
  expect(
    (
      await request(app)
        .post(`${API}/applications/${draft.id}/submit`)
        .set('Authorization', `Bearer ${await tokenFor(email)}`)
    ).status,
  ).toBe(200);
  expect(
    (
      await request(app)
        .post(`${API}/applications/${draft.id}/decision`)
        .set('Authorization', `Bearer ${await adminToken()}`)
        .send({ decision: 'approve' })
    ).status,
  ).toBe(200);
  return draft.id;
}

describe('GET /dashboard/statistics', () => {
  it('is the office’s read: a student is refused and an anonymous caller is refused', async () => {
    expect((await statistics(await tokenFor(juan.email))).status).toBe(403);
    expect((await statistics('not-a-token')).status).toBe(401);
    expect((await statistics(await adminToken())).status).toBe(200);
  });

  it('adds up the fixture as it stands: two pending accounts, two students, nothing else', async () => {
    const response = await statistics(await adminToken());

    expect(response.status).toBe(200);
    expect(response.body.accounts).toMatchObject({
      total: 2,
      byStatus: { pending: 2, verified: 0, rejected: 0, disabled: 0 },
    });
    expect(response.body.applications.total).toBe(0);
    expect(response.body.idRecords.total).toBe(0);
    expect(response.body.students).toEqual({ total: 2 });
    // Two students on the roster, neither of whom has opened a request: the pies have nothing to
    // place, which is a different answer from two students with no grade recorded.
    expect(response.body.programme.grades).toEqual({
      byValue: { '11': 0, '12': 0 },
      unrecorded: 0,
    });
    // The exhaustive keys are the contract the tiles render against.
    expect(Object.keys(response.body.applications.byStatus).sort()).toEqual(
      [...APPLICATION_STATUSES].sort(),
    );
    expect(Object.keys(response.body.idRecords.byStatus).sort()).toEqual(
      [...ID_RECORD_STATUSES].sort(),
    );
  });

  it('follows the write paths: verification, submission, approval and the whole card pipeline', async () => {
    await verifyAccount(app, juan.studentId);
    let body = (await statistics(await adminToken())).body;
    expect(body.accounts.byStatus).toMatchObject({ pending: 1, verified: 1 });

    const draft = await openDraft(app, juan.email, COMPLETE_INFORMATION);
    await uploadBoth(app, juan.email, draft.id);
    expect(
      (
        await request(app)
          .post(`${API}/applications/${draft.id}/submit`)
          .set('Authorization', `Bearer ${await tokenFor(juan.email)}`)
      ).status,
    ).toBe(200);
    body = (await statistics(await adminToken())).body;
    expect(body.applications.byStatus.submitted).toBe(1);

    expect(
      (
        await request(app)
          .post(`${API}/applications/${draft.id}/decision`)
          .set('Authorization', `Bearer ${await adminToken()}`)
          .send({ decision: 'approve' })
      ).status,
    ).toBe(200);
    body = (await statistics(await adminToken())).body;
    expect(body.applications.byStatus).toMatchObject({ submitted: 0, approved: 1 });

    const created = await request(app)
      .post(`${API}/id-records`)
      .set('Authorization', `Bearer ${await adminToken()}`)
      .send({ applicationId: draft.id });
    expect(created.status).toBe(200);
    const recordId = created.body.record.id as string;
    body = (await statistics(await adminToken())).body;
    expect(body.idRecords.byStatus.pending_print).toBe(1);
    // Cutting the card is what moves the application off `approved`.
    expect(body.applications.byStatus).toMatchObject({ approved: 0, for_printing: 1 });

    const step = async (path: string, send?: Record<string, unknown>) => {
      const call = request(app)
        .post(`${API}/id-records/${recordId}/${path}`)
        .set('Authorization', `Bearer ${await adminToken()}`);
      expect((send ? await call.send(send) : await call).status).toBe(200);
      return (await statistics(await adminToken())).body;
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
    expect(body.idRecords.total).toBe(1);
    // The withdrawal is a fact about the card; the application keeps the release it earned.
    expect(body.applications.byStatus.released).toBe(1);
  });

  it('counts a second student’s card beside the first, per status rather than per student', async () => {
    const juanApplication = await approvedApplication();
    const mariaApplication = await approvedApplication(maria.email);
    for (const applicationId of [juanApplication, mariaApplication]) {
      expect(
        (
          await request(app)
            .post(`${API}/id-records`)
            .set('Authorization', `Bearer ${await adminToken()}`)
            .send({ applicationId })
        ).status,
      ).toBe(200);
    }

    const body = (await statistics(await adminToken())).body;
    expect(body.idRecords).toMatchObject({ total: 2, byStatus: { pending_print: 2 } });
    expect(body.accounts.byStatus.verified).toBe(2);
    expect(body.applications.byStatus.for_printing).toBe(2);
  });

  it('leaves a withdrawn student out of the roster but keeps the account they registered', async () => {
    // No implemented route writes `students.deleted_at`; the withdrawal hook is the fake's, the
    // same hand-supplied fact the card suite names where it uses it.
    fixture.auth.deleteStudent(maria.studentId);

    const body = (await statistics(await adminToken())).body;
    expect(body.students).toEqual({ total: 1 });
    // The account row survives the roster withdrawal - only a hard delete removes it - so the
    // account counts still describe both sign-ups.
    expect(body.accounts.total).toBe(2);
  });

  it('counts a student once, from the request they filed last', async () => {
    const eleventh = await openDraft(app, juan.email, {
      ...COMPLETE_INFORMATION,
      grade: '11',
      track: 'Academic Track',
      cluster: 'Field Experience',
    });
    await uploadBoth(app, juan.email, eleventh.id);
    await verifyAccount(app, juan.studentId);
    expect(
      (
        await request(app)
          .post(`${API}/applications/${eleventh.id}/submit`)
          .set('Authorization', `Bearer ${await tokenFor(juan.email)}`)
      ).status,
    ).toBe(200);

    // The second request re-states the programme, which is what a replacement does. Counted per
    // request these two rows would be two Grade 12s waiting to be printed for one student.
    await openDraft(app, juan.email, COMPLETE_INFORMATION);
    await openDraft(app, maria.email, COMPLETE_INFORMATION);

    const body = (await statistics(await adminToken())).body;
    expect(body.programme.grades).toEqual({ byValue: { '11': 0, '12': 2 }, unrecorded: 0 });
    expect(body.programme.tracks).toEqual({
      byValue: { 'Academic Track': 0, 'TechPro Track': 2 },
      unrecorded: 0,
    });
    expect(body.students).toEqual({ total: 2 });
  });

  it('names the students whose newest request records no programme', async () => {
    // The draft is opened without the boxes, which is the state of paperwork the desk typed in
    // before the programme dropdowns existed.
    await openDraft(app, juan.email, COMPLETE_INFORMATION);
    await openDraft(app, maria.email);

    const body = (await statistics(await adminToken())).body;
    expect(body.programme.grades).toEqual({ byValue: { '11': 0, '12': 1 }, unrecorded: 1 });
    expect(body.programme.tracks).toEqual({
      byValue: { 'Academic Track': 0, 'TechPro Track': 1 },
      unrecorded: 1,
    });
    // The roster total is untouched by what the pie could not place.
    expect(body.students).toEqual({ total: 2 });
  });

  it('answers 503 while the dependencies are not ready', async () => {
    const response = await request(createApp(null)).get(`${API}/dashboard/statistics`);
    expect(response.status).toBe(503);
  });
});
