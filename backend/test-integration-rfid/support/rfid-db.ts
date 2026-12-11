import { expect } from 'vitest';

import { sqlErrorCode, testKnex } from '../../test-integration/support/db.js';

import { RFID_DATABASE } from './rfid-database-url.js';
import { nextUid } from './ids.js';

/**
 * The fixtures of the RFID suite, and the one rule that shapes them: nothing here is undone.
 *
 * A guard that refuses a rewrite is only worth having if the row it refused still says what it
 * said, so these helpers commit their evidence and leave it. That makes the fixture functions
 * different from the shared suite's in one specific way - `resetTestData` never runs in this
 * project, so every row a test writes is visible to the next one - and it is why an assertion here
 * is always about a row this test created by primary key, never about a count of the table.
 *
 * Two shapes of SQL are deliberate rather than lazy:
 *
 * - a card is inserted with `registered_by` supplied by the caller, because the register has no
 *   INSERT trigger at all (a skipped `ON CONFLICT DO NOTHING` still fires one) and so no database
 *   rule about registration attribution exists yet to route around. G2 adds the writer;
 * - an assignment is inserted only in the legal form - born live, attributed, in the office's
 *   capacity - because that is what the write guard insists on, and an INSERT that had to smuggle
 *   an illegal value past the guard would be testing the wrong thing.
 */

/**
 * The tables a helper here may address by name. `visitors` is the book rather than the register, but it
 * belongs on the same list because the rule being read back is the same: the row as PostgreSQL holds it,
 * with no service view in the way.
 */
export type RfidTable = 'rfid_cards' | 'rfid_assignments' | 'visitors';

export type Row = Record<string, unknown>;

/** Checked before the first insert, because a row written to the wrong database cannot be removed. */
export async function assertRfidDatabase(): Promise<string> {
  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);

  if (name !== RFID_DATABASE) {
    throw new Error(
      `This suite commits evidence it never deletes. Refusing to do that on "${name}"; ` +
        `the only permitted target is ${RFID_DATABASE}, provisioned by database/SETUP.md.`,
    );
  }

  return name;
}

export async function countRows(table: RfidTable): Promise<number> {
  const row = await testKnex.raw<{ rows: { n: number }[] }>(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  return Number(row.rows[0]?.n ?? 0);
}

/** Every column, read back rather than assumed: the guard's whole promise is about this object. */
export async function snapshotRow(table: RfidTable, id: string): Promise<Row> {
  const row = await testKnex(table).where({ id }).first<Row>();
  if (!row) throw new Error(`No ${table} row ${id} to compare against.`);
  return row;
}

/** The book's own columns, which is where the presented document lives. */
export async function snapshotVisitor(id: string): Promise<Row> {
  return snapshotRow('visitors', id);
}

/** The row with one field replaced, which is how a "nothing but this changed" claim is stated. */
export function exceptColumn(row: Row, ...columns: string[]): Row {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !columns.includes(key)));
}

export async function insertCard(values: {
  registeredBy: string | null;
  uid?: string;
  stockStatus?: string;
  registeredAt?: Date;
  registeredByRole?: string;
}): Promise<string> {
  const [row] = await testKnex('rfid_cards')
    .insert({
      uid_normalized: values.uid ?? nextUid(),
      stock_status: values.stockStatus ?? 'in_stock',
      registered_at: values.registeredAt ?? new Date(),
      registered_by: values.registeredBy,
      registered_by_role: values.registeredByRole ?? 'admin',
    })
    .returning('id');

  return String(row?.id);
}

export async function insertAssignment(values: {
  cardId: string;
  studentId: string;
  assignedBy: string | null;
  assignedAt?: Date;
  assignedByRole?: string;
  status?: string;
  replacementOf?: string;
}): Promise<string> {
  const [row] = await testKnex('rfid_assignments')
    .insert({
      rfid_card_id: values.cardId,
      student_id: values.studentId,
      status: values.status ?? 'assigned',
      assigned_at: values.assignedAt ?? new Date(),
      assigned_by: values.assignedBy,
      assigned_by_role: values.assignedByRole ?? 'admin',
      ...(values.replacementOf === undefined
        ? {}
        : { replacement_of_assignment_id: values.replacementOf }),
    })
    .returning('id');

  return String(row?.id);
}

