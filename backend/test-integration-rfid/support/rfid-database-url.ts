import {
  assertAllowedTestDatabaseName,
  databaseNameOf,
} from '../../test-integration/support/test-database-url.js';

/**
 * The one place the RFID suite's target database is spelled.
 *
 * The shared suite derives its target by appending `_test` to whatever the operator configured,
 * which is exactly the wrong rule here: the RFID database is not a sibling of anything, it is a
 * second purpose-built database, and a suffix rule would aim a suite that never deletes its evidence
 * at `rh_sti_id_test` if a config file were edited carelessly. So this is a literal name, and the
 * shared module's allowlist still has to agree that it is allowed.
 *
 * The check is done on the name and not on the connection string, for a reason worth keeping in
 * mind: `assertAllowedTestDatabaseName` interpolates its argument into the refusal, and a connection
 * string carries the operator's password. An error that prints one has leaked a credential while
 * trying to explain why the run stopped.
 */

export const RFID_DATABASE = 'rh_sti_id_rfid_test';

/** The same server and role the operator configured, with the path swapped for the RFID target. */
export function rfidDatabaseOf(url: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${RFID_DATABASE}`;
  return parsed.toString();
}

/**
 * The RFID target, or a failure that names the rule. Takes the operator's configured URL because the
 * password never reaches this module's output, only its input.
 */
export function assertRfidTestDatabase(configured: string | undefined): string {
  if (!configured) {
    throw new Error(
      'DATABASE_URL is not set. Copy backend/.env.example to backend/.env first - the RFID suite needs a real server.',
    );
  }

  const target = rfidDatabaseOf(configured);
  assertAllowedTestDatabaseName(databaseNameOf(target));
  return target;
}
