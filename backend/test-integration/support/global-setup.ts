import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { INTEGRATION_STORAGE_DIR } from './paths.js';
import { assertTestDatabase, testDatabaseUrl } from './test-database-url.js';

/**
 * Runs once per integration invocation, in the main vitest process.
 *
 * Migrations are applied by the real `npm run db:migrate` script rather than by calling
 * knex here, for two reasons: the suite then proves the operator-facing command works, and
 * it avoids a second implementation of "how this project runs its SQL files".
 */

// import.meta.dirname is .../backend/test-integration/support, so the backend package is
// one level above the test-integration directory.
const backendEnvPath = join(import.meta.dirname, '../../.env');
try {
  process.loadEnvFile(backendEnvPath);
} catch {
  // Optional; testDatabaseUrl turns a missing DATABASE_URL into a readable failure.
}

const DATABASE_URL = assertTestDatabase(testDatabaseUrl(process.env.DATABASE_URL));
const STORAGE_DIR = INTEGRATION_STORAGE_DIR;

export default function setup(): () => void {
  rmSync(STORAGE_DIR, { recursive: true, force: true });
  mkdirSync(STORAGE_DIR, { recursive: true, mode: 0o700 });

  const result = spawnSync('npm run db:migrate -w @rh-sti/backend', {
    // The repository root, because that is where the workspace script lives.
    cwd: join(import.meta.dirname, '../../..'),
    env: { ...process.env, DATABASE_URL, STORAGE_DIR },
    encoding: 'utf8',
    shell: true,
    maxBuffer: 8 * 1024 * 1024,
  });

  if (result.status !== 0) {
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    const hint = /does not exist|3D000/u.test(detail)
      ? `\nCreate it first (database/SETUP.md): createdb -O rh_sti rh_sti_id_test`
      : '';
    throw new Error(
      `Migrating the test database failed (exit ${result.status}).${hint}\n${detail.trim().slice(-2000)}`,
    );
  }

  return () => {
    // Leave the last run's bytes on disk only if a developer asks for them; the next run
    // starts from an empty directory anyway, and a stale photo is a confusing thing to find.
    rmSync(STORAGE_DIR, { recursive: true, force: true });
  };
}
