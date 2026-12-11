import type { Express } from 'express';
import type { Knex } from 'knex';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../src/http/errors.js';
import { sqlErrorCode, testKnex } from '../test-integration/support/db.js';
import {
  API,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  verifyStudent,
  type RegisteredStudent,
} from '../test-integration/support/live-app.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';
import { snapshotRow } from './support/rfid-db.js';

/**
 * ADM-5H, fifth source - seen from the register instead of from the guard that used to read it.
 *
 * Until 2026-11-30 this file proved that `rfid_assignments` was the fifth thing holding an account in
 * place: the delete counted the rows and refused. The owner ruled the button a soft delete instead, so
 * the count is gone, and what is left to prove is a different and stronger claim - **the hiding does not
 * touch the register, and the register is closed to a hidden student.** Three things are only
 * observable against PostgreSQL, and they are the reason this file stays:
 *
 * - **the credential survives the withdrawal byte for byte.** `snapshotRow` compares the assignment and
 *   the card before and after the order, so "retires nothing" is a statement about every column of
 *   both rows rather than about a status field this file chose to look at. A replacement chain - one
 *   `assigned` link behind one `replaced` - is earned through `POST /rfid-assignments/:id/replace` and
 *   compared the same way, which is what shows the hiding is blind to a credential's history.
 * - **the refusal runs on the locked row, past a pre-read that still answers.** `assign` resolves the
 *   number through an *unfiltered* `students` read (repository.ts:839) - the hiding does not hide a
 *   number from the officer's box - and the `FOR UPDATE` row under it is what carries `deleted_at`.
 *   The fake cannot show that pair at all: its pre-read and its check are the same array filter.
 * - **the register's read is not the roster's.** `assignmentList` joins `students` with no `deleted_at`
 *   predicate (repository.ts:1212), so the same student is 404 to `/students/:id` and a named,
 *   `verified`, `assigned` row to `/rfid-assignments`. Both halves belong in one test, because the
 *   claim is about which surface the hiding reaches.
 *
 * `rh_sti_id_rfid_test` never resets, so every assertion here is about a row this test created, addressed
 * by its own id - and the one statement that could destroy a row it did not create (the bare `DELETE
 * FROM students`, kept from the old file because it is still the schema's answer and still the reason
 * the soft path is the only route that works over a credential) runs inside a transaction that is rolled
 * back and is read back afterwards.
 *
 * What is *not* claimed here: that an erased student's credential can be destroyed by this route. It
 * cannot - a withdrawal deletes nothing - and the erase that does take the plastic, with the
 * dependant-first order and the `app.erase_rfid_of` exemption, is
 * `backend/test-integration-rfid/student-erasure-integration.test.ts`.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_rfid_test')) {
    throw new Error(`Refusing to withdraw tagged students against "${name}".`);
  }
});

type Row = Record<string, unknown>;

function remove(studentId: string, token: string) {
  return request(app)
    .delete(`${API}/students/${studentId}`)
    .set('Authorization', `Bearer ${token}`);
}

function restore(studentId: string, token: string) {
  return request(app)
    .post(`${API}/students/${studentId}/restore`)
    .set('Authorization', `Bearer ${token}`);
}

function shelf(token: string, query = '') {
  return request(app)
    .get(`${API}/account-deletions${query}`)
    .set('Authorization', `Bearer ${token}`);
}

/** The assignment ledger - people, not plastic - which is the read the hiding does not reach. */
function assignments(token: string, query = '') {
  return request(app)
    .get(`${API}/rfid-assignments${query}`)
    .set('Authorization', `Bearer ${token}`);
}

