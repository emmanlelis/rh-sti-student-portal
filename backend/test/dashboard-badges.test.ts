import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { hashPassword } from '../src/modules/auth/password.js';
import type { Actor } from '../src/http/request-context.js';
import type { DashboardCounts, DashboardRepository } from '../src/modules/dashboard/repository.js';
import {
  createDashboardService,
  type BadgeCounts,
  type DashboardQueuePorts,
} from '../src/modules/dashboard/service.js';
import {
  API,
  COMPLETE_INFORMATION,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  openDraft,
  people,
  verifyAccount,
} from './support/make-test-app.js';
import { uploadBoth } from './support/replacement-fixtures.js';

/**
 * The five numbers the administrator's menu wears.
 *
 * The claim under test is a narrow one, and it is the whole point of the design: a badge is the
 * `total` of the list the section shows, taken from that screen's own read, and not a second count
 * written beside it. So the service cases record what each queue was *asked* - one page, one row,
 * and the same status and RFID filters the screen passes - and the route cases then walk a real
 * card through the pipeline and watch exactly one number move at a time.
 *
 * The SQL behind those totals belongs to the screens' own suites. Duplicating it here would test a
 * third copy of a predicate, which is the thing this read exists to avoid.
 */

const { juan, maria, admin } = people;

const ADMIN_ACTOR: Actor = { userId: admin.id, role: 'admin', studentId: null };
const STUDENT_ACTOR: Actor = { userId: juan.id, role: 'student', studentId: juan.studentId };

/** What the statistics read answers when nobody is supposed to call it. */
const NEVER_COUNTED: DashboardCounts = {
  accounts: [],
  applications: [],
  idRecords: [],
  studentsByGrade: [],
  studentsByTrack: [],
  studentsTotal: 0,
};

/**
 * One string per read, carrying the filters it was handed.
 *
 * Page size is in there because `perPage: 1` is the mechanism, and status, `rfid` and
 * `accountStatus` are in there because those are the predicates: a badge that quietly widened to
 * `verified` accounts, or dropped the `untagged` question, would be a number nobody can reconcile
 * with the screen below it.
 */
function note(asks: string[], path: string, query: Record<string, unknown>): void {
  const part = (key: string) => String(query[key] ?? '-');
  asks.push(
    `${path}|page=${part('page')}|perPage=${part('perPage')}|status=${part('status')}|rfid=${part('rfid')}|account=${part('accountStatus')}`,
  );
}

/** The three queue owners, each answering with the total named for it. */
function spyQueues(asks: string[], totals: BadgeCounts): DashboardQueuePorts {
  return {
    students: {
      list: async (query) => {
        note(asks, 'accounts', query);
        return { items: [], page: 1, perPage: 1, total: totals.accounts, totalPages: 1 };
      },
    },
    review: {
      queue: async (query) => {
        note(asks, 'applications', query);
        return { items: [], page: 1, perPage: 1, total: totals.applications, totalPages: 1 };
      },
    },
    idRecords: {
      waitingToPrint: async (query) => {
        note(asks, 'printing', query);
        return { items: [], page: 1, perPage: 1, total: totals.printing, totalPages: 1 };
      },
      queue: async (query) => {
        note(asks, 'cards', query);
        // The same read asked twice, and the badge is decided by the filter that distinguishes them.
        const total = query.status === 'printed' ? totals.tagging : totals.release;
        return { items: [], page: 1, perPage: 1, total, totalPages: 1 };
      },
    },
  };
}

const FIVE: BadgeCounts = { accounts: 3, applications: 5, printing: 2, tagging: 4, release: 1 };

const FIVE_ASKS = [
  'accounts|page=1|perPage=1|status=-|rfid=-|account=pending',
  'applications|page=1|perPage=1|status=-|rfid=-|account=-',
  'printing|page=1|perPage=1|status=-|rfid=-|account=-',
  'cards|page=1|perPage=1|status=printed|rfid=untagged|account=-',
  'cards|page=1|perPage=1|status=ready_for_release|rfid=-|account=-',
].sort();

/** A repository that records that it was not the one asked. */
function tilesRepository(asks: string[]): DashboardRepository {
  return {
    counts: async () => {
      asks.push('statistics');
      return NEVER_COUNTED;
    },
  };
}

describe('the badges service', () => {
  it('asks the five screens for their total, one row each, and reads no tiles', async () => {
    const asks: string[] = [];
    const service = createDashboardService({
      repository: tilesRepository(asks),
      queues: spyQueues(asks, FIVE),
    });

    expect(await service.badges(ADMIN_ACTOR)).toEqual(FIVE);
    expect(asks.sort()).toEqual(FIVE_ASKS);
  });

  it('refuses a student before any queue is asked how full it is', async () => {
    const asks: string[] = [];
    const service = createDashboardService({
      repository: tilesRepository(asks),
      queues: spyQueues(asks, FIVE),
    });

    await expect(service.badges(STUDENT_ACTOR)).rejects.toMatchObject({ status: 403 });
    expect(asks).toEqual([]);
  });
});

let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  app = makeTestApp(storedHash).app;
});

const adminToken = () => bearerToken(app, admin.email);

function badges(token: string) {
  return request(app).get(`${API}/dashboard/badges`).set('Authorization', `Bearer ${token}`);
}

/** The five numbers, as the office would read them off the menu. */
async function waiting(): Promise<Record<string, number>> {
  const response = await badges(await adminToken());
  expect(response.status).toBe(200);
  return response.body;
}

