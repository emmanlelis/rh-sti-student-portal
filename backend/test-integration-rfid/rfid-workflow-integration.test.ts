import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import {
  API,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  verifyStudent,
  type RegisteredStudent,
} from '../test-integration/support/live-app.js';
import { createReleasedCardFixture } from '../test-integration/support/replacement-fixture.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';
import { exceptColumn, snapshotRow } from './support/rfid-db.js';

/**
 * Phase 5C - the RFID register's writers, executed by PostgreSQL.
 *
 * The G1 suites prove what the schema refuses; this one proves what the routes write. Every state
 * here is earned through the real surface - registration, assignment, replacement and the two
 * endings are the same calls the office makes, and the verified account comes from the account
 * route - because a row placed by UPDATE would be testing a state the write guards exist to make
 * unreachable. No fixture in this file inserts into either RFID table.
 *
 * The database accumulates, so every assertion is about a row this test created, by primary key or
 * by its own canonical UID - never about a count of the table. Identities come from `support/ids.ts`
 * for the same reason the rest of the project draws them there.
 *
 * What only this suite can answer, beyond the unit tests' outcome mapping: the named unique
 * constraint behind the registration replay, the born-live insert the write guard inspects, the
 * partial unique indexes holding one live row per student and per card, the predecessor that survives
 * a replacement with only its status and stamp moved, the loss that commits on both rows or neither,
 * and the switch that stops a live card while the credential it carries stays live underneath it.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

type Office = { id: string; email: string; token: string };

async function office(): Promise<Office> {
  return seedAdmin(app, await nextEmail('registrar'));
}

async function verifiedStudent(admin: Office): Promise<RegisteredStudent> {
  const student = await registerStudent(app, {
    email: await nextEmail('student'),
    studentNumber: await nextStudentNumber(),
  });
  await verifyStudent(app, admin.token, student.studentId);
  return student;
}

async function register(admin: Office, uid: string) {
  const response = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ uid });
  expect(response.status).toBe(201);
  return response.body.card as { id: string; uidDisplay: string };
}

/**
 * The write the counter makes: the number printed on the roster card, typed at the desk, and the
 * plastic named by its UID.
 */
async function assign(admin: Office, studentNumber: string, uid: string) {
  const response = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ studentNumber, uid });
  expect(response.status).toBe(201);
  return response.body as {
    assignment: { id: string; cardId: string };
    card: { id: string };
  };
}

/** Register, assign - the live credential every ending and replacement test starts from. */
async function liveCredential(admin: Office, student: RegisteredStudent) {
  const uid = nextUid();
  const card = await register(admin, uid);
  const { assignment } = await assign(admin, student.studentNumber, uid);
  return { uid, cardId: card.id, assignmentId: assignment.id };
}

async function postAsAdmin(admin: Office, path: string, body?: Record<string, unknown>) {
  const call = request(app).post(`${API}${path}`).set('Authorization', `Bearer ${admin.token}`);
  return body === undefined ? call.send() : call.send(body);
}

async function getAsAdmin(
  admin: Office,
  path: string,
  query: Record<string, string> = {},
): Promise<request.Response> {
  return request(app)
    .get(`${API}${path}`)
    .query(query)
    .set('Authorization', `Bearer ${admin.token}`);
}

function cardRow(cardId: string) {
  return testKnex('rfid_cards').where({ id: cardId }).first<Record<string, unknown>>();
}

function assignmentRow(assignmentId: string) {
  return testKnex('rfid_assignments').where({ id: assignmentId }).first<Record<string, unknown>>();
}

/** The number as the desk reads it: the whole UID in byte pairs, nothing withheld. */
function displayUid(uid: string): string {
  return (uid.match(/.{2}/gu) ?? []).join('-');
}

