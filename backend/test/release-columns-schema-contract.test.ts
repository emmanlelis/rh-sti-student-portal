import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ID_RECORD_STATUSES, USER_ROLES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * Phase 6B's release columns restate one workflow fact three times - a hand-over has a moment, a
 * capacity and optionally a name - and the whole value of the rule is that the three cannot drift
 * apart from each other or from `status`. This is the same contract the other
 * `*-schema-contract.test.ts` files enforce: the text PostgreSQL was told, read against the
 * vocabularies in `@rh-sti/shared`, on a machine with no database.
 *
 * Four things here have no live-DB twin and are easy to undo by accident, which is why they are
 * frozen in text:
 *
 * - the null-safe comparison (`IS NOT DISTINCT FROM`, not `=`) that stops a released row with no role
 *   from satisfying the rule by being neither TRUE nor FALSE;
 * - the absence of any requirement that `released_by` be non-null, which the brief asks for
 *   explicitly and a well-meaning tightening would undo;
 * - the absence of a `DEFAULT now()` on `released_at`, which would write a hand-over timestamp onto
 *   every card created from now on - a fabricated release event, in a column default;
 * - the shape of the rollback guard, which is the only reason `down()` is safe rather than silently
 *   destructive.
 *
 * What the rows themselves are is proved by `schema-integration.test.ts`: the same inserts and
 * updates, refused or accepted by a real PostgreSQL, plus the catalogue state of the constraint.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261111000001_id_records_release_columns.ts', import.meta.url),
  ),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

const downSql = migrationSql.slice(migrationSql.indexOf('export async function down'));

/**
 * Comment lines argue in prose, and this migration's prose names the columns and statuses it refuses
 * to create. Absence assertions therefore read statements only, with both comment styles removed.
 */
function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

const statements = statementsOf(upSql);
const downStatements = statementsOf(downSql);

/** Walk the balanced parentheses of one CHECK, and fail loudly if the constraint moved. */
function constraintBody(constraintName: string): string {
  const marker = `CONSTRAINT ${constraintName} CHECK (`;
  const start = statements.indexOf(marker);

  if (start === -1) {
    throw new Error(`CHECK constraint "${constraintName}" was not found in the up() SQL.`);
  }

  let cursor = start + marker.length;
  let depth = 1;
  while (cursor < statements.length && depth > 0) {
    const character = statements[cursor];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    cursor += 1;
  }

  return statements.slice(start + marker.length, cursor - 1);
}