/** A draft filled, photographed, signed and submitted: the paperwork the review queue counts. */
async function submittedApplication(email: string): Promise<string> {
  const draft = await openDraft(app, email, COMPLETE_INFORMATION);
  await uploadBoth(app, email, draft.id);
  expect(
    (
      await request(app)
        .post(`${API}/applications/${draft.id}/submit`)
        .set('Authorization', `Bearer ${await bearerToken(app, email)}`)
    ).status,
  ).toBe(200);
  return draft.id;
}

/** The submission, given the office's approval: the state a first-issue card is cut from. */
async function approvedApplication(email: string): Promise<string> {
  const applicationId = await submittedApplication(email);
  expect(
    (
      await request(app)
        .post(`${API}/applications/${applicationId}/decision`)
        .set('Authorization', `Bearer ${await adminToken()}`)
        .send({ decision: 'approve' })
    ).status,
  ).toBe(200);
  return applicationId;
}

async function cutCard(applicationId: string): Promise<string> {
  const response = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send({ applicationId });
  expect(response.status).toBe(200);
  return response.body.record.id as string;
}

/** Distinct plastic per call, so one test's registration never collides with another's. */
let uidSeed = 0;

/**
 * Register a credential and put it on the student, through the two routes that do it.
 *
 * The shelf's number depends on the register, so the fixture that moves it is the register's own
 * write path rather than a row placed by hand.
 */
async function tagStudent(studentNumber: string): Promise<void> {
  uidSeed += 1;
  const uid = `04B7${uidSeed.toString(16).padStart(4, '0').toUpperCase()}`;
  expect(
    (
      await request(app)
        .post(`${API}/rfid-cards`)
        .set('Authorization', `Bearer ${await adminToken()}`)
        .send({ uid })
    ).status,
  ).toBe(201);
  expect(
    (
      await request(app)
        .post(`${API}/rfid-assignments`)
        .set('Authorization', `Bearer ${await adminToken()}`)
        .send({ studentNumber, uid })
    ).status,
  ).toBe(201);
}

async function step(recordId: string, path: string, send?: Record<string, unknown>): Promise<void> {
  const call = request(app)
    .post(`${API}/id-records/${recordId}/${path}`)
    .set('Authorization', `Bearer ${await adminToken()}`);
  expect((send ? await call.send(send) : await call).status).toBe(200);
}

describe('GET /dashboard/badges', () => {
  it('is the office’s read: a student is refused, an anonymous caller is refused', async () => {
    expect((await badges(await bearerToken(app, juan.email))).status).toBe(403);
    expect((await badges('not-a-token')).status).toBe(401);
    expect((await badges(await adminToken())).status).toBe(200);
  });

  it('answers 503 while the dependencies are not ready', async () => {
    expect((await request(createApp(null)).get(`${API}/dashboard/badges`)).status).toBe(503);
  });

  it('counts the two accounts waiting on the bare fixture, and nothing else', async () => {
    expect(await waiting()).toEqual({
      accounts: 2,
      applications: 0,
      printing: 0,
      tagging: 0,
      release: 0,
    });
  });

  it('counts the whole queue rather than the one row it asked for', async () => {
    await verifyAccount(app, juan.studentId);
    await verifyAccount(app, maria.studentId);
    const juanApplication = await submittedApplication(juan.email);
    const mariaApplication = await submittedApplication(maria.email);

    // Each read is a page of one row, and the badge is still both applications, because `total` is
    // counted on the filtered base rather than from the rows that came back.
    expect(await waiting()).toMatchObject({ accounts: 0, applications: 2, printing: 0 });

    // And the same for the desk below it: approving both moves two requests into the print queue.
    for (const applicationId of [juanApplication, mariaApplication]) {
      expect(
        (
          await request(app)
            .post(`${API}/applications/${applicationId}/decision`)
            .set('Authorization', `Bearer ${await adminToken()}`)
            .send({ decision: 'approve' })
        ).status,
      ).toBe(200);
    }
    expect(await waiting()).toMatchObject({ applications: 0, printing: 2 });
  });

  it('moves one number at a time as one card walks the pipeline', async () => {
    await verifyAccount(app, juan.studentId);
    expect(await waiting()).toMatchObject({ accounts: 1 });

    const applicationId = await approvedApplication(juan.email);
    expect(await waiting()).toMatchObject({ applications: 0, printing: 1 });

    const card = await cutCard(applicationId);
    expect(await waiting()).toMatchObject({ printing: 1, tagging: 0 });

    await step(card, 'print', { result: 'printed_ok' });
    expect(await waiting()).toMatchObject({ printing: 0, tagging: 1 });

    // The credential is on the student, not the card row, and the shelf asks about the person.
    await tagStudent(juan.number);
    expect(await waiting()).toMatchObject({ tagging: 0, release: 0 });

    await step(card, 'ready-for-release');
    expect(await waiting()).toMatchObject({ tagging: 0, release: 1 });

    await step(card, 'release');
    expect(await waiting()).toMatchObject({ release: 0 });
  });

  it('keeps counting a ready card that was never tagged, because readiness is not the register’s', async () => {
    await verifyAccount(app, maria.studentId);
    const card = await cutCard(await approvedApplication(maria.email));
    await step(card, 'print', { result: 'printed_ok' });
    await step(card, 'ready-for-release');

    expect(await waiting()).toMatchObject({ tagging: 0, release: 1 });
  });

  it('answers the menu in the five keys the rail renders', async () => {
    const response = await badges(await adminToken());
    expect(response.status).toBe(200);
    expect(Object.keys(response.body)).toEqual([
      'accounts',
      'applications',
      'printing',
      'tagging',
      'release',
    ]);
    for (const value of Object.values(response.body as Record<string, unknown>)) {
      expect(typeof value).toBe('number');
    }
  });
});
