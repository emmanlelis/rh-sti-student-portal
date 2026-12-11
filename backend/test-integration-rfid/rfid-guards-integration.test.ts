import type { Express } from 'express';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import { makeLiveApp, registerStudent, seedAdmin } from '../test-integration/support/live-app.js';
import { nextEmail, nextStudentNumber } from './support/ids.js';
import { runNestedProbe } from './support/rfid-nested-probe.js';
import {
  countRows,
  endAssignment,
  exceptColumn,
  expectGuardRefusal,
  expectRefusal,
  insertAssignment,
  insertCard,
  retireCard,
  setStockStatus,
  snapshotRow,
  type Row,
} from './support/rfid-db.js';

/**
 * Phase 6D G1 - the RFID write guards and truncate guards, executed by PostgreSQL.
 *
 * `backend/test/rfid-schema-contract.test.ts` reads these two migrations as text and proves that the
 * rules are stated - the whitelist, the fail-closed comparison, the singular nested exception, the
 * four born-live conditions, the asymmetry of the rollbacks. What only a real server answers is the
 * behaviour those words describe:
 *
 * - whether the comparison actually trips on a column nobody listed, which is what makes it
 *   fail-closed rather than fail-open. `created_at` and `id` are the tripwires: nothing about them is
 *   dramatic, and an UPDATE that touches either must be refused today and must still be refused after
 *   somebody adds a column and forgets to read this file;
 * - whether a born-live INSERT really needs all four conditions, and whether the nullable
 *   `assigned_by` reaches that rule through the trigger rather than through a CHECK that would later
 *   refuse the very `ON DELETE SET NULL` the column has to survive;
 * - whether `pg_trigger_depth() > 1` admits exactly the referential blanking it names and nothing
 *   else, measured in both directions: a one-column nested blank that must pass, and a two-column
 *   nested rewrite of the same shape that must not;
 * - whether PostgreSQL's referential actions really do arrive as separate passes. Five columns across
 *   the two tables are blanked by `ON DELETE SET NULL`, and the ruling is that each gets its own case:
 *   the actor column goes NULL, its role snapshot stays, every other column stays, and `updated_at`
 *   legitimately moves, because that row genuinely was updated;
 * - whether the truncate guards read their own table and refuse a `CASCADE` path as firmly as a direct
 *   one, with both tables' counts unchanged afterwards;
 * - whether `DELETE` is refused at every depth, which no comparison over `OLD` and `NEW` can express
 *   and which no `ON DELETE RESTRICT` covers, because a foreign key only speaks for the row pointed at.
 *
 * Nothing here is undone and nothing here is reset: `rh_sti_id_rfid_test` accumulates, so every
 * assertion is about a row this test created and read back by primary key, never about a count of the
 * table. The one count asserted is the count that must not move when a `TRUNCATE` is refused, and it
 * is compared to itself rather than to an expected number.
 *
 * Two things this file cannot do, and says so instead of pretending:
 *
 * - it cannot show that an empty RFID table permits `TRUNCATE`, because after this project's first
 *   test those tables are never empty again. That path is proven live by the shared suite, whose
 *   `resetTestData` names both RFID tables in its `TRUNCATE ... RESTART IDENTITY CASCADE` and runs
 *   before every test of every file in it - and which would fail with 23514 the moment a guard
 *   learned to refuse an empty table;
 * - it does not create the database. Provisioning belongs to the administrator (database/SETUP.md),
 *   and `support/rfid-env.ts` refuses any target but `rh_sti_id_rfid_test` before a single statement
 *   of this file commits anything.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

function timeOf(value: unknown): number {
  if (!(value instanceof Date)) throw new Error(`Expected a timestamp, got ${String(value)}.`);
  return value.getTime();
}

/** A student with an identity this accumulating database has not already seen. */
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

async function cardOf(adminId: string | null): Promise<string> {
  return insertCard({ registeredBy: adminId });
}

async function liveAssignment(adminId: string, studentId: string): Promise<string> {
  return insertAssignment({ cardId: await cardOf(adminId), studentId, assignedBy: adminId });
}

