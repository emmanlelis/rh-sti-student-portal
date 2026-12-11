import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { sqlErrorCode, testKnex } from '../test-integration/support/db.js';
import { nextUid } from './support/ids.js';
import { countRows, insertCard } from './support/rfid-db.js';

/**
 * Phase 6D G1 - the rollback refusal, executed by the operator's own command.
 *
 * Both `down()` functions begin with a DO block that raises `object_not_in_prerequisite_state` while
 * the register holds evidence, and `backend/test/rfid-schema-contract.test.ts` proves the two blocks
 * are written and asymmetric in exactly the way the ruling describes: the ledger's guard counts both
 * tables, the register's guard counts only its own, because by the time Knex reaches the register the
 * ledger is already gone and a symmetric check would fail with 42P01 on a dropped relation instead of
 * refusing to destroy evidence.
 *
 * What only a live database answers is that the refusal stops the command rather than merely being
 * logged by it. So this file writes one card row of its own - it needs no user, no student and no
 * assignment, because a card with an anonymous registrant is a legal row and evidence enough - runs
 * `npm run db:rollback` against this database as a child process, and then reads back the two things
 * that must not have moved: the row just committed, and the two RFID entries in `knex_migrations`.
 *
 * Which `down()` is asked first is not one of those two things, and cannot be. Rollback walks the
 * migrations in reverse, so the first guard to answer belongs to the most recently authored migration,
 * and the migrations after the RFID pair each refuse only for their own data: the deletion ledger is
 * empty on this database because every delete this suite attempts is refused before it writes, so its
 * `down()` succeeds, and the emergency-contact `down()` refuses while any student holds a contact,
 * which the registrations this project commits keep true. Both branches are correct behaviour, and
 * neither is the rule this file exists to prove. What survives the choice is the claim worth asserting
 * live - that a guard refused before the register was unmade - and the asymmetry of the two RFID
 * blocks themselves stays where it belongs: stated in the migrations' comments and pinned by
 * `backend/test/rfid-schema-contract.test.ts`. The second case below is the other live half: it shows
 * that the condition name those two blocks raise is one PostgreSQL defines rather than a string it
 * would report as undefined.
 *
 * Nothing here resets or re-provisions, and the rollback is not repaired by hand. Once this file has
 * run, the database it wrote to is one card heavier than it was - which is the point of the guard
 * being tested - plus whatever the refusal let the reverted migrations take with them, which
 * `afterAll` below puts back the way the harness itself does.
 */

const repoRoot = join(import.meta.dirname, '../..');

