import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Phase 5B Group 3 is the first writer `id_records` ever had, and 5A left that table without an
 * `updated_at` trigger for a reason it wrote down: no column was written, so nothing could be
 * stale. Issuance writes one - it moves the superseded card to `replaced` - so the promise in
 * that header is what this migration keeps.
 *
 * The rule it protects is the one the brief states: do not change accepted Phase 5A schema
 * decisions. A trigger is not a change to a decision; a new CHECK, a dropped column, or a widened
 * constraint would be. So the assertions here are that the file adds exactly one trigger, executes
 * the function that already exists, and touches nothing else - while the trigger it copies is the
 * one the ledger already uses, not a second implementation of the same rule.
 *
 * What PostgreSQL accepts is not tested here; `replacement-issuance-integration.test.ts` updates a
 * real card and reads the timestamp the server wrote.
 */

const NAME = '20261109000001_id_records_updated_at.ts';

function sourceOf(file: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../src/db/migrations/${file}`, import.meta.url)),
    'utf8',
  );
}

const migrationSource = sourceOf(NAME);

/** Everything after the first block comment, which is this migration's header. */
const afterHeader = migrationSource.slice(migrationSource.indexOf('*/') + 2);

/** The header argues for its omissions in prose, so absence is asserted against code only. */
const code = afterHeader
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

const up = code.slice(
  code.indexOf('export async function up'),
  code.indexOf('export async function down'),
);
const down = code.slice(code.indexOf('export async function down'));

const TRIGGER = 'id_records_set_updated_at';

describe('the id_records timestamp trigger migration', () => {
  it('creates exactly one trigger, on the table that finally has a writer', () => {
    const created = [...code.matchAll(/CREATE TRIGGER (\w+)/g)].map((match) => match[1]);
    expect(created).toEqual([TRIGGER]);

    expect(up).toContain(`BEFORE UPDATE ON id_records`);
    expect(up).toContain('FOR EACH ROW');
  });

  it('attaches the function every other mutable table already uses', () => {
    // One implementation of "keep `updated_at` honest", shared by the applications, the ledger and
    // now the cards. A second function would be a second rule to keep in step.
    expect(up).toContain('EXECUTE FUNCTION set_updated_at()');

    const ledger = sourceOf('20261107000002_replacement_requests.ts');
    expect(ledger).toContain('EXECUTE FUNCTION set_updated_at()');
  });

  it('changes no constraint, column or table', () => {
    expect(code).not.toMatch(/\bCREATE TABLE\b/);
    expect(code).not.toMatch(/\bDROP TABLE\b/);
    expect(code).not.toMatch(/\bADD COLUMN\b/);
    expect(code).not.toMatch(/\bDROP COLUMN\b/);
    expect(code).not.toMatch(/\bCREATE INDEX\b/);
    expect(code).not.toMatch(/\bCREATE (OR REPLACE )?FUNCTION\b/);
    expect(code).not.toMatch(/CONSTRAINT/);

    const altered = [...code.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]);
    expect(altered).toEqual([]);
  });

  it('leaves the three rules issuance depends on where they are', () => {
    // Named rather than described, because these are the constraints the new writer has to satisfy
    // and the ones a reader might expect this file to widen in order to make issuance easier.
    for (const rule of [
      'id_records_application_unique',
      'id_records_one_live_per_student',
      'id_records_replacement_chain_coherent',
    ]) {
      expect(code).not.toContain(rule);
    }
  });

  it('adds no data rewrite and invents no printing column', () => {
    // Stated as statements rather than words: `BEFORE UPDATE ON id_records` is the trigger, and the
    // thing that must be absent is a statement that changes rows.
    expect(code).not.toMatch(/\bUPDATE\s+\w+\s+SET\b/);
    expect(code).not.toMatch(/\bDELETE FROM\b/);
    expect(code).not.toMatch(/\bINSERT INTO\b/);

    // Deferred by 5A and still deferred: nothing here pretends to know when a card was printed or
    // released, because issuance does not need to know.
    for (const column of ['released_at', 'printed_at', 'print_batch', 'rfid_uid']) {
      expect(code).not.toContain(column);
    }
  });

  it('documents the column the way the new rule reads', () => {
    expect(up).toContain(`COMMENT ON COLUMN id_records.updated_at IS`);
    expect(up).toContain(TRIGGER);
  });

  it('drops only the trigger, and keeps the column', () => {
    expect(down).toContain(`DROP TRIGGER IF EXISTS ${TRIGGER} ON id_records`);

    const dropped = [...down.matchAll(/DROP TRIGGER IF EXISTS (\w+)/g)].map((match) => match[1]);
    expect(dropped).toEqual([TRIGGER]);

    // The column belongs to 5A. A rollback of an additive trigger that also deleted a column would
    // destroy data the table was created with.
    expect(down).not.toMatch(/\bDROP COLUMN\b/);
    expect(down).not.toMatch(/\bCOMMENT ON COLUMN id_records\.updated_at IS NULL\b/);
  });

  it('sorts after the migration whose promise it keeps', () => {
    const names = readdirSync(new URL('../src/db/migrations/', import.meta.url)).sort();
    const own = names.indexOf(NAME);
    expect(own, 'this migration is not in the migrations directory').toBeGreaterThanOrEqual(0);

    for (const earlier of [
      '20261031000002_identity.ts',
      '20261107000001_id_records.ts',
      '20261108000002_never_submitted_statuses.ts',
    ]) {
      expect(names.indexOf(earlier), `${earlier} must apply first`).toBeLessThan(own);
    }
  });
});