/** A card this test registered through the desk's own route, so its attribution is the API's. */
async function freshCard(admin: { token: string }): Promise<{ id: string; uid: string }> {
  const uid = nextUid();
  const response = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ uid });

  if (response.status !== 201) {
    throw new Error(
      `Card registration failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }

  return { id: String(response.body.card.id), uid };
}

/** The office's own tagging: the number off the roster card, the plastic off the shelf. */
async function assign(
  admin: { token: string },
  values: { studentNumber: string; cardId?: string; uid?: string },
) {
  return request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send(values);
}

async function replace(
  admin: { token: string },
  assignmentId: string,
  values: { studentId: string; uid: string },
) {
  return request(app)
    .post(`${API}/rfid-assignments/${assignmentId}/replace`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send(values);
}

/** The office's own end of a credential, so a test that wants no live assignment does not need new plastic. */
function retire(admin: { token: string }, assignmentId: string) {
  return request(app)
    .post(`${API}/rfid-assignments/${assignmentId}/retire`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send();
}

async function countOf(table: string, where: Row): Promise<number> {
  const rows = await testKnex(table).where(where).count('id as count');
  return Number((rows[0] as { count: string | number }).count);
}

/**
 * A student the office has tagged, and the plastic they hold.
 *
 * Verified first, because the register refuses a credential for an account it has not judged: a
 * refusal that follows a withdrawal has to be the withdrawal's doing and not the pending status's.
 * The card is registered and the credential assigned through the two routes, so the row the hiding
 * is measured against is one the API wrote.
 *
 * `replacements` chains that credential - the predecessor stays, closed as `replaced` - which is the
 * history the second case compares column for column. `retire` ends the live link through the
 * assignment's own button, which leaves a student whose *only* remaining row is closed and who is
 * therefore eligible for a fresh credential: the refusal such a test then reads can only be the
 * withdrawal's.
 */
async function taggedStudent(options: { replacements?: number; retire?: boolean } = {}): Promise<{
  student: RegisteredStudent;
  admin: { id: string; email: string; token: string };
  assignmentIds: string[];
  cardIds: string[];
}> {
  const admin = await seedAdmin(app, await nextEmail('registrar'));
  const student = await registerStudent(app, {
    email: await nextEmail('rfid'),
    studentNumber: await nextStudentNumber(),
  });
  await verifyStudent(app, admin.token, student.studentId);

  const first = await freshCard(admin);
  const assigned = await assign(admin, { studentNumber: student.studentNumber, cardId: first.id });

  if (assigned.status !== 201) {
    throw new Error(`Tagging failed: ${assigned.status} ${JSON.stringify(assigned.body)}`);
  }

  const assignmentIds = [String(assigned.body.assignment.id)];
  const cardIds = [first.id];

  for (let step = 0; step < (options.replacements ?? 0); step += 1) {
    const next = await freshCard(admin);
    const swapped = await replace(admin, assignmentIds[assignmentIds.length - 1]!, {
      studentId: student.studentId,
      uid: next.uid,
    });

    if (swapped.status !== 200) {
      throw new Error(`Replacement failed: ${swapped.status} ${JSON.stringify(swapped.body)}`);
    }

    assignmentIds.push(String(swapped.body.assignment.id));
    cardIds.push(next.id);
  }

  if (options.retire === true) {
    const ended = await retire(admin, assignmentIds[assignmentIds.length - 1]!);

    if (ended.status !== 200) {
      throw new Error(`Retirement failed: ${ended.status} ${JSON.stringify(ended.body)}`);
    }
  }

  return { student, admin, assignmentIds, cardIds };
}

/**
 * A statement run to be seen, then unwound.
 *
 * This project keeps what it is given, so a probe that destroyed a row would leave the next run
 * without it - and the statement below is expected to be refused by PostgreSQL anyway. The rollback is
 * what turns "the constraint stopped it" from an assumption into a measurement: the row is read back
 * afterwards, and it is there because nothing was committed.
 */
async function probe(run: (trx: Knex.Transaction) => Promise<unknown>): Promise<unknown> {
  const trx = await testKnex.transaction();
  let error: unknown = null;

  try {
    await run(trx);
  } catch (cause) {
    error = cause;
  }

  await trx.rollback();
  return error;
}

describe('the hiding, measured against the register', () => {
  it('withdraws a tagged student and retires nothing', async () => {
    const held = await taggedStudent();
    const assignmentBefore = await snapshotRow('rfid_assignments', held.assignmentIds[0]!);
    const cardBefore = await snapshotRow('rfid_cards', held.cardIds[0]!);

    // The refusal this file existed to prove is gone: an account with a live credential on it is
    // withdrawn the same as an account with nothing, because a withdrawal destroys no rows and so no
    // row can hold it.
    expect((await remove(held.student.studentId, held.admin.token)).status).toBe(204);

    expect(await snapshotRow('rfid_assignments', held.assignmentIds[0]!)).toEqual(assignmentBefore);
    expect(await snapshotRow('rfid_cards', held.cardIds[0]!)).toEqual(cardBefore);

    expect(assignmentBefore).toMatchObject({
      status: 'assigned',
      student_id: held.student.studentId,
    });
    expect(cardBefore).toMatchObject({ stock_status: 'assigned' });

    const roster = await testKnex('students')
      .where({ id: held.student.studentId })
      .first<Row>('deleted_at');
    expect(roster?.deleted_at).toBeInstanceOf(Date);

    const ledger = await testKnex('account_deletions')
      .where({ student_id: held.student.studentId })
      .first<Row>('deleted_by_role', 'account_status');
    expect(ledger).toMatchObject({ deleted_by_role: 'admin', account_status: 'verified' });
  });

  it('lists the newest withdrawal with a way back, over the assignment it left live', async () => {
    const held = await taggedStudent();
    expect((await remove(held.student.studentId, held.admin.token)).status).toBe(204);

    // Newest first, and this row was written moments ago, so the entry is the head of the shelf no
    // matter how many withdrawals the other files of this project left behind. `restorable` is the
    // column the shelf's buttons read, and here it is answering across a credential: the roster row
    // the Restore uncovers is the one the register is naming.
    const response = await shelf(held.admin.token);
    expect(response.status).toBe(200);
    expect(response.body.items[0]).toMatchObject({
      studentId: held.student.studentId,
      studentNumber: held.student.studentNumber,
      accountStatus: 'verified',
      restorable: true,
    });

    expect((await restore(held.student.studentId, held.admin.token)).status).toBe(200);
    expect(
      await testKnex('students').where({ id: held.student.studentId }).first<Row>('deleted_at'),
    ).toMatchObject({ deleted_at: null });
    expect(await snapshotRow('rfid_assignments', held.assignmentIds[0]!)).toMatchObject({
      status: 'assigned',
    });
  });

  it('leaves a replacement chain untouched, both links and both cards', async () => {
    const held = await taggedStudent({ replacements: 1 });
    const [oldId, newId] = held.assignmentIds as [string, string];
    const [oldCardId, newCardId] = held.cardIds as [string, string];

    const oldAssignment = await snapshotRow('rfid_assignments', oldId);
    const newAssignment = await snapshotRow('rfid_assignments', newId);
    const oldCard = await snapshotRow('rfid_cards', oldCardId);
    const newCard = await snapshotRow('rfid_cards', newCardId);

    expect(oldAssignment).toMatchObject({ status: 'replaced' });
    expect(newAssignment).toMatchObject({
      status: 'assigned',
      replacement_of_assignment_id: oldId,
    });
    expect(oldCard).toMatchObject({ stock_status: 'retired' });

    expect((await remove(held.student.studentId, held.admin.token)).status).toBe(204);

    // Two rows, the older one already closed by the office's own hand, and the hiding read neither.
    // A guard that counted live credentials only could not have distinguished these; the withdrawal
    // does not need to, because it changes nothing outside `students.deleted_at` and the login.
    expect(await snapshotRow('rfid_assignments', oldId)).toEqual(oldAssignment);
    expect(await snapshotRow('rfid_assignments', newId)).toEqual(newAssignment);
    expect(await snapshotRow('rfid_cards', oldCardId)).toEqual(oldCard);
    expect(await snapshotRow('rfid_cards', newCardId)).toEqual(newCard);

    expect(await countOf('rfid_assignments', { student_id: held.student.studentId })).toBe(2);
  });
});

describe('the register is closed to a hidden student', () => {
  it('refuses to tag a withdrawn student, naming the withdrawal rather than the plastic', async () => {
    // The live link is retired first, through the office's own button, so nothing but the hiding
    // stands between this student and a new credential.
    const held = await taggedStudent({ retire: true });
    expect((await remove(held.student.studentId, held.admin.token)).status).toBe(204);

    const spare = await freshCard(held.admin);
    const response = await assign(held.admin, {
      studentNumber: held.student.studentNumber,
      cardId: spare.id,
    });

    // The number resolves - the pre-read that produces the lock address is unfiltered on purpose,
    // since the officer is holding the roster card - and the locked row is what refuses.
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ERROR_CODES.rfidStudentNotEligible);
    expect(response.body.error.message).toContain('has been withdrawn');

    expect(await countOf('rfid_assignments', { student_id: held.student.studentId })).toBe(1);
    expect(await snapshotRow('rfid_cards', spare.id)).toMatchObject({ stock_status: 'in_stock' });
  });

  it('refuses to replace the credential of a withdrawn student', async () => {
    const held = await taggedStudent();
    expect((await remove(held.student.studentId, held.admin.token)).status).toBe(204);

    const spare = await freshCard(held.admin);
    const response = await replace(held.admin, held.assignmentIds[0]!, {
      studentId: held.student.studentId,
      uid: spare.uid,
    });

    // Same refusal on the other write that ends a credential. The office cannot use a withdrawal to
    // quietly re-issue a hidden student's tag: the predecessor stays `assigned`, and the row that
    // would have chained to it is never written.
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ERROR_CODES.rfidStudentNotEligible);

    expect(await snapshotRow('rfid_assignments', held.assignmentIds[0]!)).toMatchObject({
      status: 'assigned',
    });
    expect(await countOf('rfid_assignments', { student_id: held.student.studentId })).toBe(1);
    expect(await snapshotRow('rfid_cards', spare.id)).toMatchObject({ stock_status: 'in_stock' });
  });

  it('gives the eligibility back on a restore, and writes the credential then', async () => {
    const held = await taggedStudent({ retire: true });
    expect((await remove(held.student.studentId, held.admin.token)).status).toBe(204);

    const spare = await freshCard(held.admin);
    expect((await restore(held.student.studentId, held.admin.token)).status).toBe(200);

    const response = await assign(held.admin, {
      studentNumber: held.student.studentNumber,
      cardId: spare.id,
    });

    // The order the shelf's second button is for: the student comes back and the office can tag them
    // again, so `deleted_at` is the whole of the refusal rather than a status the register remembers.
    expect(response.status).toBe(201);
    expect(await countOf('rfid_assignments', { rfid_card_id: spare.id })).toBe(1);
    expect(await snapshotRow('rfid_cards', spare.id)).toMatchObject({ stock_status: 'assigned' });
  });
});

describe('which surface the hiding reaches', () => {
  it('still names the holder in the assignment ledger the roster no longer lists', async () => {
    const held = await taggedStudent();
    expect((await remove(held.student.studentId, held.admin.token)).status).toBe(204);

    const byStudent = await assignments(held.admin.token, `?studentId=${held.student.studentId}`);

    expect(byStudent.status).toBe(200);
    expect(byStudent.body.items).toHaveLength(1);
    expect(byStudent.body.items[0]).toMatchObject({
      id: held.assignmentIds[0],
      studentId: held.student.studentId,
      studentNumber: held.student.studentNumber,
      studentName: 'Juan Dela Cruz',
      accountStatus: 'verified',
      status: 'assigned',
    });

    // The search box the counter uses is the same read, and the roster row is still the row it joins.
    const bySearch = await assignments(
      held.admin.token,
      `?search=${encodeURIComponent(held.student.studentNumber)}`,
    );
    expect(bySearch.body.total).toBeGreaterThanOrEqual(1);

    // The same id, refused by the roster and answered by the register - which is the ruling, not an
    // oversight: the office has to be able to find whose tag is still walking around.
    const record = await request(app)
      .get(`${API}/students/${held.student.studentId}`)
      .set('Authorization', `Bearer ${held.admin.token}`);
    expect(record.status).toBe(404);
  });

  it('is refused by the foreign key when the route is skipped, unlike the card beside it', async () => {
    const held = await taggedStudent();

    const error = await probe((trx) =>
      trx('students').where({ id: held.student.studentId }).delete(),
    );

    expect(sqlErrorCode(error)).toBe('23503');
    expect(String((error as Error).message)).toContain('rfid_assignments_student_id_fkey');

    // The statement was refused rather than rolled back, which is the difference between this row and
    // `id_records`, whose `student_id` carries no key by decision. It is also the reason the soft path
    // exists: the hiding is the only way off the roster that the schema lets through with a credential
    // still on the student.
    expect(await countOf('students', { id: held.student.studentId })).toBe(1);
    expect(await countOf('rfid_assignments', { id: held.assignmentIds[0]! })).toBe(1);
  });
});
