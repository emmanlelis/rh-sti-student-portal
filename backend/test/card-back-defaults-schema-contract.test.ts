import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  MAX_PRINCIPAL_SIGNATURE_BYTES,
  MAX_SIGNATURE_STROKES,
  MAX_STAMP_ROWS,
  MAX_STAMP_ROWS_BYTES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The school's standing back, and the one row that has to hold it.
 *
 * The same argument the migration beside this one makes about a *card*'s three columns, applied to
 * the table those columns fall back to: `card-back.ts` bounds what the desk may send and this
 * migration bounds what the row may cost, in two languages, by hand. So the numbers are compared
 * here, with no database attached. A ceiling that drifts between the two is a signature the API
 * accepts and the database then refuses - except worse than the per-card case, because the office
 * would discover it while saving the ink that four hundred cards are about to print.
 *
 * The second thing this file keeps is the thing that makes the table correct rather than merely
 * empty: `CHECK (id = 1)`. The writer upserts on that key without reading first, so a schema that
 * allowed a second row would give the school two standing Principals and the reader an ordering
 * problem nobody designed. Anything that loosens that constraint has to be a decision, and this is
 * where it would fail.
 *
 * The third is `AND`'s lack of an operand order, which `20261122000003` explains at length and which
 * applies here with the same force: every count goes through an ordered `CASE`.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261123000001_card_back_defaults.ts', import.meta.url),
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

