import { randomUUID } from 'node:crypto';

import { testKnex } from '../../test-integration/support/db.js';

/**
 * Identifiers for a database that keeps what it is given.
 *
 * `rh_sti_id_rfid_test` has no reset - that absence is the point of the project, since a TRUNCATE
 * guard that could be worked around by the harness would prove nothing - so every row a run inserts
 * is still there for the next one. The shared suite's helpers derive an email or a student number
 * from a counter that restarts with the process, which is exactly the shape of identifier that
 * collides the second time a database is used. These draw from `crypto` instead, and check.
 */

/** Rows this project draws an identifier for, in the table that has to hold it uniquely. */
const ATTEMPTS = 8;

async function isTaken(table: string, column: string, value: string): Promise<boolean> {
  const row = await testKnex(table).where(column, value).first('id');
  return row !== undefined;
}

async function nextFree(
  draw: () => string,
  table: string,
  column: string,
  what: string,
): Promise<string> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const candidate = draw();
    if (!(await isTaken(table, column, candidate))) return candidate;
  }

  throw new Error(
    `Drew ${ATTEMPTS} ${what} values and the database had already seen every one of them. ` +
      `Either this project is being run against a shared database, or ${table}.${column} has no room left.`,
  );
}

/** A student number in the format the register route validates: `2026-` and five digits. */
export async function nextStudentNumber(): Promise<string> {
  const draw = (): string => `2026-${String(Math.floor(Math.random() * 100_000)).padStart(5, '0')}`;
  return nextFree(draw, 'students', 'student_number', 'student-number');
}

/** An email long enough to be distinct and short enough for the field's limit. */
export async function nextEmail(prefix: string): Promise<string> {
  const draw = (): string => `${prefix}.${randomUUID().slice(0, 13)}@rh-sti.edu.ph`;
  return nextFree(draw, 'users', 'email', 'email');
}

/**
 * A normalised UID: upper-case hex with no separators, which is the shape
 * `shared/src/rfid-uid.ts` produces and the shape `rfid_cards.uid_normalized` stores. Twelve bytes
 * is more than any real tag, and the column's uniqueness is a rule under test elsewhere.
 */
export function nextUid(): string {
  return randomUUID().replace(/-/gu, '').slice(0, 24).toUpperCase();
}
