import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import knexFactory from 'knex';
import type { Knex } from 'knex';

import { env, storageRoot } from '../../src/config/env.js';
import { assertTestDatabase } from './test-database-url.js';

/**
 * Direct SQL access to the test database, separate from the pool the application builds.
 *
 * A test that wants to prove a database rule - the partial unique index, the
 * documents-required trigger, a CHECK - cannot do it through the API, because the API is the
 * thing being tested and it refuses to send the illegal statement. Those cases write the row
 * themselves and assert on the PostgreSQL error code. Keeping that connection apart from the
 * app's also means the harness can truncate while the application's pool is idle.
 */

/** Checked here as well as in the config: this module is the one that runs destructive SQL. */
const TARGET = assertTestDatabase(env.DATABASE_URL);

export const testKnex: Knex = knexFactory({
  client: 'pg',
  connection: { connectionString: TARGET, statement_timeout: 30_000 },
  pool: { min: 0, max: 3 },
});

/** Child first, so the list reads as a dependency order rather than a guess. */
const DATA_TABLES = [
  // The school's own back: one row, and a test that signs it must not hand that ink to the next test
  // as the standing answer every card of its falls back to. Listed first because nothing references
  // it and it references nothing - the inheritance is resolved where the card is drawn.
  'card_back_defaults',
  // The campus log and the two tables it points at. Listed above the register because an event names
  // a card: this database has to be empty of passages for the RFID truncate guards to stay quiet, and
  // a committed campus event here is the same accident as a committed RFID row - the proof of it
  // living in the dedicated `rh_sti_id_rfid_test` project instead.
  'campus_events',
  'visitors',
  // The heartbeat row is the child of the door, so it is emptied before `campus_devices` exactly as the
  // passages above are emptied before the cards they name. It holds no evidence - a beat is overwritten
  // by the next one, and this suite has to be able to forget it - but a row left here would still be a
  // row the next test found.
  'campus_device_heartbeats',
  'campus_devices',
  // The RFID ledger and its register. Listed because they belong to the same schema, and safe
  // because each table's TRUNCATE guard refuses only when that table holds evidence: in this
  // database they must always be empty, and a committed RFID row here is exactly the accident the
  // guard is designed to make loud rather than silent. Tests that *commit* RFID evidence run in the
  // dedicated `rh_sti_id_rfid_test` project, which has no reset at all.
  'rfid_assignments',
  'rfid_cards',
  // References students, id_records, users and id_applications, so it leads the list.
  'replacement_requests',
  // References id_records one-to-many, so it sits above the cards it logs attempts at.
  'id_print_events',
  'application_status_history',
  'student_documents',
  // References id_applications one-to-one, so it sits above it.
  'id_records',
  'id_applications',
  'refresh_tokens',
  // What the delete route writes. Listed because a test that counts ledger rows must not read the
  // previous test's, and CASCADE from `users` would empty it anyway through `deleted_by` - the
  // row-trigger guards on this table do not speak for TRUNCATE, so nothing here is refused.
  'account_deletions',
  'student_accounts',
  'students',
  'users',
] as const;

/**
 * Empty tables, empty storage, identities restarted. Runs before every test, which is what
 * lets a suite say "the first application of this test is numbered 000001" without caring
 * what the previous suite left behind.
 */
export async function resetTestData(): Promise<void> {
  await testKnex.raw(`TRUNCATE ${DATA_TABLES.join(', ')} RESTART IDENTITY CASCADE`);

  // `RESTART IDENTITY` does not reach this one. PostgreSQL only links a sequence to a column
  // when the default is a bare `nextval(...)`, and here nextval sits inside the string
  // expression that builds `APP-2026-000001`, so the sequence has no owner to restart through.
  // Found by the first run of this suite, which saw the number carry on from the previous test.
  await testKnex.raw('ALTER SEQUENCE id_applications_number_seq RESTART WITH 1');

  await rm(storageRoot, { recursive: true, force: true });
  await mkdir(storageRoot, { recursive: true, mode: 0o700 });
}

export async function closeTestKnex(): Promise<void> {
  await testKnex.destroy();
}

/** The `postgres` error code, without every call site knowing how Knex wraps driver errors. */
export function sqlErrorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

/**
 * The name the local-disk provider would derive from a document id, so a test can look for
 * the real file without importing the provider and re-implementing its key layout.
 */
export function storagePathFor(documentId: string, extension: string): string {
  return join(storageRoot, 'documents', documentId.slice(0, 2), `${documentId}.${extension}`);
}

/** Student numbers are unique per database, so fixtures derive them instead of colliding. */
export function uniqueStudentNumber(seed: number): string {
  return `2026-${String(seed).padStart(5, '0')}`;
}

let emailCounter = 0;

/** Two registrations in one test need two addresses; the table is empty at the start of each. */
export function uniqueEmail(prefix: string): string {
  emailCounter += 1;
  return `${prefix}.${emailCounter}@rh-sti.edu.ph`;
}