function runScript(script: string): { status: number | null; output: string } {
  const result = spawnSync(`npm run ${script} -w @rh-sti/backend`, {
    cwd: repoRoot,
    // The worker already carries the RFID target: vitest injected it, and `support/rfid-env.ts`
    // refused any other database before the first statement of this project ran.
    //
    // LOG_LEVEL is raised because the project runs its workers at `warn`, and a script that reports
    // through `logger.info` would exit zero having printed nothing - which reads exactly like an
    // empty migration roster. The child's own level is the only way to see what it holds.
    env: { ...process.env, LOG_LEVEL: 'info' },
    encoding: 'utf8',
    shell: true,
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });

  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

async function migrationRoster(): Promise<string[]> {
  const rows = (await testKnex('knex_migrations').select('name').orderBy('name', 'asc')) as {
    name: string;
  }[];
  return rows.map((row) => row.name);
}

/** The two entries the refused rollback must leave on this database, whatever it stopped at. */
const RFID_CARDS_MIGRATION = '20261112000001_rfid_cards.ts';
const RFID_ASSIGNMENTS_MIGRATION = '20261112000002_rfid_assignments.ts';

// Vitest orders the files of this project by size, not by name, so this file's position in the run is
// not something to lean on - editing any of them moves it. The rollback above reverts everything it is
// allowed to revert before the guard stops it, and what it is allowed to revert depends on data this
// suite cannot control: on an empty deletion ledger that is the `account_deletions` table, and on a
// database nobody has registered into it is the three emergency-contact columns. Either would be read
// by a later file as a broken schema rather than as evidence of anything.
//
// So the schema is put back the way the harness puts it back - the operator's own command, which is
// additive, writes no rows, and is the same call `support/global-setup.ts` makes before this project
// starts. It runs after every assertion above, so it can restore a database but cannot flatter a test.
afterAll(async () => {
  const repair = runScript('db:migrate');

  expect(
    repair.status,
    `re-applying what the refused rollback reverted should have exited zero; output:\n${repair.output.slice(-2000)}`,
  ).toBe(0);
});

describe('what the register does when asked to be unmade', () => {
  it('refuses the rollback, and keeps the register and the evidence it holds', async () => {
    const uid = nextUid();
    const cardId = await insertCard({ registeredBy: null, uid });

    const cardsBefore = await countRows('rfid_cards');
    const assignmentsBefore = await countRows('rfid_assignments');

    const attempt = runScript('db:rollback');

    expect(
      attempt.status,
      `rollback should have exited non-zero; output:\n${attempt.output.slice(-2000)}`,
    ).toBe(1);

    // A guard refused, which is the only thing the exit code alone cannot say. Naming the migration is
    // deliberate and not naming the reason is equally deliberate: `rollback.ts` logs this line when
    // Knex's own rollback rejects inside a `down()`, so the assertion holds whichever of the newer
    // migrations answers, while a crash in npm, the driver or the connection - and a rollback that
    // quietly finished - cannot produce it.
    expect(attempt.output).toMatch(/migration file "\d{14}_[a-z_0-9]+\.ts" failed/u);
    expect(attempt.output).not.toContain('Rolled back');

    const card = await testKnex('rfid_cards').where({ id: cardId }).first('uid_normalized');
    expect(card?.uid_normalized).toBe(uid);
    expect(await countRows('rfid_cards')).toBe(cardsBefore);
    expect(await countRows('rfid_assignments')).toBe(assignmentsBefore);

    // The register and the ledger are still migrations this database has applied, so neither their
    // tables nor their guards were reverted on the way to the refusal. The roster is compared against
    // the two names that must be in it and never against itself, because a newer migration is
    // legitimately free to come back off it while its own guard has nothing to protect.
    expect(await migrationRoster()).toEqual(
      expect.arrayContaining([RFID_CARDS_MIGRATION, RFID_ASSIGNMENTS_MIGRATION]),
    );
  });

  it('refuses with a condition PostgreSQL defines, not one it would report as undefined', async () => {
    let reported: unknown = null;
    try {
      await testKnex.raw(`
        DO $probe$
        BEGIN
          RAISE EXCEPTION 'prerequisite state probe'
            USING ERRCODE = 'object_not_in_prerequisite_state';
        END
        $probe$;
      `);
    } catch (error) {
      reported = error;
    }

    if (!reported) throw new Error('Expected the probe block to raise.');

    // 55P04 is undefined_object, which is what PostgreSQL answers a mistyped condition name with. The
    // migration's guard is worth nothing if its own error code is a typo, and the numeric code this
    // probe resolves to is reported rather than assumed.
    expect(sqlErrorCode(reported)).not.toBe('55P04');
    expect(String((reported as Error).message)).toContain('prerequisite state probe');
  });

  it('reports both RFID migrations as applied when asked what it holds', async () => {
    const status = runScript('db:status');

    expect(
      status.status,
      `db:status should have exited zero; output:\n${status.output.slice(-2000)}`,
    ).toBe(0);
    expect(status.output).toContain('20261112000001_rfid_cards');
    expect(status.output).toContain('20261112000002_rfid_assignments');

    const roster = await migrationRoster();
    expect(roster).toContain('20261112000001_rfid_cards.ts');
    expect(roster).toContain('20261112000002_rfid_assignments.ts');
  });

  it('keeps the ledger and the register on this database, and nothing else', async () => {
    const rows = await testKnex.raw<{ rows: { table_name: string }[] }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'rfid_%'
        ORDER BY table_name`,
    );

    expect(rows.rows.map((row) => row.table_name)).toEqual(['rfid_assignments', 'rfid_cards']);
  });
});
