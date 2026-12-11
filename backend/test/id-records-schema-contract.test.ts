import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { APPLICATION_TYPES, ID_RECORD_LIVE_STATUSES, ID_RECORD_STATUSES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The Phase 5A card table restates two shared vocabularies and one product rule as SQL, so
 * the schema holds the line even when the code that writes to it is wrong. This is the same
 * contract the other `*-schema-contract.test.ts` files enforce, against the same drift: a
 * shared constant changing without anyone touching SQL, which would otherwise surface as a
 * confusing insert failure in whichever phase first exercised the path.
 *
 * Three assertions are not simple vocabulary comparisons, and they are the reason the file exists.
 * They freeze the two decisions that are easy to "fix" by accident - `id_number` carries no
 * uniqueness rule, `student_id` carries no foreign key - and the boundary of the partial index,
 * because "one live card per student" is only true while the terminal statuses sit outside it. That
 * last one is now compared in both directions, since Phase 5B Group 4 put a copy of the boundary in
 * `@rh-sti/shared` and three surfaces read it from there.
 */

const migrationSql = readFileSync(
  fileURLToPath(new URL('../src/db/migrations/20261107000001_id_records.ts', import.meta.url)),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

/**
 * The header doc comment argues for the omissions in prose, so a test that asks "is
 * `deleted_at` absent?" has to read statements, not the file. `--` comment lines are the only
 * comments this migration uses inside `up()`.
 */
const statements = upSql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

/**
 * The identity and applications migrations write each CHECK on a single line, so their tests
 * read literals off that line. The Phase 5A rules are boolean expressions that do not fit on
 * one line, so the values can sit three lines below the keyword - this walks the balanced
 * parentheses instead, and throws when a name is missing so a renamed or dropped constraint
 * fails loudly here rather than passing vacuously.
 */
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

function allowedValuesFor(constraintName: string): string[] {
  return literalsIn(constraintBody(constraintName));
}

/** One statement, cut at the semicolon, so a later COMMENT cannot leak into the read. */
function statementStartingWith(prefix: string): string {
  const start = statements.indexOf(prefix);
  if (start === -1) throw new Error(`Statement "${prefix}..." was not found in the up() SQL.`);
  return statements.slice(start, statements.indexOf(';', start));
}

/** A column definition, read as far as the end of its line. */
function columnDefinition(column: string): string {
  const match = statements.match(new RegExp(`^\\s*${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${column}" was not found in the up() SQL.`);
  return match[0];
}

describe('id_records schema matches the shared contract', () => {
  it('id_records_status_valid allows exactly ID_RECORD_STATUSES', () => {
    expect(allowedValuesFor('id_records_status_valid')).toEqual([...ID_RECORD_STATUSES]);
  });

  it('id_records_issue_type_valid allows exactly APPLICATION_TYPES', () => {
    expect(allowedValuesFor('id_records_issue_type_valid')).toEqual([...APPLICATION_TYPES]);
  });

  it('pairs the issue type with the superseded record in both directions', () => {
    const body = constraintBody('id_records_replacement_chain_coherent');

    expect(body).toContain(`issue_type = 'replacement'`);
    expect(body).toContain('replaced_from_record_id IS NOT NULL');
    expect(body).toContain(`issue_type = 'new'`);
    expect(body).toContain('replaced_from_record_id IS NULL');
  });

  it('refuses a card that supersedes itself', () => {
    expect(constraintBody('id_records_not_self')).toContain('replaced_from_record_id <> id');
  });

  it('makes the application-to-card pair one-to-one, as the ERD states it', () => {
    expect(statements).toContain(
      'CONSTRAINT id_records_application_unique UNIQUE (application_id)',
    );
  });

  it('gives the printed number no uniqueness rule, because numbers repeat historically', () => {
    // ERD.md marks id_number as a key; the issuance workflow says otherwise and the schema
    // settled it that way. Adding UNIQUE (id_number) would refuse the second card ever printed
    // with the same number, which is a real row and not a bug.
    expect(statements).not.toMatch(/UNIQUE\s*\(\s*id_number\s*\)/);
    expect(statements).not.toMatch(/CREATE UNIQUE INDEX[^(]*\(\s*id_number\s*\)/);
    expect(columnDefinition('id_number')).not.toContain('UNIQUE');
  });

  it('keeps student_id a plain UUID, with no cascade path from students', () => {
    // The approved decision, and the reason an FK cannot quietly be added "for correctness":
    // it would change which row locks every writer here has to take.
    expect(columnDefinition('student_id')).not.toContain('REFERENCES');
  });

  it('keeps exactly one live card per student, and lets closed cards leave the index', () => {
    const predicate = statementStartingWith('CREATE UNIQUE INDEX id_records_one_live_per_student');
    const inIndex = literalsIn(predicate.slice(predicate.indexOf('WHERE')));

    // Both halves, because three surfaces in the code now read this boundary and the index is the
    // only one of them that cannot be edited to agree. `ID_RECORD_LIVE_STATUSES` is the copy the
    // pre-checks and the student's own view work from; if it drifts from the predicate, a card
    // either blocks a creation PostgreSQL would have allowed or the other way round.
    expect(inIndex).toEqual(['pending_print', 'printed', 'ready_for_release', 'released']);
    expect(inIndex).toEqual([...ID_RECORD_LIVE_STATUSES]);

    // The two values left out are the terminals: a closed card frees the slot.
    for (const terminal of ['replaced', 'deactivated']) {
      expect(ID_RECORD_STATUSES).toContain(terminal);
      expect(inIndex).not.toContain(terminal);
      expect(ID_RECORD_LIVE_STATUSES).not.toContain(terminal);
    }
  });

  it('supports each foreign key with a full index, not only the partial one', () => {
    expect(statements).toContain('CREATE INDEX id_records_student_idx ON id_records');
    expect(statements).toContain('CREATE INDEX id_records_replaced_from_idx ON id_records');
  });

  it('declares the omissions that later phases are expected to add themselves', () => {
    // No soft delete (a card closes by status), no updated_at trigger (nothing in 5A writes
    // the row), no print or release columns (5B-5D).
    for (const absent of ['deleted_at', 'CREATE TRIGGER', 'set_updated_at', 'print_batch_id']) {
      expect(statements, `expected no ${absent} in the schema-only migration`).not.toContain(
        absent,
      );
    }
    // The timestamps are still columns, because every table has them and a later phase will
    // want the trigger without needing to add the pair.
    expect(columnDefinition('created_at')).toContain('DEFAULT now()');
    expect(columnDefinition('updated_at')).toContain('DEFAULT now()');
  });

  it('drops what it created, so rollback leaves nothing behind', () => {
    const down = migrationSql.slice(migrationSql.indexOf('export async function down'));

    for (const name of [
      'id_records_replaced_from_idx',
      'id_records_student_idx',
      'id_records_one_live_per_student',
      'DROP TABLE IF EXISTS id_records',
    ]) {
      expect(down, `down() never drops ${name}`).toContain(name);
    }
  });
});
