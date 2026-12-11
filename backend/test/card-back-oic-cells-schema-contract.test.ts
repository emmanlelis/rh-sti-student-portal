import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  MAX_OIC_CELLS,
  MAX_OIC_CELL_ROW,
  MAX_STAMP_ROWS,
  OIC_SIGNABLE_COLUMNS,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The column that says *where* the Officer in Charge's mark prints, restated from one box into a list.
 *
 * `20261123000002_card_back_oic_cell.ts` is still the shape of the first migration, and its own
 * contract test still reads it. This one reads the migration that replaces that column, and it exists
 * for three claims the conversion either keeps or loses:
 *
 * 1. **A chosen box becomes a list with that box in it.** Nothing else moves, so a school that already
 *    signed itself prints the same card after this runs as before. `NULL` on both sides means *nobody
 *    chose*, which is why the copy is guarded by `WHERE oic_cell IS NOT NULL` - the standing row has
 *    an `updated_at` trigger, and a migration that rewrote an absent choice would date a school's
 *    signature to the day this file was deployed.
 * 2. **The CHECK bounds the list and stays out of its elements.** A JSON element test needs either
 *    eight copies of the same predicate or a subquery, and a CHECK may run neither. So the SQL counts
 *    boxes and bytes while the shared model and the route decide what a box is - which means the two
 *    ceilings have to agree, and the arithmetic that they do is asserted below rather than assumed.
 * 3. **The rollback keeps a choice.** Down converts the list back to its first box, so an office that
 *    rolls this back loses boxes two and three and keeps both signatures.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261123000003_card_back_oic_cells.ts', import.meta.url),
  ),
  'utf8',
);

function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

const statements = statementsOf(upSql);
const downStatements = statementsOf(
  migrationSql.slice(migrationSql.indexOf('export async function down')),
);

/** The body of a named CHECK, with the balanced parentheses walked rather than guessed. */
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

/** The column as this migration states it - an `ADD COLUMN`, not a `CREATE TABLE` line. */
function addedColumn(column: string): string {
  const match = statements.match(new RegExp(`ADD COLUMN\\s+${column}[^\\n]*`, 'u'));
  if (!match) throw new Error(`Column "${column}" was not added in the up() SQL.`);
  return match[0];
}

const CELLS = 'card_back_defaults_oic_cells_shape';
const body = constraintBody(statements, CELLS);

/** The byte ceiling as the SQL states it, read out of the CHECK rather than repeated here. */
function byteCeiling(): number {
  const match = body.match(/octet_length\(oic_cells::text\) <= (\d+)/u);
  if (!match) throw new Error('The CHECK states no byte ceiling for oic_cells.');
  return Number(match[1]);
}