/** The shape every blanking case is stated in: one column NULL, one stamp moved, nothing else. */
function expectOnlyActorBlanked(
  before: Row,
  after: Row,
  actorColumn: string,
  actorId: string,
): void {
  expect(before[actorColumn], `${actorColumn} should have been attributed first`).toBe(actorId);
  expect(after[actorColumn], `${actorColumn} should have been blanked`).toBeNull();
  expect(exceptColumn(after, actorColumn, 'updated_at')).toEqual(
    exceptColumn(before, actorColumn, 'updated_at'),
  );
  expect(timeOf(after.updated_at) > timeOf(before.updated_at)).toBe(true);
}

describe('what the register refuses to rewrite', () => {
  it('refuses to delete a card, which no foreign key could', async () => {
    const admin = await newAdmin();
    const cardId = await cardOf(admin.id);
    const before = await snapshotRow('rfid_cards', cardId);

    await expectGuardRefusal(
      () => testKnex('rfid_cards').where({ id: cardId }).del(),
      'a card that exists is retired or voided, never deleted.',
    );

    expect(await snapshotRow('rfid_cards', cardId)).toEqual(before);
  });

  it('refuses a rewrite of the UID, which is the whole of rule 6', async () => {
    const cardId = await cardOf(null);
    const before = await snapshotRow('rfid_cards', cardId);

    await expectGuardRefusal(
      () =>
        testKnex('rfid_cards')
          .where({ id: cardId })
          .update({ uid_normalized: 'AABBCCDDEEFF001122334455' }),
      'rfid_cards columns are not editable once written (changed: uid_normalized)',
    );

    expect(await snapshotRow('rfid_cards', cardId)).toEqual(before);
  });

  it('refuses to redate a card, which is the fail-closed comparison doing its job', async () => {
    const cardId = await cardOf(null);
    const before = await snapshotRow('rfid_cards', cardId);

    await expectGuardRefusal(
      () =>
        testKnex('rfid_cards')
          .where({ id: cardId })
          .update({ created_at: new Date(0) }),
      'rfid_cards columns are not editable once written (changed: created_at)',
    );

    expect(await snapshotRow('rfid_cards', cardId)).toEqual(before);
  });

  it('refuses to move a card to another primary key, the same tripwire on the other column', async () => {
    const cardId = await cardOf(null);
    const before = await snapshotRow('rfid_cards', cardId);

    await expectGuardRefusal(
      () =>
        testKnex('rfid_cards')
          .where({ id: cardId })
          .update({ id: '00000000-0000-4000-8000-000000000001' }),
      'rfid_cards columns are not editable once written (changed: id)',
    );

    expect(await snapshotRow('rfid_cards', cardId)).toEqual(before);
  });

  it('allows the inventory edits the register was built to record', async () => {
    const admin = await newAdmin();
    const cardId = await cardOf(admin.id);

    await setStockStatus(cardId, 'assigned');
    await setStockStatus(cardId, 'lost');
    expect((await snapshotRow('rfid_cards', cardId)).stock_status).toBe('lost');

    // The owner's ruling of 2026-11-23 un-froze `lost`, and this is the guard admitting it: found
    // plastic goes back on the shelf. `disabled` gained its second door on 2026-11-24 - out to
    // `in_stock`, since Re-instate returns plastic to the drawer rather than to the name it was cut
    // for - so the walk ends on the shelf instead of back on a student.
    await setStockStatus(cardId, 'in_stock');
    await setStockStatus(cardId, 'assigned');
    await setStockStatus(cardId, 'disabled');
    await setStockStatus(cardId, 'in_stock');
    expect((await snapshotRow('rfid_cards', cardId)).stock_status).toBe('in_stock');

    const retiredId = await cardOf(admin.id);
    await retireCard(retiredId, admin.id);
    const retired = await snapshotRow('rfid_cards', retiredId);
    expect(retired.stock_status).toBe('retired');
    expect(retired.retired_by).toBe(admin.id);
    expect(retired.retired_by_role).toBe('admin');
    expect(retired.retired_at instanceof Date).toBe(true);
  });

  it('refuses the moves that would put a live card on the shelf, or undo a retirement', async () => {
    const admin = await newAdmin();

    // One ending is terminal. What changed on 2026-11-24 is that `voided` joined `lost` in having an
    // exit, so the test that used to sweep both together now names each door it does not have.
    const retiredId = await cardOf(admin.id);
    await retireCard(retiredId, admin.id);
    await expectGuardRefusal(
      () => setStockStatus(retiredId, 'in_stock'),
      'a retired card is not given another status',
    );

    // A void is the office losing confidence in plastic it wrote off, and the correction is the same
    // row put away again - not a new assignment, not a retirement, not a loss of standing.
    const voidId = await cardOf(admin.id);
    await setStockStatus(voidId, 'voided');
    for (const next of ['retired', 'lost', 'assigned']) {
      await expectGuardRefusal(
        () => setStockStatus(voidId, next),
        'a voided card returns to in_stock or stays voided',
      );
    }
    await setStockStatus(voidId, 'in_stock');
    expect((await snapshotRow('rfid_cards', voidId)).stock_status).toBe('in_stock');

    // A lost card has exactly one way out too, and the refusals are here rather than in a service that
    // has to remember them. Assigning found plastic straight to a name, without the shelf between,
    // is the move that would let an office skip the mark-found write.
    const lostId = await cardOf(admin.id);
    await setStockStatus(lostId, 'lost');
    for (const next of ['assigned', 'retired', 'disabled']) {
      await expectGuardRefusal(
        () => setStockStatus(lostId, next),
        'a lost card returns to in_stock or stays lost',
      );
    }
    expect((await snapshotRow('rfid_cards', lostId)).stock_status).toBe('lost');

    // `disabled` is a statement about the plastic, so the owner's ruling of 2026-11-24 lets shelf
    // plastic carry it, and its way out is the shelf - the live ledger row that names a worn card is
    // closed by the reinstate write itself, which is why the edge is safe to open. Back into a name is
    // the edge that got removed, and the refusals below are the ones that stayed.
    const spareId = await cardOf(admin.id);
    await setStockStatus(spareId, 'disabled');
    await setStockStatus(spareId, 'in_stock');
    expect((await snapshotRow('rfid_cards', spareId)).stock_status).toBe('in_stock');

    const wornId = await cardOf(admin.id);
    await setStockStatus(wornId, 'assigned');
    await setStockStatus(wornId, 'disabled');
    for (const next of ['assigned', 'visitor_pass', 'voided']) {
      await expectGuardRefusal(
        () => setStockStatus(wornId, next),
        'a disabled card goes back on the shelf, is retired or is lost',
      );
    }

    // The two endings a switched-off card can still take, written the way their own tables insist:
    // `retired` carries its trio, so it goes through the retire write, and `lost` is the one status
    // whose only door is the shelf.
    await setStockStatus(wornId, 'lost');
    expect((await snapshotRow('rfid_cards', wornId)).stock_status).toBe('lost');

    const switchedId = await cardOf(admin.id);
    await setStockStatus(switchedId, 'disabled');
    await retireCard(switchedId, admin.id);
    expect((await snapshotRow('rfid_cards', switchedId)).stock_status).toBe('retired');
  });

  it('refuses to revise or clear the retirement moment, the retiree or the capacity', async () => {
    const admin = await newAdmin();
    const cardId = await cardOf(admin.id);
    await retireCard(cardId, admin.id);
    const retired = await snapshotRow('rfid_cards', cardId);

    const rewrites: Record<string, unknown>[] = [
      { retired_at: new Date(0) },
      { retired_at: null },
      { retired_by: null },
      { retired_by_role: 'viewer' },
    ];
    const fragments = [
      'rfid_cards.retired_at is written once and never rewritten.',
      'rfid_cards.retired_at is written once and never rewritten.',
      'rfid_cards.retired_by records who retired the card; only a referential action may blank it.',
      'rfid_cards.retired_by_role is written once and never rewritten.',
    ];

    for (let index = 0; index < rewrites.length; index += 1) {
      await expectGuardRefusal(
        () =>
          testKnex('rfid_cards')
            .where({ id: cardId })
            .update(rewrites[index] as Row),
        fragments[index] as string,
      );
    }

    expect(await snapshotRow('rfid_cards', cardId)).toEqual(retired);
  });

  it('refuses to blank a named registrant by hand, which only a departure may do', async () => {
    const admin = await newAdmin();
    const cardId = await cardOf(admin.id);

    await expectGuardRefusal(
      () => testKnex('rfid_cards').where({ id: cardId }).update({ registered_by: null }),
      'rfid_cards columns are not editable once written (changed: registered_by)',
    );
  });
});

