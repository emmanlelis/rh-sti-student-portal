import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { RFID_STORAGE_DIR } from './paths.js';
import { assertRfidTestDatabase, RFID_DATABASE } from './rfid-database-url.js';

/**
 * Runs once per RFID invocation, in the main vitest process, and does one thing: it proves the
 * database has the schema by running the operator's own `npm run db:migrate` against it.
 *
 * The shared suite's setup does the same, and this one differs in what happens around it. It
 * creates nothing, wipes nothing and truncates nothing, because `rh_sti_id_rfid_test` is a database
 * of evidence - the guards under test here are the ones that refuse to let evidence be removed, and
 * a harness that removed it first would be measuring the harness. Provisioning is an administrator's
 * job (database/SETUP.md), which is also why a missing database is reported as a missing database
 * rather than silently created.
 */

const backendEnvPath = join(import.meta.dirname, '../../.env');
try {
  process.loadEnvFile(backendEnvPath);
} catch {
  // Optional; the failure below names DATABASE_URL when it is the cause.
}

// The same swap the config file performs, re-checked here so a bypassed config cannot aim a
// committed-evidence suite at a database nobody meant it to write. The check reads the name out of
// the string rather than the string itself, so a refusal cannot print the operator's password.
const DATABASE_URL = assertRfidTestDatabase(process.env.DATABASE_URL);

export default function setup(): () => void {
  mkdirSync(RFID_STORAGE_DIR, { recursive: true, mode: 0o700 });

  const result = spawnSync('npm run db:migrate -w @rh-sti/backend', {
    // The repository root, because that is where the workspace script lives.
    cwd: join(import.meta.dirname, '../../..'),
    env: { ...process.env, DATABASE_URL, STORAGE_DIR: RFID_STORAGE_DIR },
    encoding: 'utf8',
    shell: true,
    maxBuffer: 8 * 1024 * 1024,
  });

  if (result.status !== 0) {
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    const hint = /does not exist|3D000/u.test(detail)
      ? `\nProvision it as the administrator first (database/SETUP.md): ` +
        `psql -U postgres -c 'CREATE DATABASE ${RFID_DATABASE} OWNER rh_sti'`
      : '';
    throw new Error(
      `Migrating ${RFID_DATABASE} failed (exit ${result.status}).${hint}\n${detail.trim().slice(-2000)}`,
    );
  }

  return () => {
    // Nothing. The uploaded bytes and the rows both stay: this project's whole premise is that
    // evidence written once is still there to be read back on the next run.
  };
}