describe('the list of boxes arrives without moving the ink beside it', () => {
  it('adds exactly one column, to exactly one table', () => {
    expect(statements.match(/ADD COLUMN/gu)).toHaveLength(1);
    expect(addedColumn('oic_cells')).toContain('jsonb');
  });

  it('leaves it nullable, with no default standing in for a choice', () => {
    expect(addedColumn('oic_cells')).not.toContain('NOT NULL');
    expect(addedColumn('oic_cells')).not.toContain('DEFAULT');

    // `DEFAULT '[]'` would be the schema answering for every school at once: an empty list is the
    // office unchecking everything, which is a decision, and the column's absence is not one.
    expect(statements).not.toMatch(/DEFAULT\s+\(/u);
  });

  it('copies the one box the office chose into a list holding it', () => {
    expect(statements).toContain('SET oic_cells = jsonb_build_array(oic_cell)');
    expect(statements).toContain('WHERE oic_cell IS NOT NULL');
    expect(statements).not.toMatch(/INSERT INTO/u);
  });

  it('drops the box and the rule that read it', () => {
    expect(statements).toContain('DROP CONSTRAINT IF EXISTS card_back_defaults_oic_cell_shape');
    expect(statements).toContain('DROP COLUMN IF EXISTS oic_cell');
    expect(statements.search(/DROP CONSTRAINT/u)).toBeLessThan(statements.search(/DROP COLUMN/u));
  });

  it('alters the standing table and no other', () => {
    expect(statements.match(/ALTER TABLE\s+\w+/gu)).toHaveLength(4);

    for (const untouched of ['id_records', 'id_applications', 'students', 'documents', 'rfid']) {
      expect(statements, `expected no ${untouched}`).not.toContain(untouched);
    }
  });
});

describe('the rule counts the list and leaves the boxes to the route', () => {
  it('opens with the NULL branch', () => {
    expect(body.trimStart()).toMatch(/^oic_cells IS NULL/u);
  });

  it('counts elements, and takes zero of them', () => {
    expect(body).toContain(`jsonb_typeof(oic_cells) = 'array'`);
    // Not `>= 0`: a value that is not an array answers -1 and falls out of the range, which is how
    // the column refuses an object without describing what an element of the array looks like.
    expect(body).toContain(`ELSE -1`);
    expect(body).toContain(`END BETWEEN 0 AND ${MAX_OIC_CELLS}`);
  });

  it('holds the ceiling the grid has, and no number somebody liked', () => {
    expect(MAX_OIC_CELLS).toBe(MAX_STAMP_ROWS * OIC_SIGNABLE_COLUMNS.length);
    expect(MAX_OIC_CELL_ROW).toBe(MAX_STAMP_ROWS - 1);
  });

  it('states nothing about the inside of a box', () => {
    // Element shape belongs to `isOicSignatureCells` and the route's schema. An `IN` list here would
    // be migration 002's predicate written once per element, and a subquery is not immutable.
    expect(body).not.toContain('IN (');
    expect(body).not.toMatch(/schoolYear|firstInitials|secondInitials/u);
    expect(body).not.toMatch(/\bSELECT\b/iu);
  });

  it('has room for every list the route accepts', () => {
    const widest = JSON.stringify({ row: MAX_OIC_CELL_ROW, column: 'secondInitials' });
    const bytes = Buffer.byteLength(
      `[${Array.from({ length: MAX_OIC_CELLS }, () => widest).join(',')}]`,
      'utf8',
    );

    // The two ceilings disagreeing is the office getting a 500 for a save the panel offered: eight
    // boxes is the most the route will take, and this is what one costs.
    expect(byteCeiling()).toBeGreaterThanOrEqual(bytes);
  });

  it('is enforced from the first row, with no exemption', () => {
    expect(statements).not.toContain('NOT VALID');
    expect(statements).not.toMatch(/VALIDATE CONSTRAINT/u);
  });

  it('says on the schema what the column and the rule mean', () => {
    expect(statements).toContain('COMMENT ON COLUMN card_back_defaults.oic_cells IS');
    expect(statements).toContain(`COMMENT ON CONSTRAINT ${CELLS} ON card_back_defaults IS`);
  });
});

describe('the rollback narrows the answer back to one box', () => {
  it('keeps the first box and the rest of the row', () => {
    expect(downStatements).toContain('THEN oic_cells -> 0');
    expect(downStatements).toContain('ADD COLUMN oic_cell jsonb');
    expect(downStatements).toContain('ADD CONSTRAINT card_back_defaults_oic_cell_shape CHECK (');
    expect(downStatements).toContain('DROP COLUMN IF EXISTS oic_cells');

    for (const kept of ['principal_signature', 'oic_signature', 'stamp_rows']) {
      expect(downStatements, `expected ${kept} untouched`).not.toContain(kept);
    }
  });

  it('drops and re-adds only the two columns of this one choice', () => {
    expect(downStatements.match(/DROP TABLE/gu)).toBeNull();
    expect(downStatements).not.toMatch(/DELETE FROM/u);
    expect(downStatements).not.toContain('RAISE EXCEPTION');
    expect(downStatements.match(/DROP COLUMN IF EXISTS (\w+)/gu)).toEqual([
      'DROP COLUMN IF EXISTS oic_cells',
    ]);
  });
});
