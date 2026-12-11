import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ID_RECORD_LIVE_STATUSES, ID_RECORD_STATUSES, USER_ROLES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * Phase 6C gives the vocabulary's last unclaimed status its three records - a withdrawal has a
 * moment, a capacity and optionally a name - and the value of the rule is that none of the three can
 * drift apart from the others or from `status`. This is the same contract the other
 * `*-schema-contract.test.ts` files enforce: the text PostgreSQL was told, read against the
 * vocabularies in `@rh-sti/shared`, on a machine with no database.
 *
 * Four things here have no live-DB twin that a text-blind reader would notice, and are easy to undo
 * by accident, which is why they are frozen in words:
 *
 * - the null-safe comparison (`IS NOT DISTINCT FROM`, not `=`) that stops a deactivated row with no
 *   role from satisfying the rule by being neither TRUE nor FALSE. It is the release migration's trap
 *   and a second migration can fall into it just as well;
 * - branch C's refusal of a withdrawal record beside `replaced`, which is *stricter* than the release
 *   rule's same-status branch. It looks like a copy-paste mistake and is not one: issuance proves a
 *   `replaced` card was released and proves it was never withdrawn;
 * - the absence of a `DEFAULT now()` on `deactivated_at`, which would date every card the table gains
 *   and make the rule read a card still on the shelf as one the office had stopped;
 * - the shape of the rollback guard, which is the only reason `down()` is safe rather than silently
 *   destructive.
 *
 * What the rows themselves are is proved by `schema-integration.test.ts` and by
 * `deactivation-integration.test.ts`: the same inserts and updates, refused or accepted by a real
 * PostgreSQL, plus the catalogue state of the constraint.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL(
      '../src/db/migrations/20261111000002_id_records_deactivation_columns.ts',
      import.meta.url,
    ),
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

const body = constraintBody('id_records_deactivation_metadata_coherent');

/** The status literals of the branch that opens with `clause`, in the order written. */
function statusesIn(clause: string): string[] {
  const start = body.indexOf(clause);
  if (start === -1) throw new Error(`Branch "${clause}" was not found in the CHECK body.`);

  const list = body.slice(start, body.indexOf(')', start));
  return literalsIn(list).filter((literal) =>
    (ID_RECORD_STATUSES as readonly string[]).includes(literal),
  );
}

/** The three null-tests a branch ends with, counted because they are the rule's muscle. */
const allThreeNull =
  'deactivated_at IS NULL AND deactivated_by IS NULL AND deactivated_by_role IS NULL';

/** The CHECK with its layout flattened, so a branch's shape can be read as one phrase. */
const flatBody = body.replace(/\s+/g, ' ');

