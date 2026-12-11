import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { LRN_DIGITS, LRN_MESSAGE, LRN_PATTERN } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The twelve digits a card is printed with, read off the page that creates the column.
 *
 * The number lives in three places written by hand in three languages: the shared rule the desk
 * validates against while typing, the column this migration adds, and the body of the PATCH that
 * writes it. A CHECK that drifted from `LRN_PATTERN` accepts a value the API refuses - or refuses one
 * it accepts, which is a desk's Save button failing for reasons nobody can see. The regex is compared
 * as a string rather than by running a query, on a machine with no database, exactly as the framing
 * slack rule and the status vocabularies are compared in their own contract tests.
 *
 * The nullability of the column is asserted with the same care as its shape. NULL is the honest answer
 * for every card released before this column existed - the number went out on plastic and nothing
 * recorded it - and a `DEFAULT ''` or a `NOT NULL` would replace that honest blank with a value that
 * reads as "this student has no LRN", which is a different claim about a real person.
 */

const migrationSql = readFileSync(
  fileURLToPath(new URL('../src/db/migrations/20261124000003_id_records_lrn.ts', import.meta.url)),
  'utf8',
);

/** Comment lines argue in prose and name the very columns an absence assertion is about. */
function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

const upSql = statementsOf(
  migrationSql.slice(
    migrationSql.indexOf('export async function up'),
    migrationSql.indexOf('export async function down'),
  ),
);

const downSql = statementsOf(
  migrationSql.slice(migrationSql.indexOf('export async function down')),
);

const CONSTRAINT = 'id_records_lrn_shape';

/** The body of the named CHECK, walked through its balanced parentheses. */
function constraintBody(constraintName: string): string {
  const marker = `CONSTRAINT ${constraintName} CHECK (`;
  const start = upSql.indexOf(marker);

  if (start === -1) {
    throw new Error(`CHECK constraint "${constraintName}" was not found in the up() SQL.`);
  }

  let cursor = start + marker.length;
  let depth = 1;
  while (cursor < upSql.length && depth > 0) {
    const character = upSql[cursor];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    cursor += 1;
  }

  return upSql.slice(start + marker.length, cursor - 1);
}

const body = constraintBody(CONSTRAINT);

/** The SQL spelling of the shared rule: the same digits, in POSIX character classes. */
function sqlLrnPattern(digits: number): string {
  return `'^[0-9]{${String(digits)}}$'`;
}

const columnDefinition = upSql.match(/ADD COLUMN\s+lrn[^\n]*/)?.[0] ?? '';

describe('the lrn column arrives as an unfilled box', () => {
  it('adds one text column and no other table or column', () => {
    expect(upSql.match(/ADD COLUMN/gu)).toHaveLength(1);
    expect(columnDefinition).toContain('lrn text');
    expect(upSql).not.toMatch(/CREATE TABLE/u);
    expect(upSql).not.toMatch(/ALTER TABLE\s+(?!id_records)\w+/u);
  });

  it('leaves it nullable, because NULL is "no desk has recorded it"', () => {
    expect(columnDefinition).not.toContain('NOT NULL');
    expect(upSql).not.toMatch(/DEFAULT/u);
  });

  it('gives the column and the rule a sentence on the schema', () => {
    expect(upSql).toContain('COMMENT ON COLUMN id_records.lrn IS');
    expect(upSql).toContain(`COMMENT ON CONSTRAINT ${CONSTRAINT} ON id_records IS`);
  });
});

describe('the shape the database refuses is the shape the desk refuses', () => {
  it('states the digit count once, from the shared constant', () => {
    expect(body).toContain(`lrn ~ ${sqlLrnPattern(LRN_DIGITS)}`);
    expect(LRN_PATTERN.source).toBe(`^\\d{${LRN_DIGITS}}$`);
  });

  it('admits nothing but NULL and the twelve digits', () => {
    // The empty string is deliberately outside the rule: a client that sends `""` should be refused
    // rather than given a row that reads as an LRN of no characters.
    expect(body.replace(/\s+/gu, ' ').trim()).toBe(
      `lrn IS NULL OR lrn ~ ${sqlLrnPattern(LRN_DIGITS)}`,
    );
  });

  it('refuses what the shared message says it refuses', () => {
    // Separators are not stripped on the way in, so the SQL and the sentence have to agree that a
    // hyphenated number is not a number.
    expect(LRN_MESSAGE).toContain('twelve digits');
    expect(LRN_MESSAGE).toContain('no spaces or dashes');
    expect(body).not.toContain('[0-9-]');
  });

  it('runs from the first row, with no exemption and no back-fill', () => {
    // Every card in the table is NULL the moment this lands, and NULL is the first branch, so nothing
    // on any database - including the one with cards released before anyone recorded a number - can
    // fail the check it is installed validated under.
    expect(upSql).not.toContain('NOT VALID');
    expect(upSql).not.toMatch(/UPDATE\s+id_records/u);
    expect(upSql).not.toMatch(/INSERT INTO/u);
  });

  it('is a column and a rule, not a feature with moving parts', () => {
    // No index (nobody searches cards by LRN), no trigger, no status coupling: an LRN never gates a
    // print, a release or a loss report.
    expect(upSql).not.toMatch(/CREATE INDEX/u);
    expect(upSql).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?TRIGGER/u);
    expect(body).not.toContain('status');
  });
});

describe('the rollback takes the number back', () => {
  it('drops the rule before the column it reads', () => {
    expect(downSql).toContain(`DROP CONSTRAINT IF EXISTS ${CONSTRAINT}`);
    expect(downSql.indexOf('DROP CONSTRAINT')).toBeLessThan(downSql.indexOf('DROP COLUMN'));
    expect(downSql).toContain('DROP COLUMN IF EXISTS lrn');
  });

  it('refuses nothing, because a number can be typed again and a hand-over cannot', () => {
    // The release-columns migration beside this one raises rather than drop the record of an event
    // nobody can re-enact. An LRN is a fact the office still holds on paper.
    expect(downSql).not.toContain('RAISE EXCEPTION');
    expect(downSql).not.toMatch(/DROP TABLE/u);
  });
});
