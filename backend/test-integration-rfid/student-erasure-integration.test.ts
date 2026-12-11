import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../src/http/errors.js';
import { storageRoot } from '../src/config/env.js';
import { issueDeviceCredential } from '../src/modules/campus/credentials.js';
import { DEVICE_ID_HEADER, DEVICE_KEY_HEADER } from '../src/modules/campus/routes.js';
import { testKnex, sqlErrorCode } from '../test-integration/support/db.js';
import {
  API,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
  type RegisteredStudent,
} from '../test-integration/support/live-app.js';
import {
  createReleasedCardFixture,
  insertIdRecord,
  issueReplacementRequest,
  openReplacementRequest,
  submitApplication,
  type AdminAccount,
} from '../test-integration/support/replacement-fixture.js';
import { jpegBuffer } from '../test/support/image-fixtures.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';
import {
  assertRfidDatabase,
  endAssignment,
  insertAssignment,
  insertCard,
  type Row,
} from './support/rfid-db.js';

/**
 * DF-3b - the erasure of a student, executed by PostgreSQL.
 *
 * `backend/test/account-erasure.test.ts` proves what the route says: the per-table receipt, the two
 * refusals, the ledger row, who may ask. What an in-memory array cannot hold is the thing the owner
 * asked for - *all traces* - and that lives entirely in the schema. Five tables guard themselves
 * against `DELETE`, the register's plastic sits under a foreign key that RESTRICTs the ledger pointing
 * at it, and the roster row is named by five tables of its own. So this file measures one question:
 * does one request take the whole footprint out, and nothing beside it?
 *
 * - **the ten counts are rows, not arithmetic.** Every number in the response is read back out of the
 *   table it names before the erasure and found empty after it, by this test's own primary keys. The
 *   fake cannot tell a count from a claim; the database can.
 * - **the bytes go with the rows.** The objects are listed from `student_documents.storage_key` and
 *   `students.profile_photo_key` and looked for on the volume on both sides of the request, because a
 *   receipt that says `documents: 3` while three photographs are still readable is a third of the
 *   owner's sentence.
 * - **the three tickets open five append-only tables and no more.** A neighbour, built through the same
 *   routes in the same run, keeps their application history, their print log, their credential, their
 *   taps and their files. A ticket that leaked past the student would be visible exactly there.
 * - **the successor-first walk is real.** A lost card and the plastic cut to replace it is the most
 *   common RFID history in the school, and the older assignment is the one RESTRICTed. Erased in the
 *   other order, the transaction dies on `rfid_assignments_replacement_of_assignment_id_fkey`.
 * - **the two refusals are the schema's, not the code's preference.** A link that runs *outward* -
 *   another student's card cut from this one, another student's credential replacing this one's
 *   assignment - is answered with 409, and the proof that it is a real protection is that both decoys
 *   are still in their tables afterwards.
 *
 * This project never resets, so each test builds its own student and asserts on its own rows. The
 * `DELETE FROM students` probe runs inside a transaction that is rolled back: the refusal is the
 * measurement, and the row has to survive to be refused again by the next file.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();
  await assertRfidDatabase();
});

type Door = { readonly id: string; readonly secret: string };
const SIX_HOURS = 6 * 3_600_000;

async function countWhere(table: string, where: Row): Promise<number> {
  const rows = await testKnex(table).where(where).count('id as count');
  return Number((rows[0] as { count: string | number }).count);
}

async function idsIn(table: string, column: string, values: readonly string[]): Promise<string[]> {
  if (values.length === 0) return [];
  const rows = await testKnex(table).whereIn(column, values).select('id');
  return rows.map((row: Row) => String(row.id));
}

async function learner(admin: AdminAccount): Promise<RegisteredStudent> {
  const student = await registerStudent(app, {
    email: await nextEmail('student-erase'),
    studentNumber: await nextStudentNumber(),
  });
  await verifyStudent(app, admin.token, student.studentId);
  return student;
}

/** Register through the desk and hand the card over: the credential a student walks to a door with. */
async function wearCard(
  admin: AdminAccount,
  student: RegisteredStudent,
): Promise<{ uid: string; cardId: string; assignmentId: string }> {
  const uid = nextUid();

  const registered = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ uid });

  expect(registered.status).toBe(201);
  const cardId = String(registered.body.card.id);

  const assigned = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ studentNumber: student.studentNumber, uid });

  expect(assigned.status).toBe(201);
  return { uid, cardId, assignmentId: String(assigned.body.assignment.id) };
}

