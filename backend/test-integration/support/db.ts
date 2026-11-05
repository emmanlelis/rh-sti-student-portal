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
  'application_status_history',
  'student_documents',
  'id_applications',
  'refresh_tokens',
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
