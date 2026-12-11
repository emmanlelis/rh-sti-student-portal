import { afterAll, beforeAll } from 'vitest';

import { closeKnex } from '../../src/db/connection.js';
import { closeTestKnex } from '../../test-integration/support/db.js';
import { assertRfidDatabase, countRows } from './rfid-db.js';

/**
 * Runs at the top of every RFID test file, inside the worker, after the environment has been
 * injected and before the first statement.
 *
 * The shape is the shared suite's `integration-env.ts` with its central line taken out: there is no
 * `resetTestData` here, because these tests measure guards that refuse to let committed evidence be
 * removed, and a harness that removed the evidence first would be measuring the harness instead.
 * `rh_sti_id_rfid_test` accumulates, which is what makes every assertion in this project an
 * assertion about a row this test created by primary key.
 *
 * The cost of not resetting is that a test can no longer assume it knows what else is in the table.
 * So the counts are printed, and they are diagnostics only: a dedicated suite whose result depended
 * on its own row count would pass on a fresh database and fail on the second run, which is the
 * failure mode the register's guards are designed to make loud rather than intermittent.
 */

beforeAll(async () => {
  const name = await assertRfidDatabase();
  const cards = await countRows('rfid_cards');
  const assignments = await countRows('rfid_assignments');
  console.warn(
    `[rfid] ${name}: ${cards} cards and ${assignments} assignments already committed (not reset between runs).`,
  );
});

afterAll(async () => {
  // Two pools per file: the application's own and the harness's. pg handles keep the process
  // alive, so a suite that forgets this hangs instead of passing.
  await Promise.all([closeTestKnex(), closeKnex()]);
});