async function openDoor(direction: 'in' | 'out'): Promise<Door> {
  const credential = issueDeviceCredential();

  const [row] = await testKnex('campus_devices')
    .insert({
      name: `student-erase-${direction}-${randomUUID()}`,
      location: 'Main gate',
      direction,
      secret_digest: credential.secretDigest,
      dedupe_seconds: 60,
    })
    .returning(['id']);

  return { id: String(row?.id), secret: credential.secret };
}

/** The gate answers a passage it took - and one it refused - with 200, so the body decides. */
async function tap(door: Door, uid: string): Promise<void> {
  const response = await request(app)
    .post(`${API}/campus/scans`)
    .set(DEVICE_ID_HEADER, door.id)
    .set(DEVICE_KEY_HEADER, door.secret)
    .send({ uid });

  if (response.status !== 200 || response.body.outcome !== 'accepted') {
    throw new Error(`Tap not accepted: ${response.status} ${JSON.stringify(response.body)}`);
  }
}

/**
 * A pass written to the book by SQL.
 *
 * The visitor desk issues a pass as its own card, so no route here would put a `visitors` row on the
 * plastic a student is wearing - and the shape is still legal, since `visitors.rfid_card_id` carries
 * no stock-status CHECK. The name says what it is: a row the office's book would hold, supplied by hand
 * so the erasure has something to find under the card.
 */
async function bookPass(admin: AdminAccount, cardId: string): Promise<string> {
  const [row] = await testKnex('visitors')
    .insert({
      full_name: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfid_card_id: cardId,
      valid_from: new Date(Date.now() - 60_000),
      valid_until: new Date(Date.now() + SIX_HOURS),
      issued_by: admin.id,
      issued_by_role: 'admin',
    })
    .returning('id');

  return String(row?.id);
}

/** The avatar, uploaded through the desk's route, read back as the column that names its bytes. */
async function picture(admin: AdminAccount, student: RegisteredStudent): Promise<string> {
  const response = await request(app)
    .post(`${API}/students/${student.studentId}/profile-photo`)
    .set('Authorization', `Bearer ${admin.token}`)
    .attach('file', jpegBuffer(300, 400), 'avatar.jpg');

  expect(response.status).toBe(200);

  const row = await testKnex('students')
    .where({ id: student.studentId })
    .select('profile_photo_key')
    .first<{ profile_photo_key: string }>();

  return String(row?.profile_photo_key);
}

function erase(admin: AdminAccount, studentId: string) {
  return request(app)
    .delete(`${API}/students/${studentId}/purge`)
    .set('Authorization', `Bearer ${admin.token}`);
}

/**
 * Take an open replacement request to the state Stage B issues from.
 *
 * The office has to approve the copy of the application Stage A filed before it cuts the second card,
 * so a chain of two plastic needs both halves written by their routes rather than by an UPDATE.
 */
async function makeIssuable(
  admin: AdminAccount,
  student: RegisteredStudent,
  resultingApplicationId: string,
): Promise<void> {
  await submitApplication(app, student.token, resultingApplicationId);

  const decided = await request(app)
    .post(`${API}/applications/${resultingApplicationId}/decision`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ decision: 'approve' });

  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }
}

/** The ten numbers the erasure is expected to answer with, taken from the tables while the rows exist. */
async function footprintOf(studentId: string): Promise<Record<string, number>> {
  const applicationIds = (
    await testKnex('id_applications').where({ student_id: studentId }).select('id')
  ).map((row: Row) => String(row.id));
  const recordIds = (
    await testKnex('id_records').where({ student_id: studentId }).select('id')
  ).map((row: Row) => String(row.id));
  const assignmentRows = await testKnex('rfid_assignments')
    .where({ student_id: studentId })
    .select('id', 'rfid_card_id');
  const cardIds = [...new Set(assignmentRows.map((row: Row) => String(row.rfid_card_id)))];

  return {
    applications: applicationIds.length,
    documents: await countWhere('student_documents', { student_id: studentId }),
    statusHistory: (await idsIn('application_status_history', 'application_id', applicationIds))
      .length,
    cards: recordIds.length,
    printEvents: (await idsIn('id_print_events', 'id_record_id', recordIds)).length,
    replacementRequests: await countWhere('replacement_requests', { student_id: studentId }),
    rfidCards: cardIds.length,
    rfidAssignments: assignmentRows.length,
    visits: (await idsIn('visitors', 'rfid_card_id', cardIds)).length,
    gateEvents: (await idsIn('campus_events', 'card_id', cardIds)).length,
  };
}