describe('what the ledger refuses to rewrite', () => {
  it('insists that a new row is born live, attributed, and in the office', async () => {
    const admin = await newAdmin();
    const studentId = await newStudent();
    const legal = {
      rfid_card_id: await cardOf(admin.id),
      student_id: studentId,
      status: 'assigned',
      assigned_at: new Date(),
      assigned_by: admin.id,
      assigned_by_role: 'admin',
    };

    const born = await testKnex('rfid_assignments').insert(legal).returning('id');
    expect(String(born[0]?.id)).toHaveLength(36);

    const secondCard = await cardOf(admin.id);
    const illegal: Record<string, unknown>[] = [
      { status: 'replaced' },
      { assigned_at: null },
      { assigned_by: null },
      { assigned_by_role: null },
      { assigned_by_role: 'viewer' },
    ];

    for (const patch of illegal) {
      await expectGuardRefusal(
        () => testKnex('rfid_assignments').insert({ ...legal, ...patch, rfid_card_id: secondCard }),
        'a new rfid_assignments row is born live: status assigned, assigned_at, assigned_by and the admin capacity are all required.',
      );
    }
  });

  it('refuses to delete an assignment, which is the rule no foreign key carries', async () => {
    const admin = await newAdmin();
    const assignmentId = await liveAssignment(admin.id, await newStudent());
    const before = await snapshotRow('rfid_assignments', assignmentId);

    await expectGuardRefusal(
      () => testKnex('rfid_assignments').where({ id: assignmentId }).del(),
      'an assignment is replaced, retired or lost, never deleted.',
    );

    expect(await snapshotRow('rfid_assignments', assignmentId)).toEqual(before);
  });

  it('refuses to move an assignment between cards, students, or predecessors', async () => {
    const admin = await newAdmin();
    const studentId = await newStudent();
    const assignmentId = await liveAssignment(admin.id, studentId);
    const before = await snapshotRow('rfid_assignments', assignmentId);

    const otherCard = await cardOf(admin.id);
    const otherStudent = await newStudent();
    const predecessor = await liveAssignment(admin.id, otherStudent);

    const rewrites: Record<string, unknown>[] = [
      { rfid_card_id: otherCard },
      { student_id: otherStudent },
      { replacement_of_assignment_id: predecessor },
    ];
    const fragments = [
      'rfid_assignments columns are not editable once written (changed: rfid_card_id)',
      'rfid_assignments columns are not editable once written (changed: student_id)',
      'rfid_assignments columns are not editable once written (changed: replacement_of_assignment_id)',
    ];

    for (let index = 0; index < rewrites.length; index += 1) {
      await expectGuardRefusal(
        () =>
          testKnex('rfid_assignments')
            .where({ id: assignmentId })
            .update(rewrites[index] as Row),
        fragments[index] as string,
      );
    }

    expect(await snapshotRow('rfid_assignments', assignmentId)).toEqual(before);
  });

  it('refuses to redate a ledger row, the same tripwire on the other table', async () => {
    const admin = await newAdmin();
    const assignmentId = await liveAssignment(admin.id, await newStudent());

    await expectGuardRefusal(
      () =>
        testKnex('rfid_assignments')
          .where({ id: assignmentId })
          .update({ created_at: new Date(0) }),
      'rfid_assignments columns are not editable once written (changed: created_at)',
    );
  });

  it('ends an assignment the three legal ways and refuses a fourth status afterwards', async () => {
    const admin = await newAdmin();

    const replacedId = await liveAssignment(admin.id, await newStudent());
    await endAssignment(replacedId, 'replaced');
    expect((await snapshotRow('rfid_assignments', replacedId)).status).toBe('replaced');

    const successor = await insertAssignment({
      cardId: await cardOf(admin.id),
      studentId: await newStudent(),
      assignedBy: admin.id,
      replacementOf: replacedId,
    });
    expect((await snapshotRow('rfid_assignments', successor)).replacement_of_assignment_id).toBe(
      replacedId,
    );

    const lostId = await liveAssignment(admin.id, await newStudent());
    await endAssignment(lostId, 'lost', admin.id);

    const retiredId = await liveAssignment(admin.id, await newStudent());
    await endAssignment(retiredId, 'retired', admin.id);

    // All three refusals come from the guard's terminal-status branch, which reads OLD.status and
    // names it: `retired -> assigned` and `replaced -> assigned` are refused there, not by the
    // reactivation-specific sentence further down the function, which asks only for a non-live row
    // moving to `assigned` and is never reached for a terminal one. The rule under test - an ended
    // assignment stays ended - holds either way; this asserts the words the database actually speaks.
    await expectGuardRefusal(
      () => testKnex('rfid_assignments').where({ id: lostId }).update({ status: 'retired' }),
      'a lost assignment is not given another status; a new credential is a new row',
    );

    await expectGuardRefusal(
      () => testKnex('rfid_assignments').where({ id: retiredId }).update({ status: 'assigned' }),
      'a retired assignment is not given another status; a new credential is a new row',
    );

    await expectGuardRefusal(
      () => testKnex('rfid_assignments').where({ id: replacedId }).update({ status: 'assigned' }),
      'a replaced assignment is not given another status; a new credential is a new row',
    );
  });

  it('refuses to revise or clear an ending once it is written', async () => {
    const admin = await newAdmin();

    const lostId = await liveAssignment(admin.id, await newStudent());
    await endAssignment(lostId, 'lost', admin.id);
    const lost = await snapshotRow('rfid_assignments', lostId);

    const lostRewrites: Record<string, unknown>[] = [
      { lost_at: new Date(0) },
      { lost_by: null },
      { lost_by_role: 'viewer' },
    ];
    const lostFragments = [
      'rfid_assignments.lost_at is written once and never rewritten.',
      'rfid_assignments.lost_by records who reported the loss; only a referential action may blank it.',
      'rfid_assignments.lost_by_role is written once and never rewritten.',
    ];

    for (let index = 0; index < lostRewrites.length; index += 1) {
      await expectGuardRefusal(
        () =>
          testKnex('rfid_assignments')
            .where({ id: lostId })
            .update(lostRewrites[index] as Row),
        lostFragments[index] as string,
      );
    }

    const retiredId = await liveAssignment(admin.id, await newStudent());
    await endAssignment(retiredId, 'retired', admin.id);

    const retiredRewrites: Record<string, unknown>[] = [
      { retired_at: null },
      { retired_by: null },
      { retired_by_role: 'viewer' },
    ];
    const retiredFragments = [
      'rfid_assignments.retired_at is written once and never rewritten.',
      'rfid_assignments.retired_by records who ended the assignment; only a referential action may blank it.',
      'rfid_assignments.retired_by_role is written once and never rewritten.',
    ];

    for (let index = 0; index < retiredRewrites.length; index += 1) {
      await expectGuardRefusal(
        () =>
          testKnex('rfid_assignments')
            .where({ id: retiredId })
            .update(retiredRewrites[index] as Row),
        retiredFragments[index] as string,
      );
    }

    expect(await snapshotRow('rfid_assignments', lostId)).toEqual(lost);
  });
});

