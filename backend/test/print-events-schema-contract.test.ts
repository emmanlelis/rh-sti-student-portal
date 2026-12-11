import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ID_RECORD_LIVE_STATUSES,
  ID_RECORD_STATUSES,
  PRINTABLE_ID_RECORD_STATUSES,
  PRINT_EVENT_RESULTS,
  USER_ROLES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The Phase 5C print log restates three shared vocabularies as SQL and freezes two decisions that
 * are easy to undo by accident, so this is the same contract the other
 * `*-schema-contract.test.ts` files enforce against the same drift: a constant in
 * `@rh-sti/shared` changing without anyone touching SQL, which would otherwise surface as a
 * confusing insert failure in whichever phase first exercised the path.
 *
 * The two decisions worth freezing are the pair `attempt` is checked in and the note rule's shape.
 * The first is the reason a concurrent print loses rather than double-counts, and a future "make
 * `attempt` global" edit keeps every INSERT legal while destroying what the column means. The
 * second is the same sentence `application_status_history_reason_when_negative` writes for a
 * refusal; comparing the two bodies here is what stops one being relaxed on its own.
 *
 * The boundary between live and printable has no CHECK either - it is a code-side list with no SQL
 * twin - so it is checked against the one SQL boundary that does exist, the partial index
 * `20261107000001_id_records.ts` builds. `released` sits inside live and outside printable, and only
 * a comparison across the two files notices that.
 */

