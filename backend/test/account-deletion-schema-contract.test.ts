import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { STUDENT_ACCOUNT_STATUSES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The contract `account_deletions` exists to hold, read from the migration text on a machine with
 * no database - the same shape as the other `*-schema-contract.test.ts` files.
 *
 * The ledger's whole purpose is the second half of the delete: a hard delete leaves nothing behind,
 * so this table is the only answer to "was there ever an account here". Three properties make it
 * worth having, and each is a property of the DDL rather than of any service:
 *
 * - the rows it names are named without being bound. A foreign key here would either refuse the
 *   deletion it documents (`RESTRICT`) or perform it again (`CASCADE`), and the deletion is the
 *   event the row exists to record. So `user_id` and `student_id` are plain uuids and dangling is
 *   the expected state, exactly as `id_records.student_id` is.
 * - the identity it snapshots is held to the rules the identity itself imposed. The threshold on
 *   `email` is read out of the `users` migration and compared, not restated, because a ledger that
 *   accepted a looser email than the login did would be a record of a person who could not exist.
 * - the append-only rule is the shared function, not a second copy of it, and the actor column is
 *   nullable on purpose: the referential action that fills it with NULL *is* a write to this table,
 *   which is why the exemption at `pg_trigger_depth() > 1` is load-bearing here and not theoretical.
 *
 * What the rows themselves do - a real deletion writing a real row, a rollback refused while a row
 * exists, an administrator's own deletion setting the signature to NULL - is proved by
 * `account-deletion-integration.test.ts`, which needs a database and has not run without one.
 */

const MIGRATIONS = new URL('../src/db/migrations/', import.meta.url);

function migrationText(name: string): string {
  return readFileSync(fileURLToPath(new URL(name, MIGRATIONS)), 'utf8');
}

const migrationSql = migrationText('20261114000002_account_deletions.ts');
const identitySql = migrationText('20261031000002_identity.ts');
const historySql = migrationText('20261105000001_status_history.ts');
const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

const downSql = migrationSql.slice(migrationSql.indexOf('export async function down'));

/** Comment lines argue in prose, and prose that names a clause is not the clause. */
function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

const statements = statementsOf(upSql);
const downStatements = statementsOf(downSql);
const identityStatements = statementsOf(
  identitySql.slice(
    identitySql.indexOf('export async function up'),
    identitySql.indexOf('export async function down'),
  ),
);

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Walk the balanced parentheses of a CHECK, and fail loudly if the constraint moved. */
function constraintBody(source: string, constraintName: string): string {
  const marker = `CONSTRAINT ${constraintName} CHECK (`;
  const start = source.indexOf(marker);

  if (start === -1) {
    throw new Error(`CHECK constraint "${constraintName}" was not found in the SQL.`);
  }

  let cursor = start + marker.length;
  let depth = 1;
  while (cursor < source.length && depth > 0) {
    const character = source[cursor];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    cursor += 1;
  }

  return source.slice(start + marker.length, cursor - 1);
}

/** A column definition, read as far as the end of its line. */
function columnDefinition(column: string): string {
  const match = statements.match(new RegExp(`^\\s*${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${column}" was not declared in the up() SQL.`);
  return match[0];
}

/** The literals an `IN (...)` CHECK allows, in the order the schema lists them. */
function checkedValues(body: string): string[] {
  return body.match(/'[^']*'/gu)?.map((literal) => literal.slice(1, -1)) ?? [];
}

const IDENTITY_COLUMNS = ['email', 'full_name', 'student_number', 'account_status'] as const;

describe('the ledger records an identity and binds no rows', () => {
  it('creates exactly one table, and asks nothing of any table that already exists', () => {
    expect(countOccurrences(statements, 'CREATE TABLE')).toBe(1);
    expect(statements).toContain('CREATE TABLE account_deletions (');
    // Nothing is altered: the ledger is a new witness, not a new column on the rows it reports.
    expect(statements).not.toMatch(/ALTER TABLE/u);
    expect(statements).not.toMatch(/DROP TABLE/u);
  });

  it('names both deleted rows without referencing either', () => {
    for (const column of ['user_id', 'student_id']) {
      expect(columnDefinition(column), column).toContain('uuid NOT NULL');
      expect(columnDefinition(column), column).not.toContain('REFERENCES');
    }
    // The actor is the single reference in the table, and the next test is about why.
    expect(countOccurrences(statements, 'REFERENCES')).toBe(1);
  });

  it('keeps the administrator’s name if it can, and does not insist', () => {
    const actor = columnDefinition('deleted_by');
    expect(actor).toContain('REFERENCES users (id) ON DELETE SET NULL');
    expect(actor).not.toContain('NOT NULL');

    // There cannot be a NOT NULL on the signature: the only way it is ever filled is this route,
    // and the only way it is ever emptied is PostgreSQL's own referential action.
    expect(statements).not.toMatch(/CHECK\s*\(\s*deleted_by\s+IS\s+NOT\s+NULL/u);

    expect(columnDefinition('deleted_by_role')).toContain('NOT NULL');
    expect(columnDefinition('deleted_at')).toContain('NOT NULL DEFAULT now()');
  });

  it('snapshots the identity to the rules the identity itself imposed', () => {
    // Compared against the source rather than restated: a threshold copied here is a second
    // authority, free to drift from the one that decided the value in the first place.
    expect(constraintBody(statements, 'account_deletions_email_present')).toBe(
      constraintBody(identityStatements, 'users_email_present'),
    );
    expect(constraintBody(statements, 'account_deletions_full_name_present')).toBe(
      constraintBody(identityStatements, 'users_full_name_present'),
    );

    expect(columnDefinition('account_status')).toContain('text NOT NULL');
    expect(checkedValues(constraintBody(statements, 'account_deletions_status_valid'))).toEqual([
      ...STUDENT_ACCOUNT_STATUSES,
    ]);
    expect(checkedValues(constraintBody(statements, 'account_deletions_status_valid'))).toEqual(
      checkedValues(constraintBody(identityStatements, 'student_accounts_status_valid')),
    );
  });

  it('states one capacity, with the plain operator rather than the null-safe one', () => {
    // `id_records` uses `IS NOT DISTINCT FROM` because its branch can be reached with a NULL actor.
    // This column is NOT NULL and the route is behind `requireRole('admin')`, so there is no such
    // branch - and a rule that allowed one would let a non-admin deletion be recorded as an admin's.
    const body = constraintBody(statements, 'account_deletions_role_valid');
    expect(body).toBe("deleted_by_role = 'admin'");
    expect(body).not.toContain('IS NOT DISTINCT FROM');
    expect(checkedValues(body)).toEqual(['admin']);
  });

  it('records the identity, and none of the file', () => {
    // The four snapshot columns are what the office is owed. Everything else in `students` and
    // `users` is what the deletion order asked to be destroyed, so writing it here would be the
    // order quietly reversed - and it is the kind of thing a later "just add the address" edit does.
    for (const column of IDENTITY_COLUMNS) {
      expect(columnDefinition(column), column).toContain('text NOT NULL');
    }

    for (const absent of ['address', 'contact_number', 'emergency_contact', 'password_hash']) {
      expect(statements, absent).not.toContain(absent);
    }
  });

  it('indexes nothing, because nothing reads it back yet', () => {
    // Every future question - "was this account already deleted" - is a lookup by a column no
    // service queries today. An index here would be a guess about a read path, and the FK-index
    // rule does not reach it because these columns carry no foreign keys.
    expect(statements).not.toMatch(/CREATE (UNIQUE )?INDEX/u);
  });
});

describe('the ledger is held by the same append-only rule as every other ledger', () => {
  it('has one trigger, over both writes, from the shared function', () => {
    expect(countOccurrences(statements, 'CREATE TRIGGER')).toBe(1);
    expect(statements).toContain('account_deletions_is_append_only');
    expect(statements).toContain('BEFORE UPDATE OR DELETE ON account_deletions');
    expect(statements).toContain('FOR EACH ROW EXECUTE FUNCTION reject_append_only_write()');
  });

  it('reuses the function instead of copying the rule', () => {
    expect(migrationSql).not.toMatch(/CREATE (OR REPLACE )?FUNCTION/u);
    expect(historySql).toContain('CREATE OR REPLACE FUNCTION reject_append_only_write()');
    // The exemption is what lets `deleted_by` be set to NULL when its administrator is deleted;
    // without it the table would refuse the very cascade the schema asks PostgreSQL to perform.
    expect(historySql).toContain('pg_trigger_depth()');
  });

  it('sorts after every migration it depends on, so it is applied second', () => {
    // File names are timestamps, and `migrate.latest()` applies them in that order. The identity
    // tables supply the email rule it mirrors and the actor it references; the history migration
    // defines the trigger function it attaches.
    const names = readdirSync(MIGRATIONS).sort();
    const own = names.indexOf('20261114000002_account_deletions.ts');
    expect(own, 'the ledger migration is not in the migrations directory').toBeGreaterThanOrEqual(
      0,
    );

    for (const earlier of ['20261031000002_identity.ts', '20261105000001_status_history.ts']) {
      expect(names.indexOf(earlier), `${earlier} is not sorted before this migration`).toBeLessThan(
        own,
      );
    }
  });

  it('says on the schema what the table is for', () => {
    expect(statements).toContain('COMMENT ON TABLE account_deletions IS');
    for (const column of ['user_id', 'student_id', 'account_status', 'deleted_by']) {
      expect(statements, column).toContain(`COMMENT ON COLUMN account_deletions.${column} IS`);
    }
    expect(statements).toContain(
      'COMMENT ON CONSTRAINT account_deletions_role_valid ON account_deletions IS',
    );
  });
});

describe('rolling the ledger back', () => {
  it('refuses while a deletion is remembered, because the rows cannot be cleared', () => {
    // Dropping a table is refused by nothing, so the guard is the only thing between a rollback and
    // the loss of the record that those accounts existed. The trigger is attached before any
    // rollback runs, so the ordinary way out - delete the rows, then drop - is not available.
    expect(downStatements).toContain('IF EXISTS (SELECT 1 FROM account_deletions)');
    expect(downStatements).toContain('RAISE EXCEPTION');
    expect(downStatements).toContain("ERRCODE = 'object_not_in_prerequisite_state'");
  });

  it('drops the trigger before the table, and destroys nothing on the way', () => {
    expect(
      downStatements.indexOf('DROP TRIGGER IF EXISTS account_deletions_is_append_only'),
    ).toBeGreaterThanOrEqual(0);
    expect(downStatements.indexOf('DROP TRIGGER IF EXISTS')).toBeLessThan(
      downStatements.indexOf('DROP TABLE IF EXISTS account_deletions'),
    );

    // A rollback that could clear rows would be a second erasure, performed by whoever ran it.
    expect(downStatements).not.toMatch(/\bDELETE\b/u);
    expect(downStatements).not.toMatch(/TRUNCATE/u);
  });

  it('leaves the shared function in place for the ledgers still using it', () => {
    expect(downStatements).not.toMatch(/DROP (OR REPLACE )?FUNCTION/u);
    expect(downStatements).toContain('DROP TABLE IF EXISTS account_deletions');
  });
});