function literalsIn(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** A column definition, read as far as the end of its line. */
function columnDefinition(column: string): string {
  const match = upSql.match(new RegExp(`^\\s*ADD COLUMN\\s+${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${column}" was not added in the up() SQL.`);
  return match[0];
}

const body = constraintBody('id_records_release_metadata_coherent');

/** The three relationships a card has to being handed over, as the CHECK names them. */
function statusesIn(clause: string): string[] {
  const start = body.indexOf(clause);
  if (start === -1) throw new Error(`Branch "${clause}" was not found in the CHECK body.`);

  const list = body.slice(start, body.indexOf(')', start));
  return literalsIn(list).filter((literal) =>
    (ID_RECORD_STATUSES as readonly string[]).includes(literal),
  );
}

describe('id_records release columns match the release contract', () => {
  it('adds exactly the three attribution columns, and none of them is required', () => {
    expect(countOf(statements, 'ADD COLUMN')).toBe(3);

    expect(columnDefinition('released_by')).toContain(
      'uuid REFERENCES users (id) ON DELETE SET NULL',
    );
    expect(columnDefinition('released_by_role')).toContain('text');
    expect(columnDefinition('released_at')).toContain('timestamptz');

    for (const column of ['released_by', 'released_by_role', 'released_at']) {
      // Nullable in the column, required in the rule: the difference is what lets a release survive
      // losing its administrator without losing its meaning.
      expect(columnDefinition(column), column).not.toContain('NOT NULL');
    }
  });

  it('writes no default into the timestamp, which would be a fabricated hand-over', () => {
    // A `DEFAULT now()` would stamp every card this table gains, released or not, and the coherence
    // rule would then read a shelf card as one that left the office the moment it was created.
    expect(columnDefinition('released_at')).not.toContain('DEFAULT');
    expect(statements).not.toMatch(/released_at\s+(timestamptz\s+)?DEFAULT/iu);
  });

  it('names the releasing administrator and requires nobody', () => {
    // The brief's explicit instruction, asserted as text because the easy future edit is the tidy one:
    // "a release with no name is untidy, make the column required".
    expect(body).not.toContain('released_by IS NOT NULL');
    expect(body).not.toContain('coalesce(released_by');

    // `SET NULL` is the only thing that can be true of a person who left, and it has to be paired with
    // a column that may be empty rather than a rule that forbids it.
    expect(statements).toContain('ON DELETE SET NULL');
  });

  it("requires a release to carry its moment and the office's capacity, null-safely", () => {
    expect(body).toContain(`status = 'released'`);
    expect(body).toContain('released_at IS NOT NULL');
    expect(body).toContain(`released_by_role IS NOT DISTINCT FROM 'admin'`);

    // The whole rule hinges on this. A CHECK passes on anything that is not FALSE, and `NULL = 'admin'`
    // is NULL, so the plain operator would let a released row with no role at all through the first
    // branch while the other two stayed FALSE for it.
    expect(body).not.toMatch(/released_by_role\s*=\s*'admin'/u);
  });

  it('refuses a record on a card that never left the shelf, and half a record on one that closed', () => {
    expect(statusesIn('status IN (')).toEqual(['pending_print', 'printed', 'ready_for_release']);

    const closed = statusesIn(`status IN ('replaced'`);
    expect(closed).toEqual(['replaced', 'deactivated']);

    // A closed card keeps the whole record or none of it, and "none of it" is what every card that
    // predates these columns looks like - so the exemption and the rule agree rather than overlap.
    expect(body).toContain(
      '(released_at IS NULL AND released_by IS NULL AND released_by_role IS NULL)',
    );
  });

  it('partitions the card vocabulary, so a new status cannot arrive unclassified', () => {
    const named = [
      ...new Set(
        literalsIn(body).filter((literal) =>
          (ID_RECORD_STATUSES as readonly string[]).includes(literal),
        ),
      ),
    ].sort();

    expect(named).toEqual([...ID_RECORD_STATUSES].sort());
  });

  it('keeps the capacity inside the human roles, and the only role that releases', () => {
    const roles = literalsIn(body).filter((literal) =>
      (USER_ROLES as readonly string[]).includes(literal),
    );

    expect([...new Set(roles)]).toEqual(['admin']);
    // No `released_by_role_valid`: the coherence rule settles this column's domain in every branch,
    // and a second CHECK would be a copy of a fact one writer owns.
    expect(statements).not.toContain('released_by_role_valid');
  });

  it('installs the rule NOT VALID and validates it only against a database with nothing to excuse', () => {
    expect(statements).toMatch(/\)\s*NOT VALID/u);

    // The count runs between the two, and `VALIDATE` sits behind it: no fabricated backfill, no
    // deletion, and no blanket exemption for a schema that has nothing to hide.
    const counted = statements.indexOf('SELECT count(*)::int AS undocumented');
    const validated = statements.indexOf(
      'VALIDATE CONSTRAINT id_records_release_metadata_coherent',
    );
    expect(counted).toBeGreaterThan(-1);
    expect(validated).toBeGreaterThan(counted);
    expect(statements).toContain('if (undocumented === 0)');

    // The predicate counts what the rule refuses, and nothing else.
    const countStart = statements.slice(counted, validated);
    expect(countStart).toContain(`status = 'released'`);
    expect(countStart).toContain('released_at IS NULL OR released_by_role IS DISTINCT FROM');
  });

  it('says on the constraint itself which half ran', () => {
    // Per-database state, so it is stored rather than assumed: an open exemption has to be legible
    // from the schema, not only from a report nobody keeps.
    expect(statements).toContain('COMMENT ON CONSTRAINT id_records_release_metadata_coherent');
    expect(statements).toContain('VALIDATE CONSTRAINT id_records_release_metadata_coherent;');

    for (const column of ['released_at', 'released_by', 'released_by_role']) {
      expect(statements).toContain(`COMMENT ON COLUMN id_records.${column} IS`);
    }
  });

  it('fabricates nothing: no update, no insert, no backfill, no new table', () => {
    expect(statements).not.toMatch(/UPDATE\s+id_records/u);
    expect(statements).not.toMatch(/INSERT INTO/u);
    expect(statements).not.toMatch(/CREATE TABLE/u);
    expect(statements).not.toContain('set_updated_at');
  });

  it('follows the FK-index convention, which for an actor column means no index', () => {
    // `changed_by`, `reviewed_by` and `performed_by` have none either; the read this column serves is
    // "who released card X", answered from the card's own row by primary key.
    expect(statements).not.toMatch(/CREATE INDEX/u);
    expect(statements).not.toMatch(/performed_by|changed_by|reviewed_by/u);
  });

  it('leaves every other table, column and status alone', () => {
    expect(statements).not.toMatch(/ALTER TABLE\s+(?!id_records)\w+/u);
    expect(statements).not.toMatch(/DROP TABLE/u);

    // The validity window is a question about the printed card, not about the hand-over.
    for (const untouched of [
      'valid_from',
      'valid_until',
      'id_number',
      'issue_type',
      'deleted_at',
    ]) {
      expect(statements, `expected no ${untouched} in the release migration`).not.toContain(
        untouched,
      );
    }

    // RFID is Phase 6D, and deactivation is 6C: this file classifies `deactivated` and stops there.
    for (const absent of ['rfid', 'print_batch', 'notification']) {
      expect(statements.toLowerCase()).not.toContain(absent);
    }
  });

  it('rolls back only where nothing was handed over, and says so', () => {
    // Dropping a column is refused by nothing, so the guard is the only thing between a rollback and
    // the loss of a record of a real event.
    expect(downStatements).toContain('IF EXISTS');
    expect(downStatements).toContain('RAISE EXCEPTION');
    expect(downStatements).toContain(
      'WHERE released_at IS NOT NULL OR released_by IS NOT NULL OR released_by_role IS NOT NULL',
    );

    // Constraint first: it is the only thing that reads the columns. Then the columns, which take the
    // foreign key and its comment with them.
    expect(
      downStatements.indexOf('DROP CONSTRAINT IF EXISTS id_records_release_metadata_coherent'),
    ).toBeGreaterThan(-1);
    expect(downStatements.indexOf('DROP CONSTRAINT')).toBeLessThan(
      downStatements.indexOf('DROP COLUMN IF EXISTS released_by'),
    );

    for (const column of ['released_at', 'released_by_role', 'released_by']) {
      expect(downStatements).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }

    expect(downStatements).not.toMatch(/DROP TABLE/u);
    expect(downStatements).not.toMatch(/UPDATE\s+id_records/u);
  });
});