describe('the referential blanking the guards must survive', () => {
  it('blanks rfid_cards.registered_by and nothing else when the registrant leaves', async () => {
    const admin = await newAdmin();
    const cardId = await cardOf(admin.id);
    const before = await snapshotRow('rfid_cards', cardId);

    await testKnex('users').where({ id: admin.id }).del();

    expectOnlyActorBlanked(
      before,
      await snapshotRow('rfid_cards', cardId),
      'registered_by',
      admin.id,
    );
    expect((await snapshotRow('rfid_cards', cardId)).registered_by_role).toBe('admin');
  });

  it('blanks rfid_cards.retired_by and nothing else when the retiree leaves', async () => {
    const registrant = await newAdmin();
    const retiree = await newAdmin();
    const cardId = await cardOf(registrant.id);
    await retireCard(cardId, retiree.id);
    const before = await snapshotRow('rfid_cards', cardId);

    await testKnex('users').where({ id: retiree.id }).del();

    const after = await snapshotRow('rfid_cards', cardId);
    expectOnlyActorBlanked(before, after, 'retired_by', retiree.id);
    expect(after.retired_by_role).toBe('admin');
    expect(after.registered_by).toBe(registrant.id);
  });

  it('blanks rfid_assignments.assigned_by and nothing else when the assigner leaves', async () => {
    const admin = await newAdmin();
    const cardId = await cardOf(admin.id);
    const assignmentId = await insertAssignment({
      cardId,
      studentId: await newStudent(),
      assignedBy: admin.id,
    });
    const before = await snapshotRow('rfid_assignments', assignmentId);

    await testKnex('users').where({ id: admin.id }).del();

    expectOnlyActorBlanked(
      before,
      await snapshotRow('rfid_assignments', assignmentId),
      'assigned_by',
      admin.id,
    );
    expect((await snapshotRow('rfid_assignments', assignmentId)).assigned_by_role).toBe('admin');
    expect((await snapshotRow('rfid_cards', cardId)).registered_by).toBeNull();
  });

  it('blanks rfid_assignments.retired_by alone, leaving the row that named the assigner', async () => {
    const assigner = await newAdmin();
    const retiree = await newAdmin();
    const assignmentId = await insertAssignment({
      cardId: await cardOf(assigner.id),
      studentId: await newStudent(),
      assignedBy: assigner.id,
    });
    await endAssignment(assignmentId, 'retired', retiree.id);
    const before = await snapshotRow('rfid_assignments', assignmentId);

    await testKnex('users').where({ id: retiree.id }).del();

    const after = await snapshotRow('rfid_assignments', assignmentId);
    expectOnlyActorBlanked(before, after, 'retired_by', retiree.id);
    expect(after.assigned_by).toBe(assigner.id);
    expect(after.retired_by_role).toBe('admin');
  });

  it('blanks rfid_assignments.lost_by alone, leaving the reporting capacity behind', async () => {
    const assigner = await newAdmin();
    const reporter = await newAdmin();
    const assignmentId = await insertAssignment({
      cardId: await cardOf(assigner.id),
      studentId: await newStudent(),
      assignedBy: assigner.id,
    });
    await endAssignment(assignmentId, 'lost', reporter.id);
    const before = await snapshotRow('rfid_assignments', assignmentId);

    await testKnex('users').where({ id: reporter.id }).del();

    const after = await snapshotRow('rfid_assignments', assignmentId);
    expectOnlyActorBlanked(before, after, 'lost_by', reporter.id);
    expect(after.assigned_by).toBe(assigner.id);
    expect(after.lost_by_role).toBe('admin');
  });

  it('takes two passes rather than one batch when one departure erases two attributions', async () => {
    const admin = await newAdmin();
    const cardId = await cardOf(admin.id);
    await retireCard(cardId, admin.id);
    const cardBefore = await snapshotRow('rfid_cards', cardId);

    const assignmentId = await liveAssignment(admin.id, await newStudent());
    await endAssignment(assignmentId, 'retired', admin.id);
    const ledgerBefore = await snapshotRow('rfid_assignments', assignmentId);

    await testKnex('users').where({ id: admin.id }).del();

    const cardAfter = await snapshotRow('rfid_cards', cardId);
    expect(cardAfter.registered_by).toBeNull();
    expect(cardAfter.retired_by).toBeNull();
    expect(cardAfter.registered_by_role).toBe('admin');
    expect(cardAfter.retired_by_role).toBe('admin');
    expect(exceptColumn(cardAfter, 'registered_by', 'retired_by', 'updated_at')).toEqual(
      exceptColumn(cardBefore, 'registered_by', 'retired_by', 'updated_at'),
    );

    const ledgerAfter = await snapshotRow('rfid_assignments', assignmentId);
    expect(ledgerAfter.assigned_by).toBeNull();
    expect(ledgerAfter.retired_by).toBeNull();
    expect(ledgerAfter.assigned_by_role).toBe('admin');
    expect(ledgerAfter.retired_by_role).toBe('admin');
    expect(ledgerAfter.status).toBe('retired');
    expect(exceptColumn(ledgerAfter, 'assigned_by', 'retired_by', 'updated_at')).toEqual(
      exceptColumn(ledgerBefore, 'assigned_by', 'retired_by', 'updated_at'),
    );
  });

  it('admits a one-column nested rewrite and refuses a two-column one of the same shape', async () => {
    const admin = await newAdmin();

    const single = await cardOf(admin.id);
    await runNestedProbe('one_column', single);
    const afterSingle = await snapshotRow('rfid_cards', single);
    expect(afterSingle.registered_by).toBeNull();
    expect(afterSingle.registered_by_role).toBe('admin');

    const double = await cardOf(admin.id);
    await retireCard(double, admin.id);
    const beforeDouble = await snapshotRow('rfid_cards', double);

    await expectGuardRefusal(
      () => runNestedProbe('two_columns', double),
      'rfid_cards may only be edited inside this table by the office; a referential action may blank exactly one of registered_by or retired_by',
    );

    expect(await snapshotRow('rfid_cards', double)).toEqual(beforeDouble);
  });
});