/** A column as the `CREATE TABLE` states it, read as far as the end of its line. */
function columnDefinition(column: string): string {
  const match = upSql.match(new RegExp(`^\\s+${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${column}" was not declared in the up() SQL.`);
  return match[0];
}

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Every integer the SQL states as a literal, in the order it states them. */
function integerLiterals(text: string): string[] {
  return [...text.matchAll(/\b\d+\b/g)].map((match) => match[0]);
}

const ONE_ROW = 'card_back_defaults_is_one_row';
const PRINCIPAL = 'card_back_defaults_principal_signature_shape';
const OIC = 'card_back_defaults_oic_signature_shape';
const STAMPS = 'card_back_defaults_stamp_rows_shape';

const principalBody = constraintBody(PRINCIPAL);
const oicBody = constraintBody(OIC);
const stampBody = constraintBody(STAMPS);

describe('the table is one row, and the database is what keeps it there', () => {
  it('creates exactly one table', () => {
    expect(countOf(statements, 'CREATE TABLE')).toBe(1);
    expect(columnDefinition('id')).toContain('integer');
    expect(columnDefinition('id')).toContain('PRIMARY KEY');
  });

  it('names the one legal key in a constraint, not only in a default', () => {
    // `DEFAULT 1` is a convenience; a second administrator who sends `id = 2` would otherwise get a
    // second standing Principal, and the read would have to start choosing between them.
    expect(constraintBody(ONE_ROW).trim()).toBe('id = 1');
  });

  it('lets the writer upsert without reading, and refuses nothing else', () => {
    // The primary key is the conflict target `writeStandingBack` needs, and it is the only index this
    // migration creates - the table is never searched by anything but its own key.
    expect(statements).not.toMatch(/CREATE INDEX/u);
    expect(statements).not.toMatch(/UNIQUE/u);
  });
});

describe('the three standing facts are optional, because absence is the school never answering', () => {
  it('declares the two signatures and the grid as jsonb', () => {
    expect(countOf(statements, 'ADD COLUMN')).toBe(0);

    for (const column of ['principal_signature', 'oic_signature', 'stamp_rows']) {
      expect(columnDefinition(column), column).toContain('jsonb');
    }
  });

  it('leaves all three nullable', () => {
    // A card's `NULL` means *ask the school*. This table's `NULL` means *the school has never
    // answered*, and that is the state every database is in the morning this runs. A NOT NULL would
    // have had to invent a Principal's handwriting to install itself.
    for (const column of ['principal_signature', 'oic_signature', 'stamp_rows']) {
      expect(columnDefinition(column), column).not.toContain('NOT NULL');
    }
  });

  it('writes no default into the three documents', () => {
    // `DEFAULT 1` on the key and `DEFAULT now()` on the timestamps are the school agreeing to be
    // itself. A default signature is the schema asserting an ink nobody drew.
    for (const column of ['principal_signature', 'oic_signature', 'stamp_rows']) {
      expect(columnDefinition(column), column).not.toContain('DEFAULT');
    }
  });
});

describe('the SQL states the same ceilings the shared model states', () => {
  it('bounds the standing Principal by the strokes and bytes a card is allowed', () => {
    expect(principalBody).toContain(`END BETWEEN 1 AND ${String(MAX_SIGNATURE_STROKES)}`);
    expect(principalBody).toContain(
      `octet_length(principal_signature::text) <= ${String(MAX_PRINCIPAL_SIGNATURE_BYTES)}`,
    );
  });

  it('prices the Officer in Charge exactly the same as the Principal', () => {
    // One type, one vocabulary, two hands: the box they print into differs and the row it is stored
    // in differs, but a signature the office can draw for one is a signature it can draw for both.
    expect(oicBody).toContain(`END BETWEEN 1 AND ${String(MAX_SIGNATURE_STROKES)}`);
    expect(oicBody).toContain(
      `octet_length(oic_signature::text) <= ${String(MAX_PRINCIPAL_SIGNATURE_BYTES)}`,
    );
  });

  it('bounds the grid by the rows and the bytes the guard allows', () => {
    expect(stampBody).toContain(`END BETWEEN 1 AND ${String(MAX_STAMP_ROWS)}`);
    expect(stampBody).toContain(
      `octet_length(stamp_rows::text) <= ${String(MAX_STAMP_ROWS_BYTES)}`,
    );
  });

  it('carries no number that is not a shared ceiling or its ordered sentinel', () => {
    // The second `1` in each list is the lower bound of the `BETWEEN`; the first is the `ELSE -1` the
    // non-array is failed on. Anything else appearing here is a bound somebody typed by hand.
    expect(integerLiterals(principalBody)).toEqual([
      '1',
      '1',
      String(MAX_SIGNATURE_STROKES),
      String(MAX_PRINCIPAL_SIGNATURE_BYTES),
    ]);
    expect(integerLiterals(oicBody)).toEqual([
      '1',
      '1',
      String(MAX_SIGNATURE_STROKES),
      String(MAX_PRINCIPAL_SIGNATURE_BYTES),
    ]);
    expect(integerLiterals(stampBody)).toEqual([
      '1',
      '1',
      String(MAX_STAMP_ROWS),
      String(MAX_STAMP_ROWS_BYTES),
    ]);
  });
});

describe('each of the three is its own rule', () => {
  it('gives each fact a constraint that reads only its own column', () => {
    // The standing panel's Save writes whichever of the three moved. A shared rule would force the
    // other two to travel with it, which is how a school ends up unable to re-sign its Principal
    // because the year grid it typed last term has a comma the SQL does not like.
    expect(principalBody).not.toContain('oic_signature');
    expect(principalBody).not.toContain('stamp_rows');
    expect(oicBody).not.toContain('principal_signature');
    expect(oicBody).not.toContain('stamp_rows');
    expect(stampBody).not.toContain('principal_signature');
    expect(stampBody).not.toContain('oic_signature');
  });

  it('opens every rule with the NULL branch', () => {
    expect(principalBody.trimStart()).toMatch(/^principal_signature IS NULL/);
    expect(oicBody.trimStart()).toMatch(/^oic_signature IS NULL/);
    expect(stampBody.trimStart()).toMatch(/^stamp_rows IS NULL/);
  });
});

describe('the array counts are guarded against the type they are not', () => {
  it('reads each length through an ordered CASE', () => {
    for (const [body, column] of [
      [principalBody, 'principal_signature'],
      [oicBody, 'oic_signature'],
      [stampBody, 'stamp_rows'],
    ] as const) {
      expect(body, column).toMatch(/CASE\s+WHEN\s+jsonb_typeof\(/u);
      expect(body, column).toContain('ELSE -1');
      expect(body, column).toContain('END BETWEEN 1 AND');
      expect(countOf(body, 'jsonb_array_length'), column).toBe(1);
    }
  });

  it('never leans on AND to order a type test before a type-specific call', () => {
    // `jsonb_array_length` of an object throws rather than returning false, and PostgreSQL is free to
    // evaluate the right operand of AND first - a CHECK that aborts the statement instead of
    // refusing the row.
    for (const body of [principalBody, oicBody, stampBody]) {
      expect(body).not.toMatch(/jsonb_typeof\([^)]*\)\s*=\s*'array'\s+AND\s+jsonb_array_length/u);
      expect(body).not.toMatch(/jsonb_array_length[^)]*\)\s*(<=|>=|<|>)/u);
    }
  });
});