/** Every object the student's rows point at: their application files, and their avatar. */
async function keysOf(studentId: string): Promise<string[]> {
  const documents = await testKnex('student_documents')
    .where({ student_id: studentId })
    .select('storage_key');
  const [student] = await testKnex('students').where({ id: studentId }).select('profile_photo_key');

  const photo = (student as Row | undefined)?.profile_photo_key;

  return [
    ...documents.map((row: Row) => String(row.storage_key)),
    ...(photo ? [String(photo)] : []),
  ];
}

function existsOnVolume(key: string): Promise<boolean> {
  return access(join(storageRoot, key)).then(
    () => true,
    () => false,
  );
}

describe('the whole footprint', () => {
  it('erases ten tables of rows and their bytes, keeps the ledger, and leaves a neighbour untouched', async () => {
    const base = await createReleasedCardFixture(app, {
      cardStage: 'released',
      email: await nextEmail('student-erase'),
      studentNumber: await nextStudentNumber(),
      adminEmail: await nextEmail('registrar'),
    });
    const { admin, student, studentId, userId } = base;

    // A second request, still a draft, with a file of its own: the erasure is not a purge of approved
    // work only, and a draft is the state a student is most often in when the office erases them.
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    await picture(admin, student);

    const worn = await wearCard(admin, student);
    const visit = await bookPass(admin, worn.cardId);
    const entrance = await openDoor('in');
    const exit = await openDoor('out');
    await tap(entrance, worn.uid);
    await tap(exit, worn.uid);

    // A second student, built the same way with an office account of its own (`seedAdmin` always
    // inserts), whose rows must survive: the ticket is a per-row permission, so a leak is exactly what
    // this neighbour is able to show.
    const neighbour = await createReleasedCardFixture(app, {
      cardStage: 'printed',
      email: await nextEmail('student-keep'),
      studentNumber: await nextStudentNumber(),
      adminEmail: await nextEmail('registrar'),
    });
    const neighbourCard = await wearCard(admin, neighbour.student);
    await tap(entrance, neighbourCard.uid);
    const neighbourKeys = await keysOf(neighbour.studentId);

    const before = await footprintOf(studentId);
    // The shape this test wrote, from the tables rather than from the fixture's promises: two
    // applications, three files (the approved photo and signature, plus the draft's), one card that was
    // printed once, one credential, one pass on it, two passages at two doors.
    expect(before).toEqual({
      applications: 2,
      documents: 3,
      statusHistory: expect.any(Number),
      cards: 1,
      printEvents: 1,
      replacementRequests: 0,
      rfidCards: 1,
      rfidAssignments: 1,
      visits: 1,
      gateEvents: 2,
    });

    const keys = await keysOf(studentId);
    // The three upload rows and the avatar: `student_documents` counts three, because the picture on
    // the account is a column on `students`, not a document a reviewer judges.
    expect(keys).toHaveLength(4);
    for (const key of keys) expect(await existsOnVolume(key)).toBe(true);

    const response = await erase(admin, studentId);

    expect(response.status).toBe(200);
    // One number per table, and each is the count of the rows this test wrote. `sessionsEnded` is the
    // fixture's own login: one sign-up, and the token dies with the user.
    expect(response.body).toEqual({ purged: true, sessionsEnded: 1, ...before });
    expect(before.statusHistory).toBeGreaterThan(0);

    const gone = [
      ['students', { id: studentId }],
      ['users', { id: userId }],
      ['student_accounts', { student_id: studentId }],
      ['refresh_tokens', { user_id: userId }],
      ['id_applications', { student_id: studentId }],
      ['student_documents', { student_id: studentId }],
      ['id_records', { student_id: studentId }],
      ['replacement_requests', { student_id: studentId }],
      ['rfid_assignments', { student_id: studentId }],
      ['campus_events', { student_id: studentId }],
      ['campus_events', { card_id: worn.cardId }],
      ['visitors', { rfid_card_id: worn.cardId }],
      ['rfid_cards', { id: worn.cardId }],
    ] as const;

    for (const [table, where] of gone) {
      expect(await countWhere(table, where), `${table} kept a row of ${studentId}`).toBe(0);
    }
    expect(await countWhere('visitors', { id: visit })).toBe(0);

    // The append-only tables are empty for this student's ids, and they went through their tickets
    // rather than a rollback: a row the erasure did not reach would sit here naming a request that no
    // longer exists, which is the failure the tickets exist to prevent.
    expect(
      await idsIn('application_status_history', 'application_id', [
        base.oldApplicationId,
        draft.id,
      ]),
    ).toEqual([]);
    expect(await countWhere('id_print_events', { id_record_id: base.recordId })).toBe(0);

    // The picture and every upload leave with the row that named them, and the register gives the
    // number back as stock.
    for (const key of keys) expect(await existsOnVolume(key)).toBe(false);

    const [ledgerRow] = await testKnex('account_deletions')
      .where({ student_id: studentId })
      .select(
        'email',
        'full_name',
        'student_number',
        'account_status',
        'deleted_by',
        'deleted_by_role',
      );
    expect(ledgerRow).toMatchObject({
      email: student.email,
      student_number: student.studentNumber,
      account_status: 'verified',
      deleted_by: admin.id,
      deleted_by_role: 'admin',
    });

    const reregistered = await request(app)
      .post(`${API}/rfid-cards`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ uid: worn.uid });
    expect(reregistered.status).toBe(201);
    expect(reregistered.body.card.stockStatus).toBe('in_stock');
    expect(String(reregistered.body.card.id)).not.toBe(worn.cardId);

    // The neighbour: same tables, same run, same doors, nothing touched.
    expect(await countWhere('id_applications', { student_id: neighbour.studentId })).toBe(1);
    expect(await countWhere('id_print_events', { id_record_id: neighbour.recordId })).toBe(1);
    expect(
      await countWhere('application_status_history', {
        application_id: neighbour.oldApplicationId,
      }),
    ).toBeGreaterThan(0);
    expect(await countWhere('campus_events', { card_id: neighbourCard.cardId })).toBe(1);
    expect(await countWhere('rfid_cards', { id: neighbourCard.cardId })).toBe(1);
    for (const key of neighbourKeys) expect(await existsOnVolume(key)).toBe(true);

    const attempt = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: 'correct horse battery staple' });
    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe(ERROR_CODES.invalidCredentials);
  });
});

