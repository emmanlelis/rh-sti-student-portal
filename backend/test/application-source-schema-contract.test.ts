import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { APPLICATION_SOURCES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The stamp that says who filed a request, read off the page that creates the column.
 *
 * `source` is not decoration: two gates - an application leaving draft and a card being cut - branch
 * on it instead of demanding a verified student account, which a walk-in at the counter does not have.
 * A CHECK that drifted from `APPLICATION_SOURCES` would let the SQL accept a value the types refuse
 * (`'offce'` typed by hand in a later migration) or refuse one the service writes, and either way the
 * first symptom is a walk-in who cannot be issued a card. The default is asserted beside it because
 * `'student'` is what makes this migration additive: every row the table has ever held came through
 * the portal, and a row whose filing party is unknown is a row both gates have to guess about.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261123000005_application_source.ts', import.meta.url),
  ),
  'utf8',
);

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

/** The literals the named CHECK allows, in the order the SQL states them. */
function allowedValuesFor(constraintName: string): string[] {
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

  return [...upSql.slice(start + marker.length, cursor - 1).matchAll(/'([^']*)'/gu)].map(
    (match) => match[1] ?? '',
  );
}

/** The `ADD COLUMN` line, so the nullability and the default are read rather than assumed. */
function addedColumn(column: string): string {
  const match = upSql.match(new RegExp(`ADD COLUMN\\s+${column}[^;\\n]*`, 'u'));
  if (!match) throw new Error(`Column "${column}" was not added in the up() SQL.`);
  return match[0];
}

describe('the column that says who filed the request', () => {
  it('adds one column to the applications table, and nothing else', () => {
    expect(upSql.match(/ADD COLUMN/gu)).toHaveLength(1);

    const altered = [...new Set(upSql.match(/ALTER TABLE\s+\w+/gu))];
    expect(altered).toEqual(['ALTER TABLE id_applications']);
    expect(upSql).not.toMatch(/CREATE TABLE|DROP TABLE|INSERT INTO|DELETE FROM/u);
  });

  it('allows exactly the vocabulary the types use', () => {
    expect(allowedValuesFor('id_applications_source_valid')).toEqual([...APPLICATION_SOURCES]);
  });

  it('refuses a row whose filing party is unknown', () => {
    expect(addedColumn('source')).toContain('NOT NULL');
  });

  it('defaults to the answer that was true before the question was asked', () => {
    // The whole point of the default: no back-fill, no existing row changes meaning, and an insert
    // path that forgets the column files a portal application rather than an office one.
    expect(addedColumn('source')).toContain("DEFAULT 'student'");
    expect(upSql).not.toMatch(/UPDATE\s+id_applications/u);
  });

  it('states the meaning on the schema', () => {
    expect(upSql).toContain('COMMENT ON COLUMN id_applications.source IS');
  });

  it('rolls back by removing the rule before the column', () => {
    expect(downSql).toContain('DROP CONSTRAINT IF EXISTS id_applications_source_valid');
    expect(downSql).toContain('DROP COLUMN IF EXISTS source');
    expect(downSql.search(/DROP CONSTRAINT/u)).toBeLessThan(downSql.search(/DROP COLUMN/u));
  });
});
