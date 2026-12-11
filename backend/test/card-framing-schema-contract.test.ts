import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  MAX_FRAMING_PAN,
  MAX_FRAMING_PAN_CONTAIN,
  MAX_FRAMING_ZOOM,
  MIN_FRAMING_ZOOM,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The framing a desk sets on screen becomes six numbers in a column, and the only thing between a
 * sensible drag and a blank corner printed on plastic is the arithmetic in this migration.
 * `card-framing.ts` clamps against it, the SQL refuses it, and the two are written by hand in two
 * languages - so the numbers are compared here, on a machine with no database, exactly as the upload
 * ceiling and the status vocabularies are compared in their own contract tests.
 *
 * The rule that has no live-DB twin, and is the reason this file exists at all, is the third one
 * down: a PostgreSQL CHECK is satisfied by anything that is not FALSE, and every comparison against
 * a NULL is NULL. A framed branch that left out its null tests would accept a card that named two
 * of its three axes and left the renderer to invent the third.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261122000001_id_records_card_framing.ts', import.meta.url),
  ),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

const downSql = migrationSql.slice(migrationSql.indexOf('export async function down'));

/** Comment lines argue in prose and name the very columns an absence assertion is about. */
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

/** How a numeric bound in the model is spelled in the SQL, and how the SQL spells it back. */
function sqlNumber(value: number): string {
  return value.toFixed(2);
}

function literalsIn(text: string): string[] {
  return [...text.matchAll(/\b\d+\.\d+\b/g)].map((match) => match[0]);
}

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

const PHOTO = 'id_records_photo_framing_whole';
const SIGNATURE = 'id_records_signature_framing_whole';

const photoBody = constraintBody(PHOTO);
const signatureBody = constraintBody(SIGNATURE);

/** The three columns one picture's framing is spread across. */
function axes(prefix: string): string[] {
  return [`${prefix}_zoom`, `${prefix}_offset_x`, `${prefix}_offset_y`];
}

/** The half of a CHECK that describes a framed card, split off from the branch that says it is not. */
function framedBranch(body: string): string {
  const framed = body.split('OR');
  if (framed.length !== 2) {
    throw new Error(
      `Expected a framing rule with exactly two branches, found ${String(framed.length)}.`,
    );
  }
  return framed[1] ?? '';
}

describe('the framing columns exist and ask for nothing', () => {
  it('adds exactly the six numbers a framing is made of', () => {
    expect(countOf(statements, 'ADD COLUMN')).toBe(6);

    for (const column of [...axes('photo'), ...axes('signature')]) {
      expect(columnDefinition(column), column).toMatch(/numeric\(\d,\d\)/u);
    }
  });

  it('holds two decimal places on every axis, which is the precision the model stores', () => {
    // The shared clamp rounds to hundredths so that a slider stop survives the round trip. A column
    // with one decimal would silently re-round a framing the desk had already accepted.
    for (const column of [...axes('photo'), ...axes('signature')]) {
      expect(columnDefinition(column), column).toContain(',2)');
    }
  });

  it("leaves every one of them nullable, because NULL is the student's own framing", () => {
    // The card that has never been looked at by a desk is not the card a desk looked at and left
    // alone, and the difference is worth keeping.
    for (const column of [...axes('photo'), ...axes('signature')]) {
      expect(columnDefinition(column), column).not.toContain('NOT NULL');
    }
  });

  it('writes no identity default, which would be a framing nobody chose', () => {
    // `DEFAULT 1` / `DEFAULT 0` would fill these columns on every card created from now on and make
    // every existing row look as though a desk had been involved with it.
    expect(statements).not.toMatch(/DEFAULT/u);
  });
});

describe('the two framings are independent of each other', () => {
  it('gives each picture its own rule', () => {
    // A card with a centred face and a signature drifted to the left of its strip is an ordinary
    // thing to find. One shared rule, or one blob, would have to be answered whole.
    expect(statements).toContain(`CONSTRAINT ${PHOTO} CHECK`);
    expect(statements).toContain(`CONSTRAINT ${SIGNATURE} CHECK`);

    expect(photoBody).not.toContain('signature');
    expect(signatureBody).not.toContain('photo');
  });

  it('states the whole transform or none of it, and tests every axis for NULL', () => {
    // The trap this file exists to keep: `0 >= abs(NULL)` is NULL, a CHECK passes on anything that is
    // not FALSE, and the second branch of the disjunction would swallow a half framing without these
    // three leaves. Half a framing has no meaning - the renderer would have to invent an axis.
    for (const [body, prefix] of [
      [photoBody, 'photo'],
      [signatureBody, 'signature'],
    ] as const) {
      const framed = framedBranch(body);

      for (const column of axes(prefix)) {
        expect(framed, `${column} in the framed branch of ${prefix}`).toContain(
          `${column} IS NOT NULL`,
        );
        expect(body).toContain(`${column} IS NULL`);
      }

      // The unframed branch names all three too, so "half a framing" fails there as well as here.
      const unframed = body.split('OR')[0] ?? '';
      expect(countOf(unframed, 'IS NULL')).toBe(3);
    }
  });
});