describe('the schema behind the receipt', () => {
  it('refuses a bare delete of the roster row the erasure walks through', async () => {
    const admin = await seedAdmin(app, await nextEmail('registrar'));
    const student = await learner(admin);
    const worn = await wearCard(admin, student);

    const trx = await testKnex.transaction();
    let error: unknown = null;
    try {
      await trx('students').where({ id: student.studentId }).delete();
    } catch (cause) {
      error = cause;
    }
    await trx.rollback();

    // 23503 rather than 23514: here it is not a guard but `rfid_assignments_student_id_fkey`, which is
    // the difference between this path and a soft delete - the office cannot reach this state with an
    // ad-hoc statement at all, so the erasure is the only door, and the door is scoped to one student.
    expect(sqlErrorCode(error)).toBe('23503');
    expect(String((error as Error).message)).toContain('rfid_assignments_student_id_fkey');

    // The rollback left what it refused: the probe measured the rule, it did not move the row.
    expect(await countWhere('rfid_assignments', { student_id: student.studentId })).toBe(1);

    const response = await erase(admin, student.studentId);

    // A student who only ever signed up owns nothing but their login and their plastic, so the receipt
    // says so, and the two identity tables come out with the rows the erasure was asked for.
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      rfidCards: 1,
      rfidAssignments: 1,
      applications: 0,
      cards: 0,
      documents: 0,
      visits: 0,
      gateEvents: 0,
    });
    expect(await countWhere('rfid_cards', { id: worn.cardId })).toBe(0);
    expect(await countWhere('students', { id: student.studentId })).toBe(0);
  });

  it('erases a credential chain that stays inside the student, newest plastic first', async () => {
    const base = await createReleasedCardFixture(app, {
      cardStage: 'released',
      email: await nextEmail('student-erase'),
      studentNumber: await nextStudentNumber(),
      adminEmail: await nextEmail('registrar'),
    });
    const { admin, student, studentId } = base;

    // The plastic: card one worn, replaced by card two - the sequence the register exists to record,
    // and the reason the ledger's `replacement_of_assignment_id` RESTRICTs the older row.
    const first = await wearCard(admin, student);
    await endAssignment(first.assignmentId, 'replaced', admin.id);
    const secondCardId = await insertCard({ registeredBy: admin.id });
    await insertAssignment({
      cardId: secondCardId,
      studentId,
      assignedBy: admin.id,
      status: 'assigned',
      replacementOf: first.assignmentId,
    });

    // The card queue, the same way: a replacement issued through Stage B, which sets
    // `replaced_from_record_id` on the new row.
    const opened = await openReplacementRequest(app, student.token, {
      idRecordId: base.recordId,
      reasonType: 'lost',
    });
    expect(opened.status).toBe(200);
    await makeIssuable(admin, student, String(opened.body.request?.resultingApplicationId));
    const issued = await issueReplacementRequest(app, admin.token, String(opened.body.request?.id));
    expect(issued.status).toBe(200);
    expect(issued.body.record?.replacedFromRecordId).toBe(base.recordId);

    const before = await footprintOf(studentId);
    expect(before).toMatchObject({
      rfidAssignments: 2,
      rfidCards: 2,
      cards: 2,
      replacementRequests: 1,
    });

    const response = await erase(admin, studentId);

    // The ordering claim: two assignments, one pointing at the other, erased by one request. Erased in
    // the order the rows were created, this is a 500 from the RESTRICT rather than a receipt.
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ purged: true, sessionsEnded: 1, ...before });
    expect(await countWhere('rfid_assignments', { student_id: studentId })).toBe(0);
    expect(await countWhere('id_records', { student_id: studentId })).toBe(0);
    expect(await countWhere('rfid_cards', { id: first.cardId })).toBe(0);
    expect(await countWhere('rfid_cards', { id: secondCardId })).toBe(0);
  });
});

