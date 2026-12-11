import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import { makeLiveApp, registerStudent, seedAdmin } from '../test-integration/support/live-app.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';
import {
  endAssignment,
  expectConstraint,
  expectForeignKey,
  expectUnique,
  insertAssignment,
  insertCard,
  snapshotRow,
} from './support/rfid-db.js';

/**
 * Phase 6D G1 - the constraints the RFID tables declare, applied by PostgreSQL.
 *
 * The guards are the subject of `rfid-guards-integration.test.ts`, and they fire first: a BEFORE ROW
 * trigger answers before any CHECK or index sees the tuple. That ordering is what makes this file
 * worth having separately, because most of what is asserted below is a statement the guard *permits*
 * and the table then refuses - an assignment ended as `retired` with no capacity recorded, a card
 * whose stock status is a word the vocabulary does not contain, a second live assignment for one
 * student. Only the database can hold those lines, and the service that arrives in G2 will be written
 * against the shape they describe.
 *
 * Three of the refusals here are also the only evidence that a rule is enforced by the shape the
 * design chose rather than by something convenient:
 *
 * - the two one-live rules are partial unique **indexes**, so the reported name is the index's name.
 *   A plain unique constraint could not have said "while assigned" and the ledger would then have had
 *   to refuse every replacement ever issued;
 * - `rfid_cards_uid_normalized_unique` is a named UNIQUE constraint, and rule 6 lives nowhere else,
 *   so a registration path that skips its own pre-check still cannot hand a used UID to a second card;
 * - the three RESTRICT keys report the default names an inline `REFERENCES` produces. Asserting those
 *   strings is what shows the keys were declared the way the register was specified, not added later
 *   under a hand-chosen name.
 *
 * `rfid_assignments_assigned_by_role_admin` is in this file as the one CHECK that SQL cannot reach:
 * the INSERT guard demands the capacity, the UPDATE whitelist refuses to change it, and the nested
 * exception refuses to blank it. The test does not pretend to violate it; it records which answer
 * arrives instead, because "unreachable" and "untested" are different claims and only one of them is
 * evidence.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

async function newStudent(): Promise<string> {
  const student = await registerStudent(app, {
    email: await nextEmail('student'),
    studentNumber: await nextStudentNumber(),
  });
  return student.studentId;
}

async function newAdmin(): Promise<{ id: string }> {
  return seedAdmin(app, await nextEmail('registrar'));
}

describe('the two rules that only a partial unique index can state', () => {
  it('refuses to put one card in two hands at once', async () => {
    const admin = await newAdmin();
    const cardId = await insertCard({ registeredBy: admin.id });
    const secondStudent = await newStudent();

    await insertAssignment({ cardId, studentId: await newStudent(), assignedBy: admin.id });

    await expectUnique(
      () => insertAssignment({ cardId, studentId: secondStudent, assignedBy: admin.id }),
      'rfid_assignments_one_live_per_card',
    );
  });

  it('refuses a student a second live credential', async () => {
    const admin = await newAdmin();
    const studentId = await newStudent();
    const firstCard = await insertCard({ registeredBy: admin.id });
    const secondCard = await insertCard({ registeredBy: admin.id });

    await insertAssignment({ cardId: firstCard, studentId, assignedBy: admin.id });

    await expectUnique(
      () => insertAssignment({ cardId: secondCard, studentId, assignedBy: admin.id }),
      'rfid_assignments_one_live_per_student',
    );
  });

  it('permits both again the moment the first assignment has ended', async () => {
    const admin = await newAdmin();
    const studentId = await newStudent();
    const cardId = await insertCard({ registeredBy: admin.id });
    const first = await insertAssignment({ cardId, studentId, assignedBy: admin.id });

    await endAssignment(first, 'replaced');

    const second = await insertAssignment({
      cardId,
      studentId,
      assignedBy: admin.id,
      replacementOf: first,
    });

    const row = await snapshotRow('rfid_assignments', second);
    expect(row.status).toBe('assigned');
    expect(row.replacement_of_assignment_id).toBe(first);
  });

  it('refuses a second card registered with a UID the register already holds', async () => {
    const uid = nextUid();
    await insertCard({ registeredBy: null, uid });

    await expectUnique(
      () => insertCard({ registeredBy: null, uid }),
      'rfid_cards_uid_normalized_unique',
    );
  });
});

describe('the coherence a row must keep to itself', () => {
  it('refuses an assignment that supersedes itself', async () => {
    const admin = await newAdmin();
    const selfId = randomUUID();
    const cardId = await insertCard({ registeredBy: admin.id });
    const studentId = await newStudent();

    await expectConstraint(
      () =>
        testKnex.raw(
          `INSERT INTO rfid_assignments
             (id, rfid_card_id, student_id, status, assigned_at, assigned_by, assigned_by_role,
              replacement_of_assignment_id)
           VALUES (?, ?, ?, 'assigned', now(), ?, 'admin', ?)`,
          [selfId, cardId, studentId, admin.id, selfId],
        ),
      'rfid_assignments_not_self',
    );
  });

  it('refuses a retired assignment with no retirement recorded', async () => {
    const admin = await newAdmin();
    const assignmentId = await insertAssignment({
      cardId: await insertCard({ registeredBy: admin.id }),
      studentId: await newStudent(),
      assignedBy: admin.id,
    });

    await expectConstraint(
      () => testKnex('rfid_assignments').where({ id: assignmentId }).update({ status: 'retired' }),
      'rfid_assignments_retired_pairing',
    );

    await expectConstraint(
      () =>
        testKnex('rfid_assignments')
          .where({ id: assignmentId })
          .update({ status: 'retired', retired_at: new Date() }),
      'rfid_assignments_retired_pairing',
    );

    expect((await snapshotRow('rfid_assignments', assignmentId)).status).toBe('assigned');
  });

  it('refuses a lost assignment with no loss recorded', async () => {
    const admin = await newAdmin();
    const assignmentId = await insertAssignment({
      cardId: await insertCard({ registeredBy: admin.id }),
      studentId: await newStudent(),
      assignedBy: admin.id,
    });

    await expectConstraint(
      () => testKnex('rfid_assignments').where({ id: assignmentId }).update({ status: 'lost' }),
      'rfid_assignments_lost_pairing',
    );
  });

  it('refuses retirement metadata on a card that has not been retired', async () => {
    const retiredAt = new Date();

    await expectConstraint(
      () =>
        testKnex('rfid_cards')
          .insert({
            uid_normalized: nextUid(),
            stock_status: 'in_stock',
            registered_at: new Date(),
            registered_by: null,
            registered_by_role: 'admin',
            retired_at: retiredAt,
          })
          .returning('id'),
      'rfid_cards_retired_pairing',
    );
  });

  it("refuses a stock status outside the register's vocabulary, and an assignment status outside the ledger's", async () => {
    const cardId = await insertCard({ registeredBy: null });

    await expectConstraint(
      () => testKnex('rfid_cards').where({ id: cardId }).update({ stock_status: 'unassigned' }),
      'rfid_cards_stock_status_valid',
    );

    const admin = await newAdmin();
    const assignmentId = await insertAssignment({
      cardId: await insertCard({ registeredBy: admin.id }),
      studentId: await newStudent(),
      assignedBy: admin.id,
    });

    await expectConstraint(
      () => testKnex('rfid_assignments').where({ id: assignmentId }).update({ status: 'voided' }),
      'rfid_assignments_status_valid',
    );
  });

  it('settles a registration capacity with one constraint, and refuses anything but admin', async () => {
    await expectConstraint(
      () =>
        testKnex('rfid_cards')
          .insert({
            uid_normalized: nextUid(),
            stock_status: 'in_stock',
            registered_at: new Date(),
            registered_by: null,
            registered_by_role: 'viewer',
          })
          .returning('id'),
      'rfid_cards_registered_by_role_admin',
    );

    await expectConstraint(
      () =>
        testKnex('rfid_cards')
          .insert({
            uid_normalized: nextUid(),
            stock_status: 'in_stock',
            registered_at: new Date(),
            registered_by: null,
            registered_by_role: null,
          })
          .returning('id'),
      'rfid_cards_registered_by_role_admin',
    );
  });

  it('answers a ledger role that is not admin with the guard, not the CHECK', async () => {
    const admin = await newAdmin();
    let reported: { code?: string; constraint?: string } | null = null;

    try {
      await testKnex('rfid_assignments').insert({
        rfid_card_id: await insertCard({ registeredBy: admin.id }),
        student_id: await newStudent(),
        status: 'assigned',
        assigned_at: new Date(),
        assigned_by: admin.id,
        assigned_by_role: 'viewer',
      });
    } catch (error) {
      reported = error as { code?: string; constraint?: string };
    }

    if (!reported) throw new Error('Expected the ledger to refuse a non-admin capacity.');

    expect(reported.code).toBe('23514');
    expect(
      reported.constraint,
      `the write guard answers first, so no constraint name should reach the client: ${String(reported.constraint)}`,
    ).toBeUndefined();
  });
});

describe('the delete rules the register declares', () => {
  it('refuses an assignment pointing at a card that was never registered', async () => {
    const admin = await newAdmin();
    const studentId = await newStudent();

    await expectForeignKey(
      () => insertAssignment({ cardId: randomUUID(), studentId, assignedBy: admin.id }),
      'rfid_assignments_rfid_card_id_fkey',
    );
  });

  it('refuses an assignment pointing at a predecessor that does not exist', async () => {
    const admin = await newAdmin();
    const cardId = await insertCard({ registeredBy: admin.id });
    const studentId = await newStudent();

    await expectForeignKey(
      () =>
        insertAssignment({
          cardId,
          studentId,
          assignedBy: admin.id,
          replacementOf: randomUUID(),
        }),
      'rfid_assignments_replacement_of_assignment_id_fkey',
    );
  });

  it('refuses a card registered by an account that does not exist', async () => {
    await expectForeignKey(
      () => insertCard({ registeredBy: randomUUID() }),
      'rfid_cards_registered_by_fkey',
    );
  });

  it('refuses to delete a student the ledger has ever named, live or ended', async () => {
    const admin = await newAdmin();
    const studentId = await newStudent();
    const liveId = await insertAssignment({
      cardId: await insertCard({ registeredBy: admin.id }),
      studentId,
      assignedBy: admin.id,
    });

    await expectForeignKey(
      () => testKnex('students').where({ id: studentId }).del(),
      'rfid_assignments_student_id_fkey',
    );

    await endAssignment(liveId, 'replaced');

    await expectForeignKey(
      () => testKnex('students').where({ id: studentId }).del(),
      'rfid_assignments_student_id_fkey',
    );

    expect((await snapshotRow('rfid_assignments', liveId)).status).toBe('replaced');
  });

  it('keeps a card that an assignment names, because the ledger points at it with RESTRICT', async () => {
    const admin = await newAdmin();
    const uid = nextUid();
    const cardId = await insertCard({ registeredBy: admin.id, uid });
    await insertAssignment({ cardId, studentId: await newStudent(), assignedBy: admin.id });

    // The card's own DELETE guard answers before the foreign key can, which is the honest result:
    // two independent rules both refuse, and the register never gets to find out what RESTRICT would
    // have said. Asserting the guard's refusal here is what records the ordering rather than hiding it.
    let reported: { code?: string } | null = null;
    try {
      await testKnex('rfid_cards').where({ id: cardId }).del();
    } catch (error) {
      reported = error as { code?: string };
    }

    if (!reported) throw new Error('Expected the register to refuse the deletion of a card.');
    expect(reported.code).toBe('23514');
    expect((await snapshotRow('rfid_cards', cardId)).uid_normalized).toBe(uid);
  });
});
