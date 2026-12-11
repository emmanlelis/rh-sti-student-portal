import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ALLOWED_IMAGE_MIME_TYPES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The contract the avatar columns exist to hold, read from the migration text on a machine with no
 * database - the same shape as the other `*-schema-contract.test.ts` files.
 *
 * An avatar is a reference into a volume the API never exposes, so the only thing that keeps the
 * reference honest is that it arrives whole: a key with no MIME type is an `<img>` served under a
 * guessed type, and a type with no key is a page that 500s every time it draws itself. Neither is a
 * state a route should be trusted to avoid alone, which is why it is a CHECK and why the CHECK is
 * frozen here rather than hoped for by a fixture that happens to write all three.
 *
 * The one thing a paraphrase gets wrong is the allowlist, so this file does not paraphrase it: the
 * types the column admits are read out of `@rh-sti/shared`, which is the same module the byte
 * inspector refuses everything else with. A migration that widened it to admit, say, a GIF would fail
 * here on a machine that has no PostgreSQL and no upload.
 *
 * What the rows themselves do - bytes written, the displaced object deleted, another student refused
 * - is proved by `profile-photo.test.ts` and, against PostgreSQL, by
 * `profile-edit-integration.test.ts`.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261120000001_student_profile_photo.ts', import.meta.url),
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

const COLUMNS = ['profile_photo_key', 'profile_photo_mime', 'profile_photo_updated_at'] as const;

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Walk the balanced parentheses of a CHECK, and fail loudly if the constraint moved. */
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
  const match = upSql.match(new RegExp(`ADD COLUMN\\s+${column}\\s+([^,;\\n]*)`));
  if (!match) throw new Error(`Column "${column}" was not added in the up() SQL.`);
  return match[1] ?? '';
}

const coherent = constraintBody('students_profile_photo_coherent');
const mimeValid = constraintBody('students_profile_photo_mime_valid');

/** The two relationships a row has to this data: it holds none of it, or all of it. */
const branches = coherent.split(/\bOR\b/u);