describe('the links that run outward', () => {
  it('refuses when another student holds a card cut from this one', async () => {
    const base = await createReleasedCardFixture(app, {
      cardStage: 'released',
      email: await nextEmail('student-erase'),
      studentNumber: await nextStudentNumber(),
      adminEmail: await nextEmail('registrar'),
    });
    const { admin, studentId } = base;

    // The decoy is a card of a second student whose predecessor is this one's plastic. Stage B would
    // never write that pair, so the row is supplied the way the register's other rows are supplied
    // here - a legal shape no route produces, named at the call site.
    const other = await learner(admin);
    const otherDraft = await openDraft(app, other.token);
    const decoyRecordId = await insertIdRecord(other.studentId, otherDraft.id, {
      issue_type: 'replacement',
      replaced_from_record_id: base.recordId,
    });

    const response = await erase(admin, studentId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ERROR_CODES.accountEraseHasSuccessor);
    expect(response.body.error.message).toContain('A card issued after');

    // Nothing was destroyed on the way out, including the rows the erasure had already counted: the
    // transaction returns before the first ticket is set.
    expect(await countWhere('id_records', { student_id: studentId })).toBe(1);
    expect(await countWhere('id_applications', { student_id: studentId })).toBe(1);
    expect(await countWhere('users', { id: base.userId })).toBe(1);
    expect(await countWhere('account_deletions', { student_id: studentId })).toBe(0);
    expect(await countWhere('id_records', { id: decoyRecordId })).toBe(1);
    for (const key of await keysOf(studentId)) expect(await existsOnVolume(key)).toBe(true);
  });

  it('refuses when another student holds the credential that replaced this one', async () => {
    const base = await createReleasedCardFixture(app, {
      email: await nextEmail('student-erase'),
      studentNumber: await nextStudentNumber(),
      adminEmail: await nextEmail('registrar'),
    });
    const { admin, studentId } = base;
    const worn = await wearCard(admin, base.student);

    const other = await learner(admin);
    const otherCardId = await insertCard({ registeredBy: admin.id });
    await insertAssignment({
      cardId: otherCardId,
      studentId: other.studentId,
      assignedBy: admin.id,
      replacementOf: worn.assignmentId,
    });

    const response = await erase(admin, studentId);

    // A different desk from the card queue, so a different sentence: the office goes to the RFID
    // shelf, not to the print desk, and the message has to say which.
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ERROR_CODES.accountEraseHasSuccessor);
    expect(response.body.error.message).toContain('RFID shelf');

    expect(await countWhere('rfid_assignments', { student_id: studentId })).toBe(1);
    expect(await countWhere('rfid_cards', { id: worn.cardId })).toBe(1);
    expect(await countWhere('rfid_cards', { id: otherCardId })).toBe(1);
    expect(await countWhere('users', { id: base.userId })).toBe(1);
    expect(await countWhere('account_deletions', { student_id: studentId })).toBe(0);
  });
});