describe('the photograph rule is the slack rule, in SQL', () => {
  it('bounds the zoom by the same numbers the slider moves between', () => {
    expect(photoBody).toContain(
      `photo_zoom BETWEEN ${sqlNumber(MIN_FRAMING_ZOOM)} AND ${sqlNumber(MAX_FRAMING_ZOOM)}`,
    );
    expect(literalsIn(framedBranch(photoBody))).toEqual([
      sqlNumber(MIN_FRAMING_ZOOM),
      sqlNumber(MAX_FRAMING_ZOOM),
    ]);
  });

  it('gives the pan half the growth, which is how far a full box can slide', () => {
    // `(zoom - 1) / 2` is `maxPanForZoom`: the enlarged picture has that much of a box to spare on
    // each side, and no more. Written out on both axes, because a corner can be bare in either.
    for (const axis of ['x', 'y']) {
      expect(photoBody).toContain(`(photo_zoom - 1) / 2 >= abs(photo_offset_${axis})`);
    }
    // And not the flat bound the signature uses: a photograph at 1x may not move at all.
    expect(photoBody).not.toContain('0.50 >= abs(photo');
  });
});

describe('the signature rule is looser, because the strip has margin to spend', () => {
  it('bounds the pan by half a strip on each axis', () => {
    expect(signatureBody).toContain(
      `signature_zoom BETWEEN ${sqlNumber(MIN_FRAMING_ZOOM)} AND ${sqlNumber(MAX_FRAMING_ZOOM)}`,
    );
    for (const axis of ['x', 'y']) {
      expect(signatureBody).toContain(
        `${sqlNumber(MAX_FRAMING_PAN_CONTAIN)} >= abs(signature_offset_${axis})`,
      );
    }
  });

  it("does not borrow the photograph's slack, and does not need it", () => {
    // A letterboxed signature can be pushed further than a cropped photograph, but half a strip is
    // where the writing leaves the card - well inside the 1.50 a framed photograph may reach.
    expect(signatureBody).not.toContain('(signature_zoom - 1) / 2');
    expect(MAX_FRAMING_PAN_CONTAIN).toBeLessThan(MAX_FRAMING_PAN);
  });
});

describe('nothing here is invented, rehashed or left unstated', () => {
  it('is enforced from the first row, with no exemption', () => {
    // The columns arrive as NULLs and the first branch is "all three NULL", so there is no database
    // - not the one with unreconciled released cards - that this rule could blame.
    expect(statements).not.toContain('NOT VALID');
    expect(statements).not.toMatch(/VALIDATE CONSTRAINT/u);
    expect(statements).not.toMatch(/SELECT count\(\*\)/u);
  });

  it('touches no data: no update, no insert, no new table, no index', () => {
    expect(statements).not.toMatch(/UPDATE\s+id_records/u);
    expect(statements).not.toMatch(/INSERT INTO/u);
    expect(statements).not.toMatch(/CREATE TABLE/u);
    expect(statements).not.toMatch(/CREATE INDEX/u);
  });

  it('changes nothing else about the card', () => {
    expect(statements).not.toMatch(/ALTER TABLE\s+(?!id_records)\w+/u);
    expect(statements).not.toMatch(/DROP COLUMN/u);

    // The picture itself, the status the picture is printed under, and the timestamps beside it.
    for (const untouched of ['documents', 'status', 'valid_from', 'valid_until', 'id_number']) {
      expect(statements, `expected no ${untouched} in the framing migration`).not.toContain(
        untouched,
      );
    }
  });

  it('says on the schema what each column and each rule means', () => {
    for (const column of [...axes('photo'), ...axes('signature')]) {
      expect(statements).toContain(`COMMENT ON COLUMN id_records.${column} IS`);
    }
    for (const constraint of [PHOTO, SIGNATURE]) {
      expect(statements).toContain(`COMMENT ON CONSTRAINT ${constraint} ON id_records IS`);
    }
  });
});

describe('the rollback takes the framing back', () => {
  it('drops the rules before the columns they read', () => {
    for (const constraint of [PHOTO, SIGNATURE]) {
      expect(downStatements).toContain(`DROP CONSTRAINT IF EXISTS ${constraint}`);
    }
    expect(downStatements.indexOf('DROP CONSTRAINT')).toBeLessThan(
      downStatements.indexOf('DROP COLUMN'),
    );
  });

  it('drops all six columns', () => {
    for (const column of [...axes('photo'), ...axes('signature')]) {
      expect(downStatements).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }
    expect(countOf(downStatements, 'DROP COLUMN')).toBe(6);
  });

  it('refuses nothing, because a framing can be remade and a hand-over cannot', () => {
    // The migration beside this one raises rather than drop release metadata, which is the record of
    // an event nobody can re-enact. These six numbers are a preference about a picture still sitting
    // in storage; the desk that set them can set them again.
    expect(downStatements).not.toContain('RAISE EXCEPTION');
    expect(downStatements).not.toMatch(/DO\s+\$do\$/u);
    expect(downStatements).not.toMatch(/DROP TABLE/u);
    expect(downStatements).not.toMatch(/UPDATE\s+id_records/u);
  });
});