const migrationSql = readFileSync(
  fileURLToPath(new URL('../src/db/migrations/20261110000001_id_print_events.ts', import.meta.url)),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

/** Comment lines argue in prose; assertions read statements. */
const statements = upSql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

/** As in the Phase 5A contract test: walk the balanced parentheses, and fail loudly if a name moved. */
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
function statementIn(text: string, prefix: string): string {
  const start = text.indexOf(prefix);
  if (start === -1) throw new Error(`Statement "${prefix}..." was not found.`);
  return text.slice(start, text.indexOf(';', start));
}

function statementStartingWith(prefix: string): string {
  return statementIn(statements, prefix);
}

/** A column definition, read as far as the end of its line. */
function columnDefinition(column: string): string {
  const match = statements.match(new RegExp(`^\\s*${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${column}" was not found in the up() SQL.`);
  return match[0];
}

/** The `id_records` partial index, which is the only SQL copy of the live-card boundary. */
const liveCardIndexWhere = (() => {
  const recordsSql = readFileSync(
    fileURLToPath(new URL('../src/db/migrations/20261107000001_id_records.ts', import.meta.url)),
    'utf8',
  )
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

  const predicate = statementIn(recordsSql, 'CREATE UNIQUE INDEX id_records_one_live_per_student');
  return literalsIn(predicate.slice(predicate.indexOf('WHERE')));
})();

describe('id_print_events schema matches the shared contract', () => {
  it('id_print_events_result_valid allows exactly PRINT_EVENT_RESULTS', () => {
    expect(allowedValuesFor('id_print_events_result_valid')).toEqual([...PRINT_EVENT_RESULTS]);
  });

  it('id_print_events_role_valid allows exactly the human roles', () => {
    // Not ACTOR_ROLES: no job has hands at a printer, and the history table's own CHECK is the
    // same human list, so the two columns cannot disagree about who can act.
    expect(allowedValuesFor('id_print_events_role_valid')).toEqual([...USER_ROLES]);
    expect(allowedValuesFor('id_print_events_role_valid')).not.toContain('system');
  });

  it('makes the attempt number a per-card sequence, positive and never repeated', () => {
    expect(constraintBody('id_print_events_attempt_positive')).toContain('attempt > 0');
    expect(statements).toContain(
      'CONSTRAINT id_print_events_attempt_unique UNIQUE (id_record_id, attempt)',
    );

    // Global numbering would satisfy both rules and mean something else entirely: "the nth card
    // this office ever printed" instead of "the nth pass at this card".
    expect(statements).not.toMatch(/UNIQUE\s*\(\s*attempt\s*\)/);
  });

  it("requires a failed attempt to explain itself, in the history table's words", () => {
    const body = constraintBody('id_print_events_note_when_failed');

    expect(body).toContain(`result <> 'printed_failed'`);
    expect(body).toContain("length(btrim(coalesce(note, ''))) > 0");

    // The same shape a rejected application's reason carries, so one relaxation cannot land alone.
    const historySql = readFileSync(
      fileURLToPath(
        new URL('../src/db/migrations/20261105000001_status_history.ts', import.meta.url),
      ),
      'utf8',
    );
    expect(historySql).toContain("length(btrim(coalesce(reason, ''))) > 0");
  });

  it('keeps the card authoritative by not restating its status', () => {
    for (const absent of ['pending_print', 'ready_for_release', 'deactivated']) {
      // No card-status vocabulary appears here at all: an attempt writes a row and, on the first
      // success, moves the card in the same transaction. A status CHECK in the log would be a
      // second copy of a fact one writer owns.
      expect(statements, `expected no "${absent}" in the print log`).not.toContain(absent);
    }

    // ... and the card table is untouched by this migration.
    expect(statements).not.toMatch(/ALTER TABLE\s+id_records/);
  });

  it('keeps the printable boundary inside the live boundary, and no further', () => {
    // No SQL CHECK marks a card unprintable, so the drift this catches is between two lists, one of
    // them in code. Every printable status is a live one, and the two differ by exactly `released`.
    for (const status of PRINTABLE_ID_RECORD_STATUSES) {
      expect(ID_RECORD_STATUSES).toContain(status);
      expect(ID_RECORD_LIVE_STATUSES).toContain(status);
      expect(liveCardIndexWhere).toContain(status);
    }

    expect(liveCardIndexWhere).not.toContain('deactivated');
    expect(liveCardIndexWhere).not.toContain('replaced');
    for (const status of ['released', 'replaced', 'deactivated']) {
      expect(PRINTABLE_ID_RECORD_STATUSES).not.toContain(status);
    }
    expect(ID_RECORD_LIVE_STATUSES).toContain('released');
  });

  it('references the card so the log outlives nobody, and the actor so it survives a departure', () => {
    expect(columnDefinition('id_record_id')).toContain(
      'REFERENCES id_records (id) ON DELETE RESTRICT',
    );
    expect(columnDefinition('performed_by')).toContain('REFERENCES users (id) ON DELETE SET NULL');
    expect(columnDefinition('performed_by')).not.toContain('NOT NULL');
  });

  it('protects the log with the shared append-only trigger', () => {
    const trigger = statementStartingWith('CREATE TRIGGER id_print_events_is_append_only');

    expect(trigger).toContain('BEFORE UPDATE OR DELETE ON id_print_events');
    expect(trigger).toContain('FOR EACH ROW EXECUTE FUNCTION reject_append_only_write()');
  });

  it('indexes the timeline once and refuses the copies of that index', () => {
    expect(statementStartingWith('CREATE INDEX id_print_events_record_idx')).toContain(
      '(id_record_id, occurred_at)',
    );

    // The UNIQUE already leads with `id_record_id`, so a bare FK index would be dead weight - the
    // rule every other Phase 5 table follows. `performed_by` has no index either, matching every
    // committed actor column.
    expect(statements).not.toMatch(/CREATE INDEX[^;]*\(\s*id_record_id\s*\)/);
    expect(statements).not.toMatch(/CREATE INDEX[^;]*performed_by/);
  });

  it('declares the omissions a later phase is expected to add itself', () => {
    for (const absent of ['updated_at', 'deleted_at', 'set_updated_at', 'batch', 'printer']) {
      expect(statements, `expected no ${absent} in the print log`).not.toContain(absent);
    }

    // The attempt happened at a moment; nothing here claims the machine's identity.
    expect(columnDefinition('occurred_at')).toContain('DEFAULT now()');
  });

  it('drops what it created and leaves the shared function alone', () => {
    const down = migrationSql.slice(migrationSql.indexOf('export async function down'));

    expect(down).toContain('DROP TRIGGER IF EXISTS id_print_events_is_append_only');
    expect(down).toContain('DROP INDEX IF EXISTS id_print_events_record_idx');
    expect(down).toContain('DROP TABLE IF EXISTS id_print_events');
    expect(down).not.toMatch(/DROP FUNCTION/);
  });
});
