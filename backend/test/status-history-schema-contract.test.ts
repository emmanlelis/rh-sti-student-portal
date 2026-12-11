import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { APPLICATION_STATUSES, USER_ROLES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The Phase 3 history migration restates the status and role vocabularies as CHECK
 * constraints, for the same reason the earlier ones do: the table has to hold the line even
 * when the code writing to it is wrong. This test is what keeps the copies honest on a
 * machine with no PostgreSQL; the CI integration job proves the live side.
 *
 * It reads the follow-up migration too, because that one changes what the first one promised:
 * the deletion rule is the difference between an audit trail and a convenience, and the pair of
 * files has to be read together to know which one the database actually enforces.
 */

const migrationSql = readFileSync(
  fileURLToPath(new URL('../src/db/migrations/20261105000001_status_history.ts', import.meta.url)),
  'utf8',
);

const restrictionSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261105000002_history_deletion_restricted.ts', import.meta.url),
  ),
  'utf8',
);

function allowedValuesFor(constraintName: string): string[] {
  const line = migrationSql
    .split('\n')
    .find((row) => row.includes(`CONSTRAINT ${constraintName} CHECK (`));

  if (!line) {
    throw new Error(
      `CHECK constraint "${constraintName}" was not found on its own line in the status history migration.`,
    );
  }

  return [...line.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

describe('application_status_history matches the shared contract', () => {
  it('gives both status columns the application vocabulary as it stood in Phase 3', () => {
    // The twelve as `20261105000001_status_history.ts` wrote them, read off the prefix of the
    // shared list. `cancelled` belongs to the widening migration, and
    // `cancelled-status-schema-contract.test.ts` is where the full-vocabulary side of this
    // contract is checked; editing this file's SQL text to chase the shared list would rewrite
    // an applied migration's promise instead of adding a new one.
    for (const constraint of [
      'application_status_history_from_status_valid',
      'application_status_history_to_status_valid',
    ]) {
      expect(allowedValuesFor(constraint), constraint).toEqual([
        ...APPLICATION_STATUSES.slice(0, 12),
      ]);
    }
  });

  it('limits the recorded role to the roles the system issues tokens for', () => {
    expect(allowedValuesFor('application_status_history_role_valid')).toEqual([...USER_ROLES]);
  });

  it('keeps the column set the ERD specifies', () => {
    // The list comes from the diagram review in Phase 3; the migration is the only place it
    // is written in SQL, so this is what notices when the two stop agreeing.
    for (const column of [
      'id',
      'application_id',
      'from_status',
      'to_status',
      'changed_by',
      'changed_by_role',
      'reason',
      'occurred_at',
    ]) {
      expect(migrationSql, column).toMatch(new RegExp(`^\\s+${column}\\s+\\w+`, 'mu'));
    }
  });

  it('cannot record a transition that changes nothing', () => {
    expect(migrationSql).toContain(
      'CONSTRAINT application_status_history_status_changes CHECK (from_status <> to_status)',
    );
  });

  it('makes an explanation part of a send-back, not a courtesy', () => {
    expect(migrationSql).toContain(
      'CONSTRAINT application_status_history_reason_when_negative CHECK',
    );
    expect(migrationSql).toContain("to_status NOT IN ('rejected', 'needs_correction')");
    expect(migrationSql).toContain("length(btrim(coalesce(reason, ''))) > 0");
  });
});

describe('application_status_history is append-only', () => {
  it('rejects an update or a delete through a trigger', () => {
    expect(migrationSql).toContain('CREATE TRIGGER application_status_history_is_append_only');
    expect(migrationSql).toContain('BEFORE UPDATE OR DELETE ON application_status_history');
    expect(migrationSql).toContain('FOR EACH ROW EXECUTE FUNCTION reject_append_only_write()');
  });

  it('declares the function the Phase 5 card history will reuse', () => {
    expect(migrationSql).toContain('CREATE OR REPLACE FUNCTION reject_append_only_write()');
    expect(migrationSql).toContain("USING ERRCODE = 'check_violation'");
  });

  it("exempts a parent row's referential action, and only that", () => {
    // A referential action arrives one trigger level deeper than any statement anybody
    // wrote. The exemption was proved necessary by the first live run, when this table's own
    // ON DELETE CASCADE meant a recorded decision made the application it describes
    // impossible to delete; that cascade is now RESTRICT, so what still depends on the
    // exemption is `changed_by ... ON DELETE SET NULL` from `users`.
    expect(migrationSql).toContain('IF pg_trigger_depth() > 1 THEN');
    expect(migrationSql).toContain('RETURN OLD;');
  });

  it('reads a timeline oldest-first through one index', () => {
    expect(migrationSql).toContain('CREATE INDEX application_status_history_application_idx');
    expect(migrationSql).toContain('ON application_status_history (application_id, occurred_at)');
  });
});

describe('application_status_history outlives the rows it describes', () => {
  it('starts as a cascade, which is the rule the next migration had to undo', () => {
    // Left as it was written: a migration that has been applied is a record of what ran, not a
    // file to edit. The sentence above the column in that file describes the behaviour that
    // `20261105000002_history_deletion_restricted` replaced.
    expect(migrationSql).toMatch(
      /application_id\s+uuid NOT NULL REFERENCES id_applications \(id\) ON DELETE CASCADE/,
    );
  });

  it('is restricted from being deleted with the application', () => {
    // Requirement 17: the transitions of a decided application are the audit record, so
    // removing the application has to fail rather than take them quietly with it.
    expect(restrictionSql).toContain(
      'FOREIGN KEY (application_id) REFERENCES id_applications (id) ON DELETE RESTRICT',
    );
    expect(restrictionSql).toContain(
      'DROP CONSTRAINT application_status_history_application_id_fkey',
    );
  });

  it('can be rolled back to the cascade it started with', () => {
    const down = restrictionSql.split('export async function down')[1] ?? '';
    expect(down).toContain(
      'FOREIGN KEY (application_id) REFERENCES id_applications (id) ON DELETE CASCADE',
    );
  });

  it('restricts the history alone, leaving the draft files to cascade', () => {
    // Only the record of decisions became durable. `student_documents.application_id` keeps its
    // cascade from the Phase 2 migration: a photograph nobody judged is the student's file, and
    // requirement 23 has no interest in keeping one. The follow-up touches one table only -
    // which is a claim about the SQL it runs, not about the prose around it, so the statements
    // are read out of the raw calls rather than off the file.
    const statements = [...restrictionSql.matchAll(/knex\.raw\(`([\s\S]*?)`\)/g)]
      .map(([, sql]) => sql)
      .join('\n');

    expect(statements).not.toContain('student_documents');
    expect(statements).not.toContain('ALTER TABLE id_applications');
    expect(statements).toContain('ALTER TABLE application_status_history');
  });

  it('does not delete a decision when the administrator leaves', () => {
    expect(migrationSql).toMatch(/changed_by\s+uuid REFERENCES users \(id\) ON DELETE SET NULL/);
  });
});