describe('registration against the named unique constraint', () => {
  it('writes a born-in-stock card attributed to the administrator, and shows its number whole', async () => {
    const admin = await office();
    const uid = nextUid();
    const spaced = `${uid.slice(0, 2)}:${uid.slice(2, 4)}:${uid.slice(4)}`.toLowerCase();

    const response = await request(app)
      .post(`${API}/rfid-cards`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ uid: `rfid-${spaced}` });

    expect(response.status).toBe(201);
    expect(JSON.stringify(response.body)).not.toContain(uid);
    expect(response.body.card.uidDisplay).toBe(displayUid(uid));

    const row = await cardRow(response.body.card.id);
    expect(row).toMatchObject({
      uid_normalized: uid,
      stock_status: 'in_stock',
      registered_by: admin.id,
      registered_by_role: 'admin',
    });
    expect(row?.registered_at instanceof Date).toBe(true);
  });

  it('replays a different spelling as 200 without moving the first registration', async () => {
    const admin = await office();
    const uid = nextUid();
    const card = await register(admin, uid);
    const before = await snapshotRow('rfid_cards', card.id);

    const replay = await postAsAdmin(admin, '/rfid-cards', {
      uid: `${uid.slice(0, 4)}-${uid.slice(4)}`.toLowerCase(),
    });

    expect(replay.status).toBe(200);
    expect(replay.body.card.id).toBe(card.id);
    expect(await snapshotRow('rfid_cards', card.id)).toEqual(before);
  });

  it('refuses the UID of an ended card, and the register still holds exactly one row for it', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);
    expect(
      (await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/report-lost`)).status,
    ).toBe(200);

    const refused = await postAsAdmin(admin, '/rfid-cards', { uid: live.uid });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('RFID_UID_NOT_REUSABLE');

    const rows = await testKnex('rfid_cards').where({ uid_normalized: live.uid }).select('id');
    expect(rows.map((row) => row.id)).toEqual([live.cardId]);
  });
});

describe('assignment against the born-live guard and the one-live indexes', () => {
  it('writes the assignment and the card move together, attributed to the office', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);

    const assignment = await assignmentRow(live.assignmentId);
    expect(assignment).toMatchObject({
      rfid_card_id: live.cardId,
      student_id: student.studentId,
      status: 'assigned',
      assigned_by: admin.id,
      assigned_by_role: 'admin',
      replacement_of_assignment_id: null,
    });
    expect(assignment?.assigned_at instanceof Date).toBe(true);
    expect((await cardRow(live.cardId))?.stock_status).toBe('assigned');
  });

  it('refuses an unverified account and leaves no ledger row behind', async () => {
    const admin = await office();
    const student = await registerStudent(app, {
      email: await nextEmail('student'),
      studentNumber: await nextStudentNumber(),
    });
    const uid = nextUid();
    const card = await register(admin, uid);

    const response = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: student.studentNumber,
      uid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_STUDENT_NOT_ELIGIBLE');
    expect(
      await testKnex('rfid_assignments').where({ student_id: student.studentId }).first(),
    ).toBeUndefined();
    expect((await cardRow(card.id))?.stock_status).toBe('in_stock');
  });

  it('refuses a second live credential for the same student', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    await liveCredential(admin, student);

    const secondUid = nextUid();
    await register(admin, secondUid);
    const response = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: student.studentNumber,
      uid: secondUid,
    });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_STUDENT_HAS_LIVE_ASSIGNMENT');
    const live = await testKnex('rfid_assignments')
      .where({ student_id: student.studentId, status: 'assigned' })
      .select('id');
    expect(live).toHaveLength(1);
  });

  it('lists the holder with their account beside the name', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);

    const response = await request(app)
      .get(`${API}/rfid-assignments`)
      .query({ studentId: student.studentId, status: 'assigned' })
      .set('Authorization', `Bearer ${admin.token}`);

    expect(response.status).toBe(200);
    // Compared with the column, not with the word `verified`: the ledger's list reads the account
    // through a left join, and the only thing that makes that join wrong is an alias or a null that
    // quietly becomes something else.
    const account = await testKnex('student_accounts')
      .where({ student_id: student.studentId })
      .first<{ status: string }>();
    expect((response.body.items as Record<string, unknown>[])[0]).toMatchObject({
      id: live.assignmentId,
      accountStatus: account?.status ?? null,
    });
  });

  it('searches the ledger by the holder, in SQL rather than in the fake', async () => {
    // The unit suite answers the same question through an in-memory filter, which cannot get the
    // pattern wrong. Only PostgreSQL runs the case-insensitive match, the join to the student whose
    // name the row prints, and the escaping that keeps a typed wildcard the searcher's problem.
    const admin = await office();
    const number = await nextStudentNumber();
    // A surname carrying this student's own never-issued number, so it is unique in a database that
    // keeps every run: the assertions below can speak of the whole result, not of membership.
    const surname = `Villanueva${number.slice('2026-'.length)}`;
    const student = await registerStudent(app, {
      email: await nextEmail('student'),
      studentNumber: number,
      firstName: 'Proserpina',
      lastName: surname,
    });
    await verifyStudent(app, admin.token, student.studentId);
    const live = await liveCredential(admin, student);

    async function idsMatching(search: string): Promise<string[]> {
      const response = await request(app)
        .get(`${API}/rfid-assignments`)
        .query({ search })
        .set('Authorization', `Bearer ${admin.token}`);
      expect(response.status).toBe(200);
      return (response.body.items as { id: string }[]).map((item) => item.id);
    }

    expect(await idsMatching(number)).toEqual([live.assignmentId]);
    // The name alone, in lower case: the office types without regard to the roster's capitals.
    expect(await idsMatching(surname.toLowerCase())).toEqual([live.assignmentId]);
    // Both wildcards escaped: unescaped, each matches every row in the ledger and the search answers
    // with a page of strangers.
    expect(await idsMatching('%')).toEqual([]);
    expect(await idsMatching('_')).toEqual([]);
  });

  it('refuses a card another student already holds', async () => {
    const admin = await office();
    const holder = await verifiedStudent(admin);
    const other = await verifiedStudent(admin);
    const live = await liveCredential(admin, holder);

    const response = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: other.studentNumber,
      uid: live.uid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
  });

  it.each(['retired', 'voided', 'lost'] as const)('refuses a %s card', async (ending) => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const uid = nextUid();
    const card = await register(admin, uid);

    if (ending === 'lost') {
      // Loss is earned the only way the register allows: through an assignment's report-lost.
      const carrier = await verifiedStudent(admin);
      const { assignment } = await assign(admin, carrier.studentNumber, uid);
      expect(
        (await postAsAdmin(admin, `/rfid-assignments/${assignment.id}/report-lost`)).status,
      ).toBe(200);
    } else {
      const action = ending === 'retired' ? 'retire' : 'void';
      expect((await postAsAdmin(admin, `/rfid-cards/${card.id}/${action}`)).status).toBe(200);
    }

    const response = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: student.studentNumber,
      uid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
  });
});

describe('replacement preserves the predecessor', () => {
  it('moves only the predecessor’s status and stamp, retires its card, and links the successor', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);
    const before = await snapshotRow('rfid_assignments', live.assignmentId);

    const newUid = nextUid();
    const newCard = await register(admin, newUid);
    const response = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: student.studentId,
      uid: newUid,
    });

    expect(response.status).toBe(200);
    const successorId = response.body.assignment.id as string;
    expect(response.body.assignment.replacementOfAssignmentId).toBe(live.assignmentId);
    expect(JSON.stringify(response.body)).not.toContain(live.uid);
    expect(JSON.stringify(response.body)).not.toContain(newUid);

    // The predecessor survives with nothing but its status and its stamp moved - the assignment's
    // own attribution, its card link and its birth moment are the history the rule keeps.
    const after = await snapshotRow('rfid_assignments', live.assignmentId);
    expect(after.status).toBe('replaced');
    expect(exceptColumn(after, 'status', 'updated_at')).toEqual(
      exceptColumn(before, 'status', 'updated_at'),
    );

    expect((await cardRow(live.cardId))?.stock_status).toBe('retired');
    expect((await cardRow(live.cardId))?.retired_by).toBe(admin.id);
    expect((await cardRow(newCard.id))?.stock_status).toBe('assigned');

    const successor = await assignmentRow(successorId);
    expect(successor).toMatchObject({
      rfid_card_id: newCard.id,
      student_id: student.studentId,
      status: 'assigned',
      assigned_by: admin.id,
      replacement_of_assignment_id: live.assignmentId,
    });

    const liveRows = await testKnex('rfid_assignments')
      .where({ student_id: student.studentId, status: 'assigned' })
      .select('id');
    expect(liveRows.map((row) => row.id)).toEqual([successorId]);
  });

  it('refuses a body naming a different student, and writes nothing', async () => {
    const admin = await office();
    const holder = await verifiedStudent(admin);
    const other = await verifiedStudent(admin);
    const live = await liveCredential(admin, holder);
    const before = await snapshotRow('rfid_assignments', live.assignmentId);

    const newUid = nextUid();
    await register(admin, newUid);
    const response = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: other.studentId,
      uid: newUid,
    });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_ASSIGNMENT_IDENTITY_MISMATCH');
    expect(await snapshotRow('rfid_assignments', live.assignmentId)).toEqual(before);
  });

  it('refuses the card already in the student’s hands', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);

    const response = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/replace`, {
      studentId: student.studentId,
      uid: live.uid,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_SAME_CARD');
  });
});

