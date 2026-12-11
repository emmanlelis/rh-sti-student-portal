import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * The contract the emergency-contact columns exist to hold, read from the migration text on a
 * machine with no database - the same shape as the other `*-schema-contract.test.ts` files.
 *
 * The whole value of `students_emergency_contact_coherent` is that a contact cannot arrive in
 * pieces: a name with no number is a card that prints somebody who cannot be called, and that is
 * worse than a card with no emergency block at all. It is a property of the CHECK, so it is frozen
 * here rather than trusted to a fixture that happens to write all three.
 *
 * What is deliberately absent is as much of the contract as what is present, and each absence has
 * a way it could be undone by a tidy-looking edit:
 *
 * - the `IS NOT NULL AND length(btrim(x)) > 0` leaf form, which a refactor into a bare
 *   `btrim(x) <> ''` would quietly break, because a CHECK passes on anything that is not FALSE;
 * - the missing ceiling on each column, which belongs to the API and to the register form exactly
 *   like `address` and `contact_number` above it - the database decides presence, not length;
 * - the missing `NOT VALID`, because the first branch is TRUE for every row that predates the
 *   columns, so there is nothing to excuse and a validated rule is the schema a fresh install
 *   ends up with.
 *
 * What the rows themselves do - all three written by a real registration, a half contact refused
 * by a real PostgreSQL - is proved by `emergency-contact-integration.test.ts`.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261114000001_student_emergency_contact.ts', import.meta.url),
  ),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

const downSql = migrationSql.slice(migrationSql.indexOf('export async function down'));

/** Comment lines argue in prose, and this migration's prose names the rows it refuses to create. */
function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

const statements = statementsOf(upSql);
const downStatements = statementsOf(downSql);

const COLUMNS = [
  'emergency_contact_name',
  'emergency_contact_relation',
  'emergency_contact_number',
] as const;

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Walk the balanced parentheses of the CHECK, and fail loudly if the constraint moved. */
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

/** A column definition, read as far as the end of its line. */
function columnDefinition(column: string): string {
  const match = upSql.match(new RegExp(`^\\s*ADD COLUMN\\s+${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${column}" was not added in the up() SQL.`);
  return match[0];
}

const body = constraintBody('students_emergency_contact_coherent');

/** The two relationships a row has to this data: it holds none of it, or all of it. */
const branches = body.split(/\bOR\b/u);

describe('students emergency contact columns match the printing contract', () => {
  it('adds exactly the three columns, nullable, on the table the student types into', () => {
    expect(countOccurrences(statements, 'ADD COLUMN')).toBe(3);

    for (const column of COLUMNS) {
      expect(columnDefinition(column), column).toContain('text');
      // Nullable in the column, required in the rule: the pair is what lets an account opened
      // before this migration exist at all.
      expect(columnDefinition(column), column).not.toContain('NOT NULL');
    }

    expect(statements).not.toMatch(/ALTER TABLE\s+(?!students)\w+/u);
  });

  it('gives the three columns one rule, and gives no other table one', () => {
    expect(countOccurrences(statements, 'ADD CONSTRAINT')).toBe(1);
    expect(statements).toContain('CONSTRAINT students_emergency_contact_coherent');
  });

  it('partitions the contact into all of it and none of it', () => {
    // Two branches and no third: a row that half-supplied a contact matches neither, and a CHECK
    // that is FALSE for every branch is FALSE for the row.
    expect(branches).toHaveLength(2);

    for (const column of COLUMNS) {
      // Every column is tested in both branches. A column that appears in only one is a column a
      // partial contact can still be written with.
      expect(
        branches.filter((branch) => branch.includes(column)),
        column,
      ).toHaveLength(2);
      expect(body, column).toContain(`${column} IS NULL`);
      expect(body, column).toContain(`${column} IS NOT NULL`);
    }
  });

  it('tests presence in the null-safe form, because a CHECK passes on anything that is not FALSE', () => {
    for (const column of COLUMNS) {
      // `length(btrim(NULL)) > 0` is NULL, so a bare `btrim(x) <> ''` would make the full branch
      // NULL for exactly the partial row the rule exists to refuse.
      expect(body, column).toContain(`${column} IS NOT NULL AND length(btrim(${column})) > 0`);
    }

    expect(body).not.toMatch(/btrim\(\w+\)\s*(<>|!=)\s*''/u);
  });

  it('leaves the ceilings to the API, as it leaves every other typed field', () => {
    // The database decides that a contact is complete. How many characters each part may hold is
    // `EMERGENCY_CONTACT_TEXT_LIMITS`'s business, and `address` and `contact_number` are stored the
    // same way - a length cap here would be a second authority free to drift from the first.
    expect(statements).not.toMatch(/length\(\w+\)\s*<=/u);
    // Three presence tests, each of them against zero: the rule asks whether anything is there and
    // never how much.
    expect(countOccurrences(body, '> 0')).toBe(3);
    expect(body).not.toMatch(/[<>=]\s*[1-9]/u);
  });

  it('validates the rule in place, because nothing that predates it can break it', () => {
    // The three columns are NULL everywhere one statement after being added, which makes the first
    // branch TRUE for every existing row. An exemption would be a permanent hole for no reason.
    expect(statements).not.toContain('NOT VALID');
    expect(statements).not.toContain('VALIDATE CONSTRAINT');
    expect(statements).not.toMatch(/SELECT count/u);
  });

  it('fabricates nothing: no backfill, no contact remembered after the fact', () => {
    expect(statements).not.toMatch(/UPDATE\s+students/u);
    expect(statements).not.toMatch(/INSERT INTO/u);
    expect(statements).not.toMatch(/CREATE TABLE/u);
    // The only read this data serves is "what does this student's card print", answered from the
    // student's own row by primary key - the same reason no other profile column is indexed.
    expect(statements).not.toMatch(/CREATE (UNIQUE )?INDEX/u);
  });

  it('says on the schema what each column is for', () => {
    for (const column of COLUMNS) {
      expect(statements).toContain(`COMMENT ON COLUMN students.${column} IS`);
    }
    expect(statements).toContain('COMMENT ON CONSTRAINT students_emergency_contact_coherent');
  });

  it('rolls back only where nobody has typed a contact, and says so', () => {
    // Dropping a column is refused by nothing, so the guard is the only thing between a rollback
    // and the loss of details somebody typed about their family.
    expect(downStatements).toContain('IF EXISTS');
    expect(downStatements).toContain('RAISE EXCEPTION');
    expect(downStatements).toContain('WHERE emergency_contact_name IS NOT NULL');
    expect(downStatements).toContain("ERRCODE = 'object_not_in_prerequisite_state'");

    // Constraint first: it is the only thing that reads the columns.
    expect(
      downStatements.indexOf('DROP CONSTRAINT IF EXISTS students_emergency_contact_coherent'),
    ).toBeGreaterThan(-1);
    expect(downStatements.indexOf('DROP CONSTRAINT')).toBeLessThan(
      downStatements.indexOf('DROP COLUMN IF EXISTS emergency_contact_name'),
    );

    for (const column of COLUMNS) {
      expect(downStatements).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }

    expect(downStatements).not.toMatch(/DROP TABLE/u);
  });
});