describe('nothing here is invented, rehashed or left unstated', () => {
  it('is enforced from the first row, with no exemption', () => {
    expect(statements).not.toContain('NOT VALID');
    expect(statements).not.toMatch(/VALIDATE CONSTRAINT/u);
    expect(statements).not.toMatch(/SELECT count\(\*\)/u);
  });

  it('touches no data: the table is created empty and stays that way until the office signs it', () => {
    expect(statements).not.toMatch(/INSERT INTO/u);
    expect(statements).not.toMatch(/UPDATE\s+card_back_defaults/u);

    // Nothing is seeded. A row built from the print desk's constants would be the school answering
    // for a Principal's hand that nobody drew, and the desk's own fallbacks already cover the cards.
    expect(statements).not.toMatch(/DEFAULT\s+\(/u);
  });

  it('changes nothing about a card, a student, or any other table', () => {
    expect(statements).not.toMatch(/ALTER TABLE\s+(?!card_back_defaults)\w+/u);
    expect(statements).not.toMatch(/DROP COLUMN/u);

    // The per-card columns, the signatory's name and either face's geometry belong to other
    // migrations; `principal_name` is not in this table at all, and this file is what keeps it out.
    for (const untouched of [
      'id_records',
      'id_applications',
      'students',
      'documents',
      'rfid',
      'principal_name',
    ]) {
      expect(statements, `expected no ${untouched} in the standing-back migration`).not.toContain(
        untouched,
      );
    }
  });

  it('says on the schema what the table, each column and each rule means', () => {
    expect(statements).toContain('COMMENT ON TABLE card_back_defaults IS');

    for (const column of [
      'id',
      'principal_signature',
      'oic_signature',
      'stamp_rows',
      'created_at',
      'updated_at',
    ]) {
      expect(statements).toContain(`COMMENT ON COLUMN card_back_defaults.${column} IS`);
    }

    for (const constraint of [ONE_ROW, PRINCIPAL, OIC, STAMPS]) {
      expect(statements).toContain(`COMMENT ON CONSTRAINT ${constraint} ON card_back_defaults IS`);
    }
  });

  it('timestamps the standing record the way every other table in this schema is timestamped', () => {
    expect(columnDefinition('created_at')).toContain('NOT NULL');
    expect(columnDefinition('updated_at')).toContain('NOT NULL');
    expect(statements).toContain('CREATE TRIGGER card_back_defaults_set_updated_at');
    expect(statements).toContain('BEFORE UPDATE ON card_back_defaults');
    expect(statements).toContain('EXECUTE FUNCTION set_updated_at()');
  });
});

describe('the rollback takes the standing back of the school with it', () => {
  it('drops the one table, and the constraints and trigger inside it', () => {
    // Unlike the per-card migration, no constraint has to be named before a column: every object
    // created here belongs to a table that is going away.
    expect(downStatements).toContain('DROP TABLE IF EXISTS card_back_defaults');
    expect(countOf(downStatements, 'DROP TABLE')).toBe(1);
    expect(downStatements).not.toMatch(/DROP COLUMN/u);
    expect(downStatements).not.toMatch(/DROP CONSTRAINT/u);
  });

  it('refuses nothing, because a standing signature can be drawn again', () => {
    // A card that has been handed over is evidence and its rollback raises. An office that loses the
    // school's ink re-signs the panel in a minute, and the cards they printed in the meantime were
    // drawn from the same row.
    expect(downStatements).not.toContain('RAISE EXCEPTION');
    expect(downStatements).not.toMatch(/DO\s+\$do\$/u);
    expect(downStatements).not.toMatch(/UPDATE\s+/u);
  });
});