describe('id_records deactivation columns match the withdrawal contract', () => {
  it('adds exactly the three attribution columns, and none of them is required', () => {
    expect(countOf(statements, 'ADD COLUMN')).toBe(3);

    expect(columnDefinition('deactivated_by')).toContain(
      'uuid REFERENCES users (id) ON DELETE SET NULL',
    );
    expect(columnDefinition('deactivated_by_role')).toContain('text');
    expect(columnDefinition('deactivated_at')).toContain('timestamptz');

    for (const column of ['deactivated_by', 'deactivated_by_role', 'deactivated_at']) {
      // Nullable in the column, required in the rule: the difference is what lets a withdrawal
      // survive losing its administrator without losing its meaning.
      expect(columnDefinition(column), column).not.toContain('NOT NULL');
    }
  });

  it('writes no default into the timestamp, which would be a fabricated withdrawal', () => {
    // A `DEFAULT now()` would stamp every card this table gains, stopped or not, and the coherence
    // rule would then read a shelf card as one the office had withdrawn the moment it was created.
    expect(columnDefinition('deactivated_at')).not.toContain('DEFAULT');
    expect(statements).not.toMatch(/deactivated_at\s+(timestamptz\s+)?DEFAULT/iu);
  });

  it('names the withdrawing administrator and requires nobody', () => {
    // The same instruction the release migration carries, asserted as text because the easy future
    // edit is the tidy one: "a withdrawal with no name is untidy, make the column required".
    expect(body).not.toContain('deactivated_by IS NOT NULL');
    expect(body).not.toContain('coalesce(deactivated_by');

    // `SET NULL` is the only thing that can be true of a person who left, and it has to be paired with
    // a column that may be empty rather than a rule that forbids it.
    expect(statements).toContain('ON DELETE SET NULL');
  });

  it('requires a withdrawal to carry its moment and the office capacity, null-safely', () => {
    expect(body).toContain(`status = 'deactivated'`);
    expect(body).toContain('deactivated_at IS NOT NULL');
    expect(body).toContain(`deactivated_by_role IS NOT DISTINCT FROM 'admin'`);

    // The whole rule hinges on this. A CHECK passes on anything that is not FALSE, and `NULL = 'admin'`
    // is NULL, so the plain operator would let a deactivated row with no role at all through the first
    // branch while the other two stayed FALSE for it.
    expect(body).not.toMatch(/deactivated_by_role\s*=\s*'admin'/u);
  });

  it('refuses a withdrawal record on a card that was never stopped', () => {
    expect(statusesIn('status IN (')).toEqual([
      'pending_print',
      'printed',
      'ready_for_release',
      'released',
    ]);

    // Nothing has been claimed about a card the office still holds, and a card that left the shelf
    // through someone else's hands has no withdrawal to describe.
    expect(countOf(flatBody, allThreeNull)).toBe(2);
  });

  it('refuses a withdrawal record on a superseded card too, which is stricter than the release rule', () => {
    expect(statusesIn(`status = 'replaced'`)).toEqual(['replaced']);
    expect(flatBody).toContain(`status = 'replaced' AND ${allThreeNull}`);

    // Looks like a copy of `id_records_release_metadata_coherent` and is not one: that rule lets a
    // `replaced` card keep its hand-over because issuance can only supersede a released card, so the
    // hand-over really happened. Reaching `replaced` equally proves no withdrawal happened - 6C moves
    // `released` and nothing else, and issuance refuses a `deactivated` card - so this branch refuses
    // metadata for an act that cannot have occurred. Relaxing it would be a real change of meaning,
    // and the release rule's shape - the one a reader might expect copied here - is the edit to refuse.
    expect(body).not.toContain("status IN ('replaced', 'deactivated'");
  });

  it('agrees with the live-card vocabulary, which is how a withdrawal frees the student slot', () => {
    // `id_records_one_live_per_student` indexes exactly `ID_RECORD_LIVE_STATUSES`, and branch B is the
    // same four statuses in the same order. A card that cannot carry withdrawal metadata while it is
    // live and cannot stay live once it carries it is a card whose owner is free to be issued again -
    // which the migration achieves by classifying statuses, not by touching the index.
    expect(statusesIn('status IN (')).toEqual([...ID_RECORD_LIVE_STATUSES]);
    expect(ID_RECORD_LIVE_STATUSES).not.toContain('deactivated');

    expect(statements).not.toMatch(/CREATE INDEX/u);
    expect(statements).not.toContain('id_records_one_live_per_student');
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

  it('keeps the capacity inside the human roles, and the only role that withdraws', () => {
    const roles = literalsIn(body).filter((literal) =>
      (USER_ROLES as readonly string[]).includes(literal),
    );

    expect([...new Set(roles)]).toEqual(['admin']);
    // No `deactivated_by_role_valid`: the coherence rule settles this column's domain in every branch,
    // and a second CHECK would be a copy of a fact one writer owns.
    expect(statements).not.toContain('deactivated_by_role_valid');
  });

  it('installs the rule NOT VALID and validates it only against a database with nothing to excuse', () => {
    expect(statements).toMatch(/\)\s*NOT VALID/u);

    // The count runs between the two, and `VALIDATE` sits behind it: no fabricated backfill, no
    // deletion, and no blanket exemption for a schema that has nothing to hide.
    const counted = statements.indexOf('SELECT count(*)::int AS undocumented');
    const validated = statements.indexOf(
      'VALIDATE CONSTRAINT id_records_deactivation_metadata_coherent',
    );
    expect(counted).toBeGreaterThan(-1);
    expect(validated).toBeGreaterThan(counted);
    expect(statements).toContain('if (undocumented === 0)');

    // The predicate counts what the rule's first branch refuses, and nothing else. With no writer for
    // `deactivated` before this phase the expected answer is zero, which is why the migration stops
    // rather than backfilling when it is not.
    const countStart = statements.slice(counted, validated);
    expect(countStart).toContain(`status = 'deactivated'`);
    expect(countStart).toContain('deactivated_at IS NULL OR deactivated_by_role IS DISTINCT FROM');
    expect(countStart).not.toMatch(/UPDATE\s+id_records|INSERT INTO/u);
  });

  it('says on the constraint itself which half ran', () => {
    // Per-database state, so it is stored rather than assumed: an open exemption has to be legible
    // from the schema, not only from a report nobody keeps.
    expect(statements).toContain('COMMENT ON CONSTRAINT id_records_deactivation_metadata_coherent');
    expect(statements).toContain('VALIDATE CONSTRAINT id_records_deactivation_metadata_coherent;');

    for (const column of ['deactivated_at', 'deactivated_by', 'deactivated_by_role']) {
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
    // `changed_by`, `reviewed_by`, `performed_by` and now `released_by` have none either; the read this
    // column serves is "who stopped card X", answered from the card's own row by primary key.
    expect(statements).not.toMatch(/CREATE INDEX/u);
    expect(statements).not.toMatch(/performed_by|changed_by|reviewed_by|released_by/u);
  });

  it('leaves the release record, the reason columns and every other table alone', () => {
    expect(statements).not.toMatch(/ALTER TABLE\s+(?!id_records)\w+/u);
    expect(statements).not.toMatch(/DROP TABLE/u);

    // A withdrawn card keeps the hand-over that made it withdrawable, so 6B-A's rule is not this
    // migration's business - and the approved brief says so twice.
    for (const untouched of [
      'released_at',
      'released_by',
      'id_records_release_metadata_coherent',
    ]) {
      expect(statements, `expected no ${untouched} in the deactivation migration`).not.toContain(
        untouched,
      );
    }

    // No reason column, no status-history table, no new status: each was ruled out, and each is the
    // kind of addition that reads as an improvement later.
    expect(statements).not.toContain('deactivation_reason');
    expect(statements).not.toMatch(/\breason\b/u);
    expect(statements).not.toMatch(/id_record_status_history/u);

    // RFID is Phase 6D.
    for (const absent of ['rfid', 'print_batch', 'notification']) {
      expect(statements.toLowerCase()).not.toContain(absent);
    }
  });

  it('rolls back only where nothing was withdrawn, and says so', () => {
    // Dropping a column is refused by nothing, so the guard is the only thing between a rollback and
    // the loss of a record of a real act of the office.
    expect(downStatements).toContain('IF EXISTS');
    expect(downStatements).toContain('RAISE EXCEPTION');
    expect(downStatements).toContain(
      'WHERE deactivated_at IS NOT NULL OR deactivated_by IS NOT NULL OR deactivated_by_role IS NOT NULL',
    );
    expect(downStatements).toContain("ERRCODE = 'object_not_in_prerequisite_state'");

    // Constraint first: it is the only thing that reads the columns. Then the columns, which take the
    // foreign key and its comment with them.
    expect(
      downStatements.indexOf('DROP CONSTRAINT IF EXISTS id_records_deactivation_metadata_coherent'),
    ).toBeGreaterThan(-1);
    expect(downStatements.indexOf('DROP CONSTRAINT')).toBeLessThan(
      downStatements.indexOf('DROP COLUMN IF EXISTS deactivated_by'),
    );

    for (const column of ['deactivated_at', 'deactivated_by_role', 'deactivated_by']) {
      expect(downStatements).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }

    // The release trio belongs to 6B-A and survives this rollback untouched.
    expect(downStatements).not.toMatch(/released_at|released_by/u);
    expect(downStatements).not.toMatch(/DROP TABLE/u);
    expect(downStatements).not.toMatch(/UPDATE\s+id_records/u);
  });
});
