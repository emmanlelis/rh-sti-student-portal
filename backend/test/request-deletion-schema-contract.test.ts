import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * The contract the request-deletion migration holds, read from the DDL on a machine with no
 * database - the same shape as the other `*-schema-contract.test.ts` files.
 *
 * Two powers live here and the file separates them the way the screen does. Soft deletion is two
 * nullable columns, so nothing that already constrains a request has to be widened; purging is a
 * door in the status history's append-only trigger, so the interesting question is not whether the
 * door exists but how narrow it is. Both are properties of the SQL rather than of any service:
 *
 * - `deleted_at` carries no NOT NULL and no CHECK, and no status list is touched, because a deleted
 *   request sits outside the state machine instead of at a stage of it.
 * - the trigger keeps refusing `UPDATE` unconditionally and `DELETE` unless the transaction holds a
 *   ticket bound to *that* application - a purge of A must not be able to blank out B's decisions.
 * - the shared `reject_append_only_write()` is not edited, so the other two append-only tables keep
 *   the rule they were given.
 *
 * What the columns do in practice - a queue that hides the row, a purge that removes the bytes, a
 * `SET LOCAL` ticket that dies at commit - belongs to `request-deletion-integration.test.ts`.
 */

const MIGRATIONS = new URL('../src/db/migrations/', import.meta.url);

function migrationText(name: string): string {
  return readFileSync(fileURLToPath(new URL(name, MIGRATIONS)), 'utf8');
}

const migrationSql = migrationText('20261121000002_request_deletion.ts');
const historySql = migrationText('20261105000001_status_history.ts');

function sliceBetween(source: string, start: string, end: string): string {
  return source.slice(source.indexOf(start), source.indexOf(end));
}

const upSql = sliceBetween(migrationSql, 'export async function up', 'export async function down');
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

/** The body of the new trigger function, between the dollar-quoted `AS $fn$` markers. */
const functionBody = statements.split('$fn$')[1] ?? '';

/** Everything the function refuses: the branch that raises, not the branches that return. */
function refusalBranch(): string {
  const raise = functionBody.indexOf('RAISE EXCEPTION');
  const start = functionBody.lastIndexOf('IF', raise);
  return functionBody.slice(0, start);
}

describe('a deleted request is a mark, not a stage', () => {
  it('adds two nullable columns to the application and touches no other table', () => {
    expect(countAll(statements, 'ALTER TABLE')).toBe(1);
    expect(statements).toContain('ALTER TABLE id_applications');
    expect(statements).not.toMatch(
      /ALTER TABLE (id_records|replacement_requests|student_documents)/u,
    );
  });

  it('holds the deletion without insisting either column exists', () => {
    expect(statements).toMatch(/deleted_at\s+timestamptz,/u);
    expect(statements).toMatch(/deleted_by uuid REFERENCES users \(id\) ON DELETE SET NULL/u);
    // A live row has neither, so a NOT NULL here would describe a state no request is in most of
    // the time. SET NULL is the whole point: losing an administrator must not save a deletion
    // hostage, and must not refuse the account deletion the office already approved.
    expect(statements).not.toMatch(/deleted_at\s+timestamptz NOT NULL/u);
    expect(statements).not.toMatch(/deleted_by\s+uuid NOT NULL/u);
  });

  it('widens no status list and adds no constraint', () => {
    // The reason `deleted_at` is a column: the status CHECKs, the shared array and the transition
    // table all stay as the review screens learned them.
    expect(statements).not.toMatch(/CHECK/u);
    expect(statements).not.toMatch(/ADD CONSTRAINT|DROP CONSTRAINT/u);
    expect(statements).not.toMatch(/APPLICATION_STATUSES|application_status_check/u);
  });

  it('indexes the live rows the way every list reads them', () => {
    expect(statements).toContain(
      'CREATE INDEX id_applications_live_idx ON id_applications (created_at)',
    );
    expect(statements).toContain('WHERE deleted_at IS NULL');
    // Partial, because the read that wants it asks "which requests still count" and never scans
    // the set aside rows in the same statement as the live ones.
    expect(statements).not.toMatch(/CREATE UNIQUE INDEX/u);
  });
});

