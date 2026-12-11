import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { defineConfig } from 'vitest/config';

import {
  assertTestDatabase,
  testDatabaseUrl,
} from './backend/test-integration/support/test-database-url';
import { INTEGRATION_STORAGE_DIR } from './backend/test-integration/support/paths';

/**
 * The live-PostgreSQL suite, kept in its own config so that `npm test` stays runnable on a
 * machine with no database installed. Nothing here reaches a real server unless
 * `backend/.env` names one, and nothing here can reach anything but a `_test` database:
 * `assertTestDatabase` runs before the worker starts and again inside the suite before the
 * first `TRUNCATE`.
 *
 * The password is never in a committed file - the target is derived from the operator's own
 * `DATABASE_URL` by swapping the database name for its `_test` sibling.
 */

// Node's loader, the same one backend/src/config/env.ts uses. Existing environment always
// wins, so a CI job can set DATABASE_URL directly instead of shipping a .env file.
try {
  process.loadEnvFile(join(import.meta.dirname, 'backend/.env'));
} catch {
  // Optional: a clear failure message comes later, from testDatabaseUrl().
}

const DATABASE_URL = assertTestDatabase(testDatabaseUrl(process.env.DATABASE_URL));

// Absolute, outside the repository, and wiped between runs: the local-disk provider has to
// write real bytes somewhere, and that somewhere must not be `backend/storage/uploads`.
const STORAGE_DIR = INTEGRATION_STORAGE_DIR;
rmSync(STORAGE_DIR, { recursive: true, force: true });

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: './backend/test-integration/support/global-setup.ts',
    setupFiles: './backend/test-integration/support/integration-env.ts',
    // One worker, one connection pool: every suite truncates the same schema, so two files
    // running at once would delete each other's fixtures.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
    include: ['backend/test-integration/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    env: {
      NODE_ENV: 'test',
      DATABASE_URL,
      STORAGE_DIR,
      // One line per request would bury the test report; 4xx and 5xx still get logged, which
      // is where a live-suite failure actually shows up.
      LOG_LEVEL: 'warn',
      // Same reason as the unit suite: the credential throttle is behaviour worth testing,
      // but not on every request of a suite that logs in dozens of times.
      LOGIN_ATTEMPTS_PER_WINDOW: '100000',
      CAMPUS_SCAN_ATTEMPTS_PER_WINDOW: '100000',
    },
  },
});
