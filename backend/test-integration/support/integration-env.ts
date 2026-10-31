import { afterAll, beforeEach } from 'vitest';

import { closeKnex } from '../../src/db/connection.js';
import { closeTestKnex, resetTestData } from './db.js';

/**
 * Runs at the top of every integration test file, inside the worker, after the environment
 * has been injected and before the first query.
 *
 * The re-check lives here on purpose: `db.ts` refuses to build its connection unless the
 * database name ends in `_test`, and this file is what opens that connection. So a
 * `TRUNCATE` cannot reach a non-test database even if the config that injected the URL is
 * changed or bypassed.
 */

beforeEach(async () => {
  await resetTestData();
});

afterAll(async () => {
  // Two pools per file: the application's own and the harness's. pg handles keep the process
  // alive, so a suite that forgets this hangs instead of passing.
  await Promise.all([closeTestKnex(), closeKnex()]);
});