/** The legal end of an assignment, written the way G2 will write it: status and metadata together. */
export async function endAssignment(
  id: string,
  endedAs: 'replaced' | 'retired' | 'lost',
  by?: string,
): Promise<void> {
  const patch: Row = { status: endedAs };

  if (endedAs === 'retired' || endedAs === 'lost') {
    if (!by) throw new Error(`Ending an assignment as ${endedAs} needs the administrator to name.`);
    patch[`${endedAs}_at`] = new Date();
    patch[`${endedAs}_by`] = by;
    patch[`${endedAs}_by_role`] = 'admin';
  }

  await testKnex('rfid_assignments').where({ id }).update(patch);
}

export async function retireCard(id: string, by: string): Promise<void> {
  await testKnex('rfid_cards').where({ id }).update({
    stock_status: 'retired',
    retired_at: new Date(),
    retired_by: by,
    retired_by_role: 'admin',
  });
}

/** A status written straight to the row, so the answer comes from the guard and not from a service. */
export async function setStockStatus(id: string, stockStatus: string): Promise<void> {
  await testKnex('rfid_cards').where({ id }).update({ stock_status: stockStatus });
}

/** A guard refusal is 23514 with the guard's own words; a CHECK refusal is 23514 with a name. */
export async function expectGuardRefusal(
  action: () => Promise<unknown>,
  messageFragment: string,
): Promise<void> {
  await expectRefusal(action, '23514', messageFragment);
}

/**
 * A refusal by SQLSTATE and by the words spoken, for the protections PostgreSQL owns as well as the
 * ones this register wrote. Without the `await` on `expectCode` a wrong code is an unhandled rejection
 * instead of a failed test, which is how a suite full of refusals can pass on the wrong reason.
 */
export async function expectRefusal(
  action: () => Promise<unknown>,
  code: string,
  messageFragment: string,
): Promise<void> {
  const error = await catchRejection(action);

  await expectCode(error, code);
  expect(
    messageOf(error).includes(messageFragment),
    `expected the refusal to say "${messageFragment}", got: ${messageOf(error)}`,
  ).toBe(true);
}

export async function expectCode(error: unknown, code: string, constraint?: string): Promise<void> {
  expect(sqlErrorCode(error), `expected ${code}, got: ${messageOf(error)}`).toBe(code);

  if (constraint !== undefined) {
    const named = (error as { constraint?: unknown }).constraint;
    expect(named, `expected constraint ${constraint}, got: ${messageOf(error)}`).toBe(constraint);
  }
}

export async function expectConstraint(
  action: () => Promise<unknown>,
  constraint: string,
): Promise<void> {
  await expectCode(await catchRejection(action), '23514', constraint);
}

/**
 * A foreign key refusal, named. The constraint names are the ones PostgreSQL derives from an
 * unnamed inline `REFERENCES`, so asserting them also asserts that the migration declared the key
 * that way rather than naming it by hand.
 */
export async function expectForeignKey(
  action: () => Promise<unknown>,
  constraint: string,
): Promise<void> {
  await expectCode(await catchRejection(action), '23503', constraint);
}

/**
 * A unique violation, named. Both of the rules that matter here are partial unique *indexes*, and
 * PostgreSQL reports an index's own name in the same field a CHECK would use, so the assertion below
 * is also the proof that the rule is enforced by the index rather than by a plain unique constraint.
 */
export async function expectUnique(
  action: () => Promise<unknown>,
  indexName: string,
): Promise<void> {
  await expectCode(await catchRejection(action), '23505', indexName);
}

export async function expectViolation(action: () => Promise<unknown>, code: string): Promise<void> {
  await expectCode(await catchRejection(action), code);
}

/** The statement succeeded where a refusal was the whole point of the test. */
async function catchRejection(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }

  throw new Error('Expected PostgreSQL to refuse this statement; it accepted it.');
}

function messageOf(error: unknown): string {
  return String((error as Error | null)?.message ?? error);
}
