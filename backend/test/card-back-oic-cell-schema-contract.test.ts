import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { MAX_OIC_CELL_ROW, MAX_STAMP_ROWS, OIC_SIGNABLE_COLUMNS } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The one column that says *where* the school's Officer in Charge signs.
 *
 * The migration beside this one stores the ink; this restates the boundary of the box it prints in.
 * Two things are worth pinning in SQL and they are both about drift: the row ceiling, which has to be
 * the grid's own ceiling (`MAX_STAMP_ROWS`) and not a number somebody liked, and the pair of columns,
 * which has to be the two Initials columns and never the School Year one - a signature across a
 * printed year is a card that cannot be read at a gate.
 *
 * The third is the thing that makes this migration safe to run on a school that already signed
 * itself: the column arrives empty, and an empty choice is the box every card was already printing
 * in. So there is no back-fill here to check, only that no default was written into the schema to
 * take the place of one.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261123000002_card_back_oic_cell.ts', import.meta.url),
  ),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

const downSql = migrationSql.slice(migrationSql.indexOf('export async function down'));

/** Comment lines argue in prose and name the very numbers an absence assertion is about. */
function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

const statements = statementsOf(upSql);
const downStatements = statementsOf(downSql);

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

/** The column as this migration states it - an `ADD COLUMN`, not a `CREATE TABLE` line. */
function addedColumn(column: string): string {
  const match = statements.match(new RegExp(`ADD COLUMN\\s+${column}[^\\n]*`, 'u'));
  if (!match) throw new Error(`Column "${column}" was not added in the up() SQL.`);
  return match[0];
}

/** The one list a CHECK compares a JSON field against, with each entry unquoted. */
function inList(field: string): string[] {
  const match = body.match(new RegExp(`\\(oic_cell ->> '${field}'\\) IN \\(([^)]*)\\)`, 'u'));
  if (!match) throw new Error(`No IN list for oic_cell's "${field}".`);
  return match[1]!
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => part.replace(/^'|'$/gu, ''));
}

/** Every `'…'` literal in the CHECK, in the order the SQL states them. */
function quotedLiterals(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);
}

const CELL = 'card_back_defaults_oic_cell_shape';
const body = constraintBody(CELL);

describe('the choice of box is one optional column of the school’s own row', () => {
  it('adds exactly one column, to exactly one table', () => {
    expect(statements.match(/ADD COLUMN/gu)).toHaveLength(1);
    expect(addedColumn('oic_cell')).toContain('jsonb');
  });

  it('leaves it nullable, because absence is the box every card already printed', () => {
    expect(addedColumn('oic_cell')).not.toContain('NOT NULL');
    expect(addedColumn('oic_cell')).not.toContain('DEFAULT');

    // A DEFAULT here would be the schema choosing a box for a school that never opened the panel -
    // and the renderer's own fallback is already that box, so it would only hide the fact that
    // nobody answered.
    expect(statements).not.toMatch(/DEFAULT\s+\(/u);
  });

  it('writes no row, because the standing record may not exist yet at all', () => {
    expect(statements).not.toMatch(/INSERT INTO/u);
    expect(statements).not.toMatch(/UPDATE\s+card_back_defaults/u);
  });
});

describe('the SQL names the same boxes the shared model names', () => {
  it('opens with the NULL branch', () => {
    expect(body.trimStart()).toMatch(/^oic_cell IS NULL/u);
  });

  it('requires an object with a numeric row', () => {
    expect(body).toContain(`jsonb_typeof(oic_cell) = 'object'`);
    // `->>` answers in text for a string as well as for a number, so without this the desk could
    // store `{"row": "1"}` and the renderer would index a grid with a string.
    expect(body).toContain(`jsonb_typeof(oic_cell -> 'row') = 'number'`);
  });

  it('offers one row per grid row, and no more', () => {
    expect(MAX_STAMP_ROWS).toBeGreaterThanOrEqual(1);
    expect(MAX_OIC_CELL_ROW).toBe(MAX_STAMP_ROWS - 1);
    expect(inList('row')).toEqual(
      Array.from({ length: MAX_OIC_CELL_ROW + 1 }, (_, index) => String(index)),
    );
  });

  it('offers the two Initials columns and never the School Year one', () => {
    expect(inList('column')).toEqual([...OIC_SIGNABLE_COLUMNS]);
    expect(body).not.toContain('schoolYear');
  });

  it('carries no number that is not an index into the grid', () => {
    expect(quotedLiterals(body)).toEqual([
      'object',
      'row',
      'number',
      'row',
      '0',
      '1',
      '2',
      '3',
      'column',
      'firstInitials',
      'secondInitials',
    ]);
  });
});

describe('the column is its own rule and touches nothing else', () => {
  it('reads only oic_cell', () => {
    for (const other of ['principal_signature', 'oic_signature', 'stamp_rows', 'created_at']) {
      expect(body, `expected the rule to stay off ${other}`).not.toContain(other);
    }
  });

  it('is enforced from the first row, with no exemption', () => {
    expect(statements).not.toContain('NOT VALID');
    expect(statements).not.toMatch(/VALIDATE CONSTRAINT/u);
  });

  it('alters the standing table and no other', () => {
    expect(statements.match(/ALTER TABLE\s+\w+/gu)).toEqual([
      'ALTER TABLE card_back_defaults',
      'ALTER TABLE card_back_defaults',
    ]);

    for (const untouched of ['id_records', 'id_applications', 'students', 'documents', 'rfid']) {
      expect(statements, `expected no ${untouched}`).not.toContain(untouched);
    }
  });

  it('says on the schema what the column and the rule mean', () => {
    expect(statements).toContain('COMMENT ON COLUMN card_back_defaults.oic_cell IS');
    expect(statements).toContain(`COMMENT ON CONSTRAINT ${CELL} ON card_back_defaults IS`);
  });
});

describe('the rollback leaves the school’s ink where it found it', () => {
  it('drops the rule before the column it reads', () => {
    expect(downStatements.indexOf('DROP CONSTRAINT')).toBeLessThan(
      downStatements.indexOf('DROP COLUMN'),
    );
    expect(downStatements).toContain(`DROP CONSTRAINT IF EXISTS ${CELL}`);
    expect(downStatements).toContain('DROP COLUMN IF EXISTS oic_cell');
  });

  it('drops nothing else, names no other column, and rewrites no data', () => {
    expect(downStatements.match(/DROP TABLE/gu)).toBeNull();
    expect(downStatements).not.toMatch(/UPDATE\s+/u);
    expect(downStatements).not.toMatch(/DELETE FROM/u);
    expect(downStatements).not.toContain('RAISE EXCEPTION');

    // A standing box is picked again in one click, so an office that rolls this back loses a choice
    // and keeps both signatures - which is what this asserts by absence.
    for (const kept of ['principal_signature', 'oic_signature', 'stamp_rows']) {
      expect(downStatements, `expected ${kept} untouched`).not.toContain(kept);
    }
  });
});
