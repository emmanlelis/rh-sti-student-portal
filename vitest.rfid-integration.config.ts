import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { defineConfig } from 'vitest/config';

import { RFID_STORAGE_DIR } from './backend/test-integration-rfid/support/paths';
import { assertRfidTestDatabase } from './backend/test-integration-rfid/support/rfid-database-url';

/**
 * The RFID integration project: the same live PostgreSQL as `vitest.integration.config.ts`, aimed at
 * a different database, because these tests need a property the shared suite cannot have.
 *
 * The shared suite resets. It has to - it asserts that a student's first application is numbered
 * `000001`, that a card's live slot is free, that a replay moved a timestamp - and `resetTestData`
 * truncates every data table before each test. That is exactly the harness an RFID guard would pass
 * for the wrong reason: `TRUNCATE rfid_cards` is *supposed* to succeed while the table is empty, and
 * a suite that empties it first is testing the emptier, not the guard.
 *
 * So this project has no reset, and the price is a second database. `rh_sti_id_rfid_test` keeps every
 * row, which means the guards can be shown refusing to destroy evidence that is still there, and it
 * means every assertion here is about a row the test created by primary key rather than about a count
 * of the table. Provisioning and re-provisioning belong to the administrator (database/SETUP.md); this
 * config only derives the connection string and refuses any other target.
 *
 * The target is not derived by appending `_test` the way the shared suite does. `RFID_DATABASE` is a
 * literal, and `assertRfidTestDatabase` checks the finished name against the two names this
 * repository may write to, so an operator whose `DATABASE_URL` names `rh_sti_id_rfid` - or
 * `rh_sti_id` - gets the same refusal here that the harness would give them later, before a pool is
 * built rather than after. The check takes the name and never the connection string: a refusal that
 * printed the string would print the operator's password with it.
 */

// Node's loader, the same one backend/src/config/env.ts uses. Existing environment always wins, so a
// CI job can set DATABASE_URL directly instead of shipping a .env file.
try {
  process.loadEnvFile(join(import.meta.dirname, 'backend/.env'));
} catch {
  // Optional: the failure below names DATABASE_URL when it is the cause.
}

const DATABASE_URL = assertRfidTestDatabase(process.env.DATABASE_URL);

// Created, never removed. The uploaded bytes are part of the evidence this database keeps, and the
// local-disk provider has to write them somewhere that is not `backend/storage/uploads`.
mkdirSync(RFID_STORAGE_DIR, { recursive: true, mode: 0o700 });

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: './backend/test-integration-rfid/support/global-setup.ts',
    setupFiles: './backend/test-integration-rfid/support/rfid-env.ts',
    // One worker: these files share a database that nobody resets, and one of them
    // spawns `npm run db:rollback` against it. Concurrent workers would interleave on the same rows.
    fileParallelism: false,
    testTimeout: 60_000,
    // The child processes pay for an npm run, a tsx boot and a migration of their own.
    hookTimeout: 180_000,
    include: ['backend/test-integration-rfid/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    env: {
      NODE_ENV: 'test',
      DATABASE_URL,
      STORAGE_DIR: RFID_STORAGE_DIR,
      LOG_LEVEL: 'warn',
      LOGIN_ATTEMPTS_PER_WINDOW: '100000',
      CAMPUS_SCAN_ATTEMPTS_PER_WINDOW: '100000',
    },
  },
});