describe('the two endings commit on both rows', () => {
  it('reports a loss on the assignment and the card together, and a replay restates it', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);

    const response = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/report-lost`);
    expect(response.status).toBe(200);

    const assignment = await assignmentRow(live.assignmentId);
    expect(assignment).toMatchObject({
      status: 'lost',
      lost_by: admin.id,
      lost_by_role: 'admin',
    });
    expect(assignment?.lost_at instanceof Date).toBe(true);

    // W-3: the card's loss carries no attribution, and no retirement metadata appeared on it.
    const card = await cardRow(live.cardId);
    expect(card?.stock_status).toBe('lost');
    expect(card?.retired_at).toBeNull();
    expect(card?.retired_by).toBeNull();

    const assignmentBefore = await snapshotRow('rfid_assignments', live.assignmentId);
    const cardBefore = await snapshotRow('rfid_cards', live.cardId);
    const replay = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/report-lost`);
    expect(replay.status).toBe(200);
    expect(await snapshotRow('rfid_assignments', live.assignmentId)).toEqual(assignmentBefore);
    expect(await snapshotRow('rfid_cards', live.cardId)).toEqual(cardBefore);
  });

  it('retires the assignment and the card with attribution, and a replay restates it', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);

    const response = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/retire`);
    expect(response.status).toBe(200);

    expect(await assignmentRow(live.assignmentId)).toMatchObject({
      status: 'retired',
      retired_by: admin.id,
      retired_by_role: 'admin',
    });
    expect(await cardRow(live.cardId)).toMatchObject({
      stock_status: 'retired',
      retired_by: admin.id,
      retired_by_role: 'admin',
    });

    const assignmentBefore = await snapshotRow('rfid_assignments', live.assignmentId);
    const cardBefore = await snapshotRow('rfid_cards', live.cardId);
    const replay = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/retire`);
    expect(replay.status).toBe(200);
    expect(await snapshotRow('rfid_assignments', live.assignmentId)).toEqual(assignmentBefore);
    expect(await snapshotRow('rfid_cards', live.cardId)).toEqual(cardBefore);
  });

  it('refuses to end an assignment that already ended a different way', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);
    expect((await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/retire`)).status).toBe(
      200,
    );

    const response = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/report-lost`);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('RFID_ASSIGNMENT_NOT_ACTIVE');
    expect((await assignmentRow(live.assignmentId))?.status).toBe('retired');
  });
});

