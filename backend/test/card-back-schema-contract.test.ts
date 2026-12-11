import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  MAX_PRINCIPAL_NAME_CHARACTERS,
  MAX_PRINCIPAL_SIGNATURE_BYTES,
  MAX_SIGNATURE_STROKES,
  MAX_STAMP_ROWS,
  MAX_STAMP_ROWS_BYTES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * Three facts the office writes on the back of a card, and the columns that have to hold them.
 *
 * `card-back.ts` validates what the desk sends and the migration bounds what the row may cost, in two
 * languages, by hand - so the numbers are compared here, with no database attached, the way the
 * framing contract test beside this one compares its own. A ceiling that drifts between the two is a
 * signature the API accepts and the database then refuses, on a card someone is holding.
 *
 * The second thing this file keeps is the one PostgreSQL does not let you reason about informally:
 * `AND` has no guaranteed operand order, so an array-length CHECK written as
 * `jsonb_typeof(x) = 'array' AND jsonb_array_length(x) <= 60` can throw on a non-array instead of
 * failing. Every count in this migration goes through an ordered `CASE`, and the assertions below are
 * what stops the next edit from "simplifying" it back into the hazard.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261122000003_id_records_card_back.ts', import.meta.url),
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

/** A column definition, read as far as the end of its line. */
function columnDefinition(column: string): string {
  const match = upSql.match(new RegExp(`^\\s*ADD COLUMN\\s+${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${column}" was not added in the up() SQL.`);
  return match[0];
}

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Every integer the SQL states as a literal, in the order it states them. */
function integerLiterals(text: string): string[] {
  return [...text.matchAll(/\b\d+\b/g)].map((match) => match[0]);
}

const NAME = 'id_records_principal_name_short';
const SIGNATURE = 'id_records_principal_signature_shape';
const STAMPS = 'id_records_stamp_rows_shape';

const nameBody = constraintBody(NAME);
const signatureBody = constraintBody(SIGNATURE);
const stampBody = constraintBody(STAMPS);

describe('the back columns exist and ask for nothing', () => {
  it('adds exactly the three things a back needs that a student never supplies', () => {
    expect(countOf(statements, 'ADD COLUMN')).toBe(3);

    expect(columnDefinition('principal_name')).toContain('text');
    for (const column of ['principal_signature', 'stamp_rows']) {
      expect(columnDefinition(column), column).toContain('jsonb');
    }
  });

  it('leaves all three nullable, because NULL is the school printing its own defaults', () => {
    // No card has ever had a Principal's signature stored as strokes, and the name it printed came
    // from the desk's standing value. A NOT NULL here would have had to invent a back-fill.
    for (const column of ['principal_name', 'principal_signature', 'stamp_rows']) {
      expect(columnDefinition(column), column).not.toContain('NOT NULL');
    }
  });

  it('writes no default, which would be the office answering for cards nobody looked at', () => {
    expect(statements).not.toMatch(/DEFAULT/u);
  });
});

describe('the SQL states the same ceilings the shared model states', () => {
  it('bounds the signatory name by the length the desk input allows', () => {
    expect(nameBody).toContain(
      `char_length(principal_name) <= ${String(MAX_PRINCIPAL_NAME_CHARACTERS)}`,
    );
    expect(integerLiterals(nameBody)).toEqual([String(MAX_PRINCIPAL_NAME_CHARACTERS)]);
  });

  it('bounds the signature by the stroke count and the bytes the guard allows', () => {
    expect(signatureBody).toContain(`END BETWEEN 1 AND ${String(MAX_SIGNATURE_STROKES)}`);
    expect(signatureBody).toContain(
      `octet_length(principal_signature::text) <= ${String(MAX_PRINCIPAL_SIGNATURE_BYTES)}`,
    );
  });

  it('bounds the grid by the rows and the bytes the guard allows', () => {
    expect(stampBody).toContain(`END BETWEEN 1 AND ${String(MAX_STAMP_ROWS)}`);
    expect(stampBody).toContain(
      `octet_length(stamp_rows::text) <= ${String(MAX_STAMP_ROWS_BYTES)}`,
    );
  });

  it('carries no number that is not a shared ceiling or its ordered sentinel', () => {
    // The first `1` in each of the last two is the `ELSE -1` of the CASE below it, which is the value
    // a non-array is failed on. Anything else appearing here is a bound somebody typed by hand.
    expect(integerLiterals(signatureBody)).toEqual([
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
    // The desk's Save writes whichever of them moved. Shared or merged rules would force the other
    // two to travel with it, which is how one card ends up wearing another card's Principal.
    expect(nameBody).not.toContain('signature');
    expect(nameBody).not.toContain('stamp');
    expect(signatureBody).not.toContain('stamp_rows');
    expect(signatureBody).not.toContain('principal_name');
    expect(stampBody).not.toContain('principal_signature');
    expect(stampBody).not.toContain('principal_name');
  });

  it('opens every rule with the NULL branch', () => {
    // A CHECK passes on NULL, but only by accident - and these three columns are NULL on every card
    // in the database today. Naming the branch is what makes "installed validated, no exemption"
    // an argument rather than a hope.
    expect(nameBody.trimStart()).toMatch(/^principal_name IS NULL/);
    expect(signatureBody.trimStart()).toMatch(/^principal_signature IS NULL/);
    expect(stampBody.trimStart()).toMatch(/^stamp_rows IS NULL/);
  });

  it('refuses a name that is only whitespace', () => {
    // An empty string is not a shorter name, it is an absence, and absence already has a spelling
    // here. Without this the desk could print a card with a rule and nothing above it.
    expect(nameBody).toContain("principal_name <> ''");
    expect(nameBody).toContain("btrim(principal_name) <> ''");
  });
});

describe('the array counts are guarded against the type they are not', () => {
  it('reads each length through an ordered CASE', () => {
    for (const [body, column] of [
      [signatureBody, 'principal_signature'],
      [stampBody, 'stamp_rows'],
    ] as const) {
      expect(body, column).toMatch(/CASE\s+WHEN\s+jsonb_typeof\(/u);
      expect(body, column).toContain('ELSE -1');
      expect(body, column).toContain('END BETWEEN 1 AND');
      expect(countOf(body, 'jsonb_array_length'), column).toBe(1);
    }
  });

  it('never leans on AND to order a type test before a type-specific call', () => {
    // The hazard this replaces: PostgreSQL is free to evaluate the right operand of AND first, and
    // `jsonb_array_length` of an object throws rather than returning false - a CHECK that aborts the
    // statement instead of refusing the row.
    for (const body of [signatureBody, stampBody]) {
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

  it('touches no data: no update, no insert, no new table, no index', () => {
    expect(statements).not.toMatch(/UPDATE\s+id_records/u);
    expect(statements).not.toMatch(/INSERT INTO/u);
    expect(statements).not.toMatch(/CREATE TABLE/u);
    expect(statements).not.toMatch(/CREATE INDEX/u);
    expect(statements).not.toMatch(/DROP COLUMN/u);
  });

  it('changes nothing about the front of the card, or about any other table', () => {
    expect(statements).not.toMatch(/ALTER TABLE\s+(?!id_records)\w+/u);

    // The photograph's box, the student's own signature and the framing columns belong to other
    // migrations. The student's signature is not reprinted on the back, either.
    for (const untouched of ['photo', 'documents', 'status', 'id_number', 'students']) {
      expect(statements, `expected no ${untouched} in the card-back migration`).not.toContain(
        untouched,
      );
    }
  });

  it('says on the schema what each column and each rule means', () => {
    for (const column of ['principal_name', 'principal_signature', 'stamp_rows']) {
      expect(statements).toContain(`COMMENT ON COLUMN id_records.${column} IS`);
    }
    for (const constraint of [NAME, SIGNATURE, STAMPS]) {
      expect(statements).toContain(`COMMENT ON CONSTRAINT ${constraint} ON id_records IS`);
    }
  });
});

describe('the rollback takes the back of the card with it', () => {
  it('drops the rules before the columns they read', () => {
    for (const constraint of [NAME, SIGNATURE, STAMPS]) {
      expect(downStatements).toContain(`DROP CONSTRAINT IF EXISTS ${constraint}`);
    }
    expect(downStatements.indexOf('DROP CONSTRAINT')).toBeLessThan(
      downStatements.indexOf('DROP COLUMN'),
    );
  });

  it('drops all three columns', () => {
    for (const column of ['principal_name', 'principal_signature', 'stamp_rows']) {
      expect(downStatements).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }
    expect(countOf(downStatements, 'DROP COLUMN')).toBe(3);
  });

  it('refuses nothing, because a back can be re-edited and a hand-over cannot', () => {
    // A signature is a preference about a card still sitting at the desk; the office that drew it can
    // draw it again. Release metadata, which the migration two steps back guards by raising, is not
    // re-enactable and is not what this rollback touches.
    expect(downStatements).not.toContain('RAISE EXCEPTION');
    expect(downStatements).not.toMatch(/DO\s+\$do\$/u);
    expect(downStatements).not.toMatch(/DROP TABLE/u);
    expect(downStatements).not.toMatch(/UPDATE\s+id_records/u);
  });
});