describe('the one door out of the audit trail', () => {
  it('gives the history its own function and leaves the shared one alone', () => {
    expect(statements).toContain('CREATE OR REPLACE FUNCTION reject_status_history_write()');
    expect(statements).toContain('FOR EACH ROW EXECUTE FUNCTION reject_status_history_write()');
    expect(statements).not.toMatch(/CREATE OR REPLACE FUNCTION reject_append_only_write/u);
    // `id_print_events` and `account_deletions` keep the unmodified rule, so a purge cannot be a
    // precedent that quietly reaches them.
    expect(statements).not.toMatch(/id_print_events|account_deletions/u);
  });

  it('keeps the trigger name, the fired events and the table', () => {
    expect(statements).toContain(
      'DROP TRIGGER application_status_history_is_append_only ON application_status_history',
    );
    expect(statements).toContain('BEFORE UPDATE OR DELETE ON application_status_history');
    // One trigger, replaced rather than added: two guards on one table means the looser one wins
    // only if the stricter one happens to raise last.
    expect(countAll(statements, 'CREATE TRIGGER')).toBe(1);
  });

  it('carries over the exemption for referential actions', () => {
    expect(functionBody).toContain('IF pg_trigger_depth() > 1 THEN');
    expect(historySql).toContain('pg_trigger_depth()');
    // `changed_by ... ON DELETE SET NULL` arrives from `users` as a referential action; without the
    // exemption an administrator's account deletion would be refused by the decisions they signed.
    expect(refusalBranch()).toContain('RETURN OLD');
    expect(refusalBranch()).toContain('RETURN NEW');
  });

  it('opens the door for DELETE only, and only for the application the ticket names', () => {
    expect(statements).toContain("IF TG_OP = 'DELETE' AND current_setting(");
    expect(statements).toContain(') = OLD.application_id::text THEN');
    expect(migrationSql).toContain("const PURGE_TICKET = 'app.purge_of'");
    // One read of the setting, inside the DELETE-only branch: an ordinary statement without a
    // ticket gets NULL from `missing_ok` rather than an error, and a ticket for A is no use at B's
    // rows.
    expect(countAll(functionBody, 'current_setting(')).toBe(1);
    expect(functionBody).toContain('OLD.application_id::text');
    expect(functionBody).not.toMatch(/TG_OP = 'UPDATE'/u);
  });

  it('still raises the same refusal, with the same code, for everything else', () => {
    expect(statements).toContain(
      "RAISE EXCEPTION 'Table % is append-only; % is not allowed', TG_TABLE_NAME, TG_OP",
    );
    expect(statements).toContain("ERRCODE = 'check_violation'");
    expect(historySql).toContain("ERRCODE = 'check_violation'");
  });

  it('states on the schema what the columns are for', () => {
    expect(statements).toContain('COMMENT ON COLUMN id_applications.deleted_at IS');
    expect(statements).toContain('COMMENT ON COLUMN id_applications.deleted_by IS');
  });
});

describe('rolling the deletion schema back', () => {
  it('hands the history back to the shared function before dropping its own', () => {
    expect(downStatements).toContain('FOR EACH ROW EXECUTE FUNCTION reject_append_only_write()');
    expect(
      downStatements.indexOf('FOR EACH ROW EXECUTE FUNCTION reject_append_only_write()'),
    ).toBeLessThan(downStatements.indexOf('DROP FUNCTION IF EXISTS reject_status_history_write()'));
    // Nothing in the shared rule is replaced here - only the trigger's function changes.
    expect(downStatements).not.toMatch(/CREATE (OR REPLACE )?FUNCTION/u);
  });

  it('drops the index and both columns, and destroys no rows', () => {
    expect(downStatements).toContain('DROP INDEX IF EXISTS id_applications_live_idx');
    expect(downStatements).toContain('DROP COLUMN IF EXISTS deleted_by');
    expect(downStatements).toContain('DROP COLUMN IF EXISTS deleted_at');
    // The one word `DELETE` appears as here is the trigger's event list; nothing in a rollback
    // reaches a row.
    expect(downStatements).not.toMatch(/\bDELETE FROM\b|TRUNCATE/u);
  });

  it('sorts after the tables it alters and the trigger function it replaces', () => {
    const names = readdirSync(MIGRATIONS).sort();
    const own = names.indexOf('20261121000002_request_deletion.ts');
    expect(own, 'this migration is missing from the directory').toBeGreaterThanOrEqual(0);

    for (const earlier of [
      '20261031000002_identity.ts',
      '20261031000003_applications.ts',
      '20261105000001_status_history.ts',
    ]) {
      expect(names.indexOf(earlier), `${earlier} sorts after this migration`).toBeLessThan(own);
    }
    // Not "the newest file" - the framing migration came after it and that is fine. What has to stay
    // true is that nothing later re-points the history trigger at the function this one replaced. So
    // the filter is on that trigger, not on the shared function: any number of later tables may hang
    // `reject_append_only_write()` from their own trigger - the print events, the deletions, the
    // campus ledger all do - and the only one that may be re-pointed at it is the history.
    const historyMigrations = names.filter((name) => {
      const text = migrationText(name);
      return (
        text.includes('ON application_status_history') &&
        text.includes('FOR EACH ROW EXECUTE FUNCTION reject_append_only_write()')
      );
    });
    expect(historyMigrations.at(-1)).toBe('20261121000002_request_deletion.ts');
  });
});

function countAll(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}