describe('the office-only boundary', () => {
  it('answers 403 to a student on every route and 401 without a token', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const missing = '00000000-0000-4000-8000-000000000000';
    const routes: ReadonlyArray<{ method: 'get' | 'post'; path: string; body?: object }> = [
      { method: 'post', path: '/rfid-cards', body: { uid: nextUid() } },
      { method: 'get', path: '/rfid-cards' },
      { method: 'post', path: `/rfid-cards/${missing}/retire` },
      { method: 'post', path: `/rfid-cards/${missing}/void` },
      { method: 'post', path: `/rfid-cards/${missing}/disable` },
      { method: 'post', path: `/rfid-cards/${missing}/lost` },
      { method: 'post', path: `/rfid-cards/${missing}/reinstate` },
      { method: 'post', path: `/rfid-cards/${missing}/mark-found` },
      {
        method: 'post',
        path: '/rfid-assignments',
        body: { studentNumber: student.studentNumber, uid: nextUid() },
      },
      { method: 'get', path: '/rfid-assignments' },
      {
        method: 'post',
        path: `/rfid-assignments/${missing}/replace`,
        body: { studentId: student.studentId, uid: nextUid() },
      },
      { method: 'post', path: `/rfid-assignments/${missing}/retire` },
      { method: 'post', path: `/rfid-assignments/${missing}/report-lost` },
    ];

    for (const route of routes) {
      const asStudent = request(app)
        [route.method](`${API}${route.path}`)
        .set('Authorization', `Bearer ${student.token}`);
      const studentResponse =
        route.body === undefined ? await asStudent : await asStudent.send(route.body);
      expect(studentResponse.status, `${route.method} ${route.path} as student`).toBe(403);

      const anonymous = request(app)[route.method](`${API}${route.path}`);
      const anonymousResponse =
        route.body === undefined ? await anonymous : await anonymous.send(route.body);
      expect(anonymousResponse.status, `${route.method} ${route.path} anonymous`).toBe(401);
    }
  });

  it('keeps RFID out of /me for a student holding a live credential', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const live = await liveCredential(admin, student);

    const response = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${student.token}`);

    expect(response.status).toBe(200);
    const text = JSON.stringify(response.body);
    expect(text).not.toContain('rfid');
    expect(text).not.toContain(live.uid);
    expect(text).not.toContain(live.assignmentId);
  });

  it('finds a card by exact UID in any spelling, and lists it whole', async () => {
    const admin = await office();
    const uid = nextUid();
    const card = await register(admin, uid);

    const response = await request(app)
      .get(`${API}/rfid-cards`)
      .query({ uid: `${uid.slice(0, 2)}-${uid.slice(2, 6)}-${uid.slice(6)}`.toLowerCase() })
      .set('Authorization', `Bearer ${admin.token}`);

    expect(response.status).toBe(200);
    expect(response.body.items.map((item: { id: string }) => item.id)).toEqual([card.id]);
    expect(JSON.stringify(response.body)).not.toContain(uid);
  });
});

describe('RFID actions do not touch the physical card', () => {
  it('leaves the released card and its application exactly as they were, stamps included', async () => {
    const fixture = await createReleasedCardFixture(app, {
      email: await nextEmail('student'),
      studentNumber: await nextStudentNumber(),
      adminEmail: await nextEmail('registrar'),
    });

    // The credential is earned through the routes, on the same student the released card belongs to.
    const live = await liveCredential(fixture.admin, fixture.student);
    const recordBefore = await testKnex('id_records').where({ id: fixture.recordId }).first();
    const applicationBefore = await testKnex('id_applications')
      .where({ id: fixture.oldApplicationId })
      .first();

    const lost = await postAsAdmin(
      fixture.admin,
      `/rfid-assignments/${live.assignmentId}/report-lost`,
    );
    expect(lost.status).toBe(200);

    const replacementUid = nextUid();
    await register(fixture.admin, replacementUid);
    // The lost credential ended, so a fresh assignment is legal - and it is the second RFID action
    // measured against the same two snapshots.
    const reassigned = await assign(fixture.admin, fixture.student.studentNumber, replacementUid);
    const successorUid = nextUid();
    await register(fixture.admin, successorUid);
    const replaced = await postAsAdmin(
      fixture.admin,
      `/rfid-assignments/${reassigned.assignment.id}/replace`,
      { studentId: fixture.studentId, uid: successorUid },
    );
    expect(replaced.status).toBe(200);

    expect(await testKnex('id_records').where({ id: fixture.recordId }).first()).toEqual(
      recordBefore,
    );
    expect(
      await testKnex('id_applications').where({ id: fixture.oldApplicationId }).first(),
    ).toEqual(applicationBefore);
  });
});

describe("a visitor's pass, and the shelf that names a card by its row", () => {
  it('lands a pass in the widened CHECK, attributed and unassigned', async () => {
    // The sixth word in `rfid_cards_stock_status_valid` is the whole migration; this is the row that
    // proves PostgreSQL accepted it. The pass arrives with no assignment and no retirement metadata,
    // which is the arm of `rfid_cards_retired_pairing` a card in stock also falls in - so the widening
    // cost nothing but the word.
    const admin = await office();
    const uid = nextUid();

    const response = await postAsAdmin(admin, '/rfid-cards', { uid, visitorPass: true });
    expect(response.status).toBe(201);
    expect(JSON.stringify(response.body)).not.toContain(uid);

    const id = response.body.card.id as string;
    expect(await cardRow(id)).toMatchObject({
      uid_normalized: uid,
      stock_status: 'visitor_pass',
      registered_by: admin.id,
      retired_at: null,
      retired_by: null,
    });
    expect(await testKnex('rfid_assignments').where({ rfid_card_id: id })).toHaveLength(0);
  });

  it('voids a pass from its own status, and a replay restates the voiding', async () => {
    // The write moves the row `WHERE stock_status = <what the locked row said>`. Hardcoding `in_stock`
    // there - which is where this feature began - finds no row for a pass and answers 500, so the
    // pass's own ending is the test that keeps that from coming back.
    const admin = await office();
    const uid = nextUid();
    const pass = await postAsAdmin(admin, '/rfid-cards', { uid, visitorPass: true });
    const id = pass.body.card.id as string;

    const voided = await postAsAdmin(admin, `/rfid-cards/${id}/void`);
    expect(voided.status).toBe(200);
    expect(await cardRow(id)).toMatchObject({ stock_status: 'voided', retired_at: null });

    const before = await snapshotRow('rfid_cards', id);
    expect((await postAsAdmin(admin, `/rfid-cards/${id}/void`)).status).toBe(200);
    expect(await snapshotRow('rfid_cards', id)).toEqual(before);

    // And the UID joins the other ended cards: it is not offered back to the register.
    const reuse = await postAsAdmin(admin, '/rfid-cards', { uid });
    expect(reuse.status).toBe(409);
    expect(reuse.body.error.code).toBe('RFID_UID_NOT_REUSABLE');
  });

  it('retires a pass with attribution, on the card row alone', async () => {
    const admin = await office();
    const uid = nextUid();
    const pass = await postAsAdmin(admin, '/rfid-cards', { uid, visitorPass: true });
    const id = pass.body.card.id as string;

    const retired = await postAsAdmin(admin, `/rfid-cards/${id}/retire`);
    expect(retired.status).toBe(200);
    expect(await cardRow(id)).toMatchObject({
      stock_status: 'retired',
      retired_by: admin.id,
      retired_by_role: 'admin',
    });
    expect(retired.body.card.retiredAt).toBeTruthy();
  });

  it('refuses a pass at the assignment, by either name, and writes no ledger row', async () => {
    // The one rule a pass has that stock does not, proved where the partial unique indexes live: the
    // office cannot put visitor plastic onto a student's record either way it points at the row.
    const admin = await office();
    const student = await verifiedStudent(admin);
    const uid = nextUid();
    const pass = await postAsAdmin(admin, '/rfid-cards', { uid, visitorPass: true });
    const id = pass.body.card.id as string;

    for (const names of [{ uid }, { cardId: id }]) {
      const response = await postAsAdmin(admin, '/rfid-assignments', {
        studentNumber: student.studentNumber,
        ...names,
      });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
    }

    expect(await testKnex('rfid_assignments').where({ rfid_card_id: id })).toHaveLength(0);
    expect(await cardRow(id)).toMatchObject({ stock_status: 'visitor_pass' });
  });

  it('assigns a card named by its inventory row, and the one-live indexes hold it afterwards', async () => {
    // The assign panel lists rows by their own id as well as by the number on the plastic, and both
    // paths are offered. Both take the same card lock and land on the same rule; what
    // only PostgreSQL can show is that the row the shelf path wrote is the row `one_live_per_card`
    // then refuses to hand to a second student over the UID the scanner reads.
    const admin = await office();
    const holder = await verifiedStudent(admin);
    const other = await verifiedStudent(admin);
    const uid = nextUid();
    const card = await register(admin, uid);

    const response = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: holder.studentNumber,
      cardId: card.id,
    });
    expect(response.status).toBe(201);
    expect(JSON.stringify(response.body)).not.toContain(uid);

    const assignmentId = response.body.assignment.id as string;
    expect(await assignmentRow(assignmentId)).toMatchObject({
      rfid_card_id: card.id,
      student_id: holder.studentId,
      status: 'assigned',
      assigned_by: admin.id,
      assigned_by_role: 'admin',
    });
    expect(await cardRow(card.id)).toMatchObject({ stock_status: 'assigned' });

    const second = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: other.studentNumber,
      uid,
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');
    expect(await testKnex('rfid_assignments').where({ rfid_card_id: card.id })).toHaveLength(1);
  });

  it.each([
    { studentNumber: '2026-0000', fault: 'one digit short of a roster number' },
    { studentNumber: 'not-a-number', fault: 'no number at all' },
  ])('refuses $studentNumber ($fault) before it looks for a row', async ({ studentNumber }) => {
    // The shared format rule is what turns a typo at the counter into the sentence the sign-up form
    // gives, rather than a hunt for a student who does not exist. Nothing is read or written: the
    // body never reaches the register.
    const admin = await office();
    const uid = nextUid();
    const card = await register(admin, uid);

    const response = await postAsAdmin(admin, '/rfid-assignments', { studentNumber, uid });
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain('YYYY-NNNNN');
    expect(await cardRow(card.id)).toMatchObject({ stock_status: 'in_stock' });
  });

  it('refuses a number the roster does not carry, and names the missing object', async () => {
    // Well-formed and absent: the office transposed a digit. This is the 404 the format rule protects,
    // and it says `Student`, so the desk knows to look at the roster rather than at the plastic.
    const admin = await office();
    const uid = nextUid();
    const card = await register(admin, uid);

    const response = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: await nextStudentNumber(),
      uid,
    });
    expect(response.status).toBe(404);
    expect(response.body.error.message).toContain('Student');
    expect(await cardRow(card.id)).toMatchObject({ stock_status: 'in_stock' });
  });
});

describe('the shelf the assign drawer reads asks for one status', () => {
  it('hands the drawer spare stock and nothing else, however the plastic ended up out of hands', async () => {
    // The owner's ruling of 2026-11-23, which REVERSES the widening of the same day. The drawer used
    // to ask `holding=unheld` - one inequality on the status column, which showed the pass kept for
    // the front desk and the plastic written off last term among the stock. `holding` is gone from
    // the query shape, and the read asks for `in_stock`, which is the only plastic a student may be
    // given. Every lookup carries the card's own UID, because this database accumulates and a count
    // of the table is not this test's to make.
    const admin = await office();
    const holder = await verifiedStudent(admin);

    const spareUid = nextUid();
    const spare = await register(admin, spareUid);

    const passUid = nextUid();
    const pass = await postAsAdmin(admin, '/rfid-cards', { uid: passUid, visitorPass: true });

    const wornUid = nextUid();
    const worn = await register(admin, wornUid);
    await assign(admin, holder.studentNumber, wornUid);

    const deadUid = nextUid();
    const dead = await register(admin, deadUid);
    expect((await postAsAdmin(admin, `/rfid-cards/${dead.id}/void`)).status).toBe(200);

    async function shelf(query: Record<string, string>): Promise<string[]> {
      const response = await getAsAdmin(admin, '/rfid-cards', query);
      expect(response.status).toBe(200);
      return (response.body.items as { id: string }[]).map((item) => item.id);
    }

    expect(await shelf({ uid: spareUid, stockStatus: 'in_stock' })).toEqual([spare.id]);
    expect(await shelf({ uid: passUid, stockStatus: 'in_stock' })).toEqual([]);
    expect(await shelf({ uid: wornUid, stockStatus: 'in_stock' })).toEqual([]);
    expect(await shelf({ uid: deadUid, stockStatus: 'in_stock' })).toEqual([]);

    // The statuses the drawer refuses to show are still readable by the register's own dropdown - the
    // shelf narrowed, the inventory did not.
    expect(await shelf({ uid: passUid, stockStatus: 'visitor_pass' })).toEqual([pass.body.card.id]);
    expect(await shelf({ uid: wornUid, stockStatus: 'assigned' })).toEqual([worn.id]);

    // And a caller still asking the deleted question gets an answer, not an error: an unknown query
    // key is dropped, so `holding` cannot quietly come back as a second axis nobody reads.
    expect(await shelf({ uid: wornUid, holding: 'unheld' })).toEqual([worn.id]);
  });
});

describe('the switch on a card, and the two doors back to the shelf', () => {
  it('stops a card without ending the credential', async () => {
    // `disabled` is the one status that moves the plastic and leaves the ledger alone. The partial
    // unique indexes are the proof: `one_live_per_student` still holds the assignment, so a second
    // card cannot be given to this student, and `one_live_per_card` still holds it, so this card
    // cannot be given to anybody else. A status that quietly ended the row would let both through.
    const admin = await office();
    const holder = await verifiedStudent(admin);
    const other = await verifiedStudent(admin);
    const live = await liveCredential(admin, holder);

    const response = await postAsAdmin(admin, `/rfid-cards/${live.cardId}/disable`);
    expect(response.status).toBe(200);
    expect(response.body.card.stockStatus).toBe('disabled');
    expect(JSON.stringify(response.body)).not.toContain(live.uid);

    expect(await cardRow(live.cardId)).toMatchObject({ stock_status: 'disabled' });
    const assignment = await assignmentRow(live.assignmentId);
    expect(assignment).toMatchObject({ status: 'assigned' });
    expect(assignment?.lost_at).toBeNull();
    expect(assignment?.retired_at).toBeNull();

    const secondCard = await register(admin, nextUid());
    const taken = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: holder.studentNumber,
      cardId: secondCard.id,
    });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('RFID_STUDENT_HAS_LIVE_ASSIGNMENT');

    const toStranger = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: other.studentNumber,
      uid: live.uid,
    });
    expect(toStranger.status).toBe(409);
    expect(toStranger.body.error.code).toBe('RFID_CARD_NOT_ASSIGNABLE');

    // A second switch states the first call rather than correcting it, and the row keeps its stamps.
    expect((await postAsAdmin(admin, `/rfid-cards/${live.cardId}/disable`)).status).toBe(200);
    expect(await cardRow(live.cardId)).toMatchObject({
      stock_status: 'disabled',
      retired_at: null,
      retired_by: null,
    });
  });

  it('switches off spare plastic and a visitor’s pass, which is the edge the office moved', async () => {
    // The reversal of 2026-11-24, and the reason it belongs to the database rather than to the
    // service: the guard, not the writer, is what used to refuse `in_stock -> disabled`. A drawer of
    // plastic the office has decided not to hand out is still one row per card, and no ledger row is
    // written for plastic that was never handed over.
    const admin = await office();
    const spare = await register(admin, nextUid());
    const pass = await postAsAdmin(admin, '/rfid-cards', { uid: nextUid(), visitorPass: true });
    const passId = pass.body.card.id as string;

    for (const id of [spare.id, passId]) {
      const response = await postAsAdmin(admin, `/rfid-cards/${id}/disable`);
      expect(response.status).toBe(200);
      expect(response.body.card.stockStatus).toBe('disabled');
      expect(await cardRow(id)).toMatchObject({ stock_status: 'disabled', retired_at: null });
    }

    // Re-instate is the same write the worn card answers, so shelf plastic takes it too: the switch
    // comes off and the row goes back where it started.
    const back = await postAsAdmin(admin, `/rfid-cards/${spare.id}/reinstate`);
    expect(back.status).toBe(200);
    expect(await cardRow(spare.id)).toMatchObject({ stock_status: 'in_stock' });
  });

  it('re-instates a switched-off card onto the shelf and closes the credential it left live', async () => {
    // The ruling's own shape, proved by the rows: the card takes the shelf and the assignment takes a
    // retirement attributed to the officer who pressed the button. The card's own trio stays NULL -
    // the register attributes a retirement of the plastic, and this write ended a relationship - and
    // the partial unique indexes release both holder and card, which is the only way the move can be
    // made without leaving a credential pointing at spare stock.
    const admin = await office();
    const holder = await verifiedStudent(admin);
    const live = await liveCredential(admin, holder);
    expect((await postAsAdmin(admin, `/rfid-cards/${live.cardId}/disable`)).status).toBe(200);

    const back = await postAsAdmin(admin, `/rfid-cards/${live.cardId}/reinstate`);
    expect(back.status).toBe(200);
    expect(back.body.card.stockStatus).toBe('in_stock');
    expect(JSON.stringify(back.body)).not.toContain(live.uid);

    expect(await cardRow(live.cardId)).toMatchObject({
      stock_status: 'in_stock',
      retired_at: null,
      retired_by: null,
      retired_by_role: null,
    });

    const ended = await assignmentRow(live.assignmentId);
    expect(ended).toMatchObject({
      status: 'retired',
      retired_by: admin.id,
      retired_by_role: 'admin',
    });
    expect(ended?.retired_at instanceof Date).toBe(true);
    expect(ended?.lost_at).toBeNull();

    // Both indexes released: the holder is free of plastic and the plastic is free of a holder, so
    // the drawer offers it out and the office can name the student again.
    const next = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: holder.studentNumber,
      cardId: live.cardId,
    });
    expect(next.status).toBe(201);
    expect(next.body.assignment.status).toBe('assigned');

    // The door is out of a switch-off and a write-off, not out of a pocket: the fresh credential the
    // same button made is not undone by pressing it again.
    expect((await postAsAdmin(admin, `/rfid-cards/${live.cardId}/reinstate`)).status).toBe(409);
    expect(await cardRow(live.cardId)).toMatchObject({ stock_status: 'assigned' });
  });

  it('ends a held credential as retired when the office presses lost, retire or void on its card', async () => {
    // Three buttons, one ledger word (the owner's ruling of 2026-11-24): the card takes the button's
    // own status and the assignment closes as a retirement, so the office never leaves a live row
    // naming plastic it wrote off. The card's trio is written only by the button that retires the
    // plastic, because `rfid_cards_retired_pairing` says a card is attributed exactly when it is
    // retired - and a `lost` card with a trio would fail that constraint rather than the test below.
    const moves = { lost: 'lost', retire: 'retired', void: 'voided' } as const;

    for (const [action, status] of Object.entries(moves) as [
      keyof typeof moves,
      (typeof moves)[keyof typeof moves],
    ][]) {
      const admin = await office();
      const holder = await verifiedStudent(admin);
      const live = await liveCredential(admin, holder);

      const response = await postAsAdmin(admin, `/rfid-cards/${live.cardId}/${action}`);
      expect(response.status, action).toBe(200);
      expect(response.body.card.stockStatus, action).toBe(status);

      expect(await cardRow(live.cardId), action).toMatchObject({ stock_status: status });
      const ended = await assignmentRow(live.assignmentId);
      expect(ended?.status, action).toBe('retired');
      expect(ended?.retired_by, action).toBe(admin.id);
      expect(ended?.retired_by_role, action).toBe('admin');
      expect(ended?.lost_at, action).toBeNull();

      // Only a retirement of the plastic attributes the plastic.
      const trio = (await cardRow(live.cardId))?.retired_at !== null;
      expect(trio, action).toBe(status === 'retired');
    }
  });

  it('re-instates a voided card and the register reads its UID as unissued plastic again', async () => {
    // A void used to spend the UID. Under the ruling it is the office's own confidence that was
    // written off, and the correction is the same row put back on the shelf - which the registration
    // replay then has to see, because a second INSERT with that UID would claim two cards exist.
    const admin = await office();
    const uid = nextUid();
    const card = await register(admin, uid);
    expect((await postAsAdmin(admin, `/rfid-cards/${card.id}/void`)).status).toBe(200);

    const back = await postAsAdmin(admin, `/rfid-cards/${card.id}/reinstate`);
    expect(back.status).toBe(200);
    expect(await cardRow(card.id)).toMatchObject({ stock_status: 'in_stock' });

    const rescan = await request(app)
      .post(`${API}/rfid-cards`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ uid });
    expect(rescan.status).toBe(200);
    expect(rescan.body.card.id).toBe(card.id);

    // And the drawer offers it, which is the whole point of putting it back.
    const given = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: (await verifiedStudent(admin)).studentNumber,
      uid,
    });
    expect(given.status).toBe(201);
  });

  it('refuses every button on plastic the office has already closed', async () => {
    // Three statuses with one door each and one with no door at all, asked through the routes so the
    // guard is what answers. A card the service has not refused is a card the database has to refuse,
    // so each of these is the last line rather than the first.
    const admin = await office();
    const holder = await verifiedStudent(admin);
    const lost = await liveCredential(admin, holder);
    expect(
      (await postAsAdmin(admin, `/rfid-assignments/${lost.assignmentId}/report-lost`)).status,
    ).toBe(200);

    const other = await verifiedStudent(admin);
    const retired = await liveCredential(admin, other);
    expect((await postAsAdmin(admin, `/rfid-cards/${retired.cardId}/retire`)).status).toBe(200);

    for (const action of ['retire', 'disable', 'void']) {
      const refused = await postAsAdmin(admin, `/rfid-cards/${lost.cardId}/${action}`);
      expect(refused.status, action).toBe(409);
      expect(refused.body.error.message, action).toContain('a future');
    }

    // A lost card is Recovered, not re-instated; a retired card has neither, and its UID stays spent.
    expect((await postAsAdmin(admin, `/rfid-cards/${lost.cardId}/reinstate`)).status).toBe(409);
    expect((await postAsAdmin(admin, `/rfid-cards/${lost.cardId}/mark-found`)).status).toBe(200);
    expect((await postAsAdmin(admin, `/rfid-cards/${retired.cardId}/reinstate`)).status).toBe(409);
    expect((await postAsAdmin(admin, `/rfid-cards/${retired.cardId}/void`)).status).toBe(409);

    const again = await request(app)
      .post(`${API}/rfid-cards`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ uid: retired.uid });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('RFID_UID_NOT_REUSABLE');
  });

  it('lets a disabled credential still end, and lands the card in the ending its own way chose', async () => {
    // Disabling is not an ending, so every ending has to be reachable from it - which is the other
    // half of the edge the office moved on 2026-11-24: a switched-off card goes to the shelf, and it
    // goes to the two endings plastic can still take.
    const admin = await office();
    const holder = await verifiedStudent(admin);
    const live = await liveCredential(admin, holder);
    expect((await postAsAdmin(admin, `/rfid-cards/${live.cardId}/disable`)).status).toBe(200);

    const lost = await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/report-lost`);
    expect(lost.status).toBe(200);
    expect(await cardRow(live.cardId)).toMatchObject({ stock_status: 'lost' });
    expect(await assignmentRow(live.assignmentId)).toMatchObject({ status: 'lost' });

    // A card nobody holds is not switched off again, and a card the office reported missing has its
    // own door back: Re-instate belongs to the switch and the write-off, not to the loss.
    expect((await postAsAdmin(admin, `/rfid-cards/${live.cardId}/disable`)).status).toBe(409);
    expect((await postAsAdmin(admin, `/rfid-cards/${live.cardId}/reinstate`)).status).toBe(409);
  });

  it('brings a found card back onto the shelf, and keeps the ledger that ended it ended', async () => {
    // The owner's ruling of 2026-11-23: found plastic goes back in stock, and the student who lost it
    // does not get the credential back by walking to the counter. So mark-found moves one row and no
    // other, and the card is assignable afterwards - to whoever the office next hands it to.
    const admin = await office();
    const holder = await verifiedStudent(admin);
    const finder = await verifiedStudent(admin);
    const live = await liveCredential(admin, holder);
    expect(
      (await postAsAdmin(admin, `/rfid-assignments/${live.assignmentId}/report-lost`)).status,
    ).toBe(200);

    const found = await postAsAdmin(admin, `/rfid-cards/${live.cardId}/mark-found`);
    expect(found.status).toBe(200);
    expect(found.body.card.stockStatus).toBe('in_stock');
    expect(await cardRow(live.cardId)).toMatchObject({ stock_status: 'in_stock' });
    expect(await assignmentRow(live.assignmentId)).toMatchObject({ status: 'lost' });
    expect(await testKnex('rfid_assignments').where({ student_id: holder.studentId })).toHaveLength(
      1,
    );

    // The original holder has no live row, so they could be given plastic again - but not this
    // plastic by way of the old assignment: the card left the lost state through the shelf, and the
    // write that lands the assignment is a fresh one.
    const reassigned = await postAsAdmin(admin, '/rfid-assignments', {
      studentNumber: finder.studentNumber,
      cardId: live.cardId,
    });
    expect(reassigned.status).toBe(201);
    expect(await assignmentRow(reassigned.body.assignment.id)).toMatchObject({
      student_id: finder.studentId,
      rfid_card_id: live.cardId,
      replacement_of_assignment_id: null,
    });
    expect(await testKnex('rfid_assignments').where({ student_id: holder.studentId })).toHaveLength(
      1,
    );

    // And a card that was never lost has nothing to find.
    expect((await postAsAdmin(admin, `/rfid-cards/${live.cardId}/mark-found`)).status).toBe(409);
    expect(
      (await postAsAdmin(admin, `/rfid-cards/${live.cardId}/mark-found`)).body.error.code,
    ).toBe('RFID_CARD_NOT_LOST');
  });
});