describe('what the truncate guards refuse', () => {
  it('refuses a direct truncate of either table while it holds evidence', async () => {
    // One row in each table, staged here rather than assumed from the file's earlier cases, so this
    // test also answers when it is the only one run. Both guards refuse only a non-empty table.
    const admin = await newAdmin();
    const assignmentId = await liveAssignment(admin.id, await newStudent());
    const cardId = await cardOf(admin.id);

    const cardsBefore = await countRows('rfid_cards');
    const assignmentsBefore = await countRows('rfid_assignments');

    // Two protections answer, and which one speaks is set by the order PostgreSQL does its work in,
    // not by this register. The ledger references the register, so a bare truncate of the register is
    // stopped by the dependency check - 0A000, before the register's own statement trigger is reached.
    // The ledger references nothing outside itself, so there the guard is what refuses. Either way the
    // statement does not run; the row identities and the counts below are the proof.
    await expectRefusal(
      () => testKnex.raw('TRUNCATE rfid_cards'),
      '0A000',
      'cannot truncate a table referenced in a foreign key constraint',
    );

    await expectGuardRefusal(
      () => testKnex.raw('TRUNCATE rfid_assignments'),
      'rfid_assignments holds assignment evidence and cannot be truncated. Replace, retire or report the loss instead.',
    );

    expect(await snapshotRow('rfid_cards', cardId)).toBeTruthy();
    expect(await snapshotRow('rfid_assignments', assignmentId)).toBeTruthy();
    expect(await countRows('rfid_cards')).toBe(cardsBefore);
    expect(await countRows('rfid_assignments')).toBe(assignmentsBefore);
  });

  it('refuses the CASCADE path and leaves both tables exactly as they were', async () => {
    const cardsBefore = await countRows('rfid_cards');
    const assignmentsBefore = await countRows('rfid_assignments');
    expect(cardsBefore > 0).toBe(true);
    expect(assignmentsBefore > 0).toBe(true);

    // CASCADE locks the ledger as well as the register, so both statement-level guards are in
    // reach and PostgreSQL gives no guarantee about which one speaks first. What the ruling
    // promises is not a particular sentence here; it is that the statement is refused and that
    // neither table loses a row, so the assertion names the phrase both refusals share.
    await expectGuardRefusal(
      () => testKnex.raw('TRUNCATE rfid_cards CASCADE'),
      'and cannot be truncated',
    );

    expect(await countRows('rfid_cards')).toBe(cardsBefore);
    expect(await countRows('rfid_assignments')).toBe(assignmentsBefore);
  });

  it('refuses one statement that lists the register and everything that leans on it', async () => {
    const cardsBefore = await countRows('rfid_cards');
    const assignmentsBefore = await countRows('rfid_assignments');

    // The campus tables name the register and the book, so since monitoring landed a statement that
    // lists only the two RFID tables is stopped by the dependency check (0A000) before any guard is
    // reached - which would prove nothing about the guards. Listing every dependent table is what the
    // claim needs: PostgreSQL has nothing left to refuse for, so what answers is the guard's own
    // sentence, 23514, and not a structural complaint about the shape of the statement.
    //
    // The heartbeat row joins the list for the same reason the door does, and child first: it leans on
    // `campus_devices` with a CASCADE, so a truncate that stops short of it is refused on the dependency
    // check before either RFID guard is consulted. That it is disposable telemetry is beside the point -
    // the dependency check knows only which tables name which.
    await expectGuardRefusal(
      () =>
        testKnex.raw(
          'TRUNCATE rfid_cards, rfid_assignments, visitors, campus_device_heartbeats, campus_devices, campus_events',
        ),
      'and cannot be truncated',
    );

    expect(await countRows('rfid_cards')).toBe(cardsBefore);
    expect(await countRows('rfid_assignments')).toBe(assignmentsBefore);
  });
});