describe('students profile photo columns match what the API serves', () => {
  it('adds exactly the three columns, nullable, on the table the student reads themselves from', () => {
    expect(countOccurrences(statements, 'ADD COLUMN')).toBe(3);

    for (const column of COLUMNS) {
      expect(columnDefinition(column), column).not.toBe('');
      // Nullable in the column, required in the rule: the pair is what lets an account that never
      // chose a picture exist at all.
      expect(columnDefinition(column), column).not.toContain('NOT NULL');
    }

    expect(columnDefinition('profile_photo_key')).toContain('text');
    expect(columnDefinition('profile_photo_mime')).toContain('text');
    expect(columnDefinition('profile_photo_updated_at')).toContain('timestamptz');

    expect(statements).not.toMatch(/ALTER TABLE\s+(?!students)\w+/u);
  });

  it('gives the columns two rules, and gives no other table one', () => {
    expect(countOccurrences(statements, 'ADD CONSTRAINT')).toBe(2);
    expect(statements).toContain('CONSTRAINT students_profile_photo_coherent');
    expect(statements).toContain('CONSTRAINT students_profile_photo_mime_valid');
  });

  it('partitions the reference into all of it and none of it', () => {
    // Two branches and no third: a row that half-supplied an avatar matches neither, and a CHECK that
    // is FALSE for every branch is FALSE for the row.
    expect(branches).toHaveLength(2);

    for (const column of COLUMNS) {
      expect(
        branches.filter((branch) => branch.includes(column)),
        column,
      ).toHaveLength(2);
      expect(coherent, column).toContain(`${column} IS NULL`);
      expect(coherent, column).toContain(`${column} IS NOT NULL`);
    }
  });

  it('tests presence in the null-safe form, because a CHECK passes on anything that is not FALSE', () => {
    for (const column of ['profile_photo_key', 'profile_photo_mime'] as const) {
      // `length(btrim(NULL)) > 0` is NULL, so a bare `btrim(x) <> ''` would make the full branch NULL
      // for exactly the half-written reference the rule exists to refuse.
      expect(coherent, column).toContain(`${column} IS NOT NULL AND length(btrim(${column})) > 0`);
    }

    expect(coherent).not.toMatch(/btrim\(\w+\)\s*(<>|!=)\s*''/u);
  });

  it('admits exactly the types the byte inspector can produce', () => {
    // One vocabulary, two doors. `validateImage` sniffs these types and refuses every other signature,
    // so a column that accepted more would be a promise the upload path cannot keep - and a column
    // that accepted fewer would refuse a picture the API had already stored.
    expect(ALLOWED_IMAGE_MIME_TYPES).toHaveLength(2);
    for (const mimeType of ALLOWED_IMAGE_MIME_TYPES) {
      expect(mimeValid, mimeType).toContain(`'${mimeType}'`);
    }

    expect(countOccurrences(mimeValid, "'image/")).toBe(ALLOWED_IMAGE_MIME_TYPES.length);
    expect(mimeValid).toContain('profile_photo_mime IS NULL OR');
  });

  it('leaves the measurements out, because an avatar is drawn and not judged', () => {
    // The card's photograph carries width, height and a digest because a reviewer reasons about them.
    // Three more columns here would be three more ways for a picture the student may replace every
    // minute to disagree with itself. Judged on the columns, not the prose - the comment that
    // explains where the key points mentions the shard it lives in.
    const addedColumns = [...statements.matchAll(/ADD COLUMN\s+(\w+)\s+([^\n,]*)/gu)]
      .map(([name, definition]) => `${name} ${definition}`)
      .join('\n')
      .toLowerCase();

    expect(addedColumns).not.toBe('');

    for (const absent of ['width', 'height', 'sha', 'byte', 'size']) {
      expect(addedColumns, absent).not.toContain(absent);
    }
  });

  it('validates the rules in place, because nothing that predates them can break them', () => {
    // The three columns are NULL everywhere one statement after being added, which makes the first
    // branch TRUE for every existing row. An exemption would be a permanent hole for no reason.
    expect(statements).not.toContain('NOT VALID');
    expect(statements).not.toContain('VALIDATE CONSTRAINT');
    expect(statements).not.toMatch(/SELECT count/u);
  });

  it('fabricates nothing: no backfill, no picture invented, no index nobody asks for', () => {
    expect(statements).not.toMatch(/UPDATE\s+students/u);
    expect(statements).not.toMatch(/INSERT INTO/u);
    expect(statements).not.toMatch(/CREATE TABLE/u);
    // The only read is "what does this account show", answered by primary key from the student's own
    // row - the same reason no other profile column is indexed.
    expect(statements).not.toMatch(/CREATE (UNIQUE )?INDEX/u);
  });

  it('says on the schema what each column is for', () => {
    for (const column of COLUMNS) {
      expect(statements).toContain(`COMMENT ON COLUMN students.${column} IS`);
    }
    expect(statements).toContain('COMMENT ON CONSTRAINT students_profile_photo_coherent');
  });

  it('rolls back only where nobody has a picture, and says so', () => {
    // Dropping a column is refused by nothing, so the guard is the only thing between a rollback and
    // bytes on the volume that nothing left in the schema names.
    expect(downStatements).toContain('IF EXISTS');
    expect(downStatements).toContain('RAISE EXCEPTION');
    expect(downStatements).toContain('WHERE profile_photo_key IS NOT NULL');
    expect(downStatements).toContain("ERRCODE = 'object_not_in_prerequisite_state'");

    // Constraints first: they are the only things that read the columns.
    for (const constraint of [
      'students_profile_photo_mime_valid',
      'students_profile_photo_coherent',
    ]) {
      expect(
        downStatements.indexOf(`DROP CONSTRAINT IF EXISTS ${constraint}`),
        constraint,
      ).toBeLessThan(downStatements.indexOf('DROP COLUMN IF EXISTS profile_photo_key'));
    }

    for (const column of COLUMNS) {
      expect(downStatements).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }

    expect(downStatements).not.toMatch(/DROP TABLE/u);
  });
});
