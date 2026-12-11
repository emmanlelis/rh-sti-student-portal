import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  APPLICATION_STATUSES,
  APPLICATION_STATUS_TRANSITIONS,
  REPLACEMENT_REQUEST_STATUSES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * Phase 5B Group 1 added a thirteenth application status by widening the three CHECKs that
 * restate the vocabulary, instead of editing the migrations that created them.
 *
 * This file is what makes that choice safe to keep. The two earlier contract tests compare a
 * migration's text against a twelve-value prefix of `APPLICATION_STATUSES`, so the pair of them
 * - this file plus those two - covers the whole list: if somebody appends a fourteenth status
 * without writing a widening migration for it, the live-schema test and the all-values assertion
 * below both go red. If somebody instead rewrites the Phase 2 text to match, that test goes red.
 *
 * It also asserts the deliberate absences, because a widening migration is where an over-eager
 * reader would fix the collision it notices on the way past. `id_applications_submitted_needs_timestamp`
 * refuses `draft -> cancelled` and is left refusing - Group 1 measured that and handed it to the
 * withdrawal group, which answered it in `20261108000002_never_submitted_statuses.ts`; that file
 * has its own contract test, and this one still holds this migration to its own scope.
 * `replacement_requests_previous_status_valid` holds the statuses an original application can be
 * *restored to* and is left holding them.
 */

const migrationSource = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261108000001_cancelled_status.ts', import.meta.url),
  ),
  'utf8',
);

/** Everything after the first block comment, which is this migration's header. */
const afterHeader = migrationSource.slice(migrationSource.indexOf('*/') + 2);

/** The header argues for its omissions in prose, so absence is asserted against code only. */
const code = afterHeader
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

function literalsDeclaredAs(name: string): string[] {
  const start = code.indexOf(`const ${name} =`);
  if (start === -1) throw new Error(`"${name}" is not declared in this migration.`);

  const end = code.indexOf(';', start);
  return [...code.slice(start, end).matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

function constraintBodyAfter(marker: string, text: string): string {
  const start = text.indexOf(marker);
  if (start === -1) throw new Error(`"${marker}" was not found.`);

  let cursor = start + marker.length;
  let depth = 1;
  while (cursor < text.length && depth > 0) {
    const character = text[cursor];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    cursor += 1;
  }
  return text.slice(start + marker.length, cursor - 1);
}

const WIDENED_CHECKS = [
  'id_applications_status_valid',
  'application_status_history_from_status_valid',
  'application_status_history_to_status_valid',
] as const;

describe('the cancelled-status migration widens exactly the vocabulary CHECKs', () => {
  it('declares the thirteen values once, in one constant', () => {
    expect(literalsDeclaredAs('STATUSES_WITH_CANCELLED')).toEqual([...APPLICATION_STATUSES]);
  });

  it('restates the Phase 2 twelve for the rollback, as a prefix and not as a copy', () => {
    expect(literalsDeclaredAs('STATUSES_AS_PHASE_2')).toEqual([
      ...APPLICATION_STATUSES.slice(0, 12),
    ]);
  });

  it('drops and re-adds every CHECK that restates the application vocabulary', () => {
    const up = code.slice(
      code.indexOf('export async function up'),
      code.indexOf('export async function down'),
    );

    for (const constraint of WIDENED_CHECKS) {
      expect(up, `up() never drops ${constraint}`).toContain(`DROP CONSTRAINT ${constraint}`);
      expect(up, `up() never re-adds ${constraint}`).toContain(`ADD CONSTRAINT ${constraint}`);

      const body = constraintBodyAfter(`ADD CONSTRAINT ${constraint}\n      CHECK (`, up);
      expect(body, constraint).toContain('IN');
      // The list is a named constant, so the body reads as the concatenation it is.
      expect(body, constraint).toMatch(/STATUSES_WITH_CANCELLED/);
    }
  });

  it('leaves the other two tables holding application statuses alone', () => {
    // Two CHECKs also name application statuses but are not the vocabulary:
    //  - `replacement_requests_previous_status_valid` is the set an original application may be
    //    restored *to*, and `cancelled` is never where an original was standing when suspended;
    //  - `id_records_one_live_per_student` is a partial index predicate, not a CHECK, and the
    //    card lifecycle has its own vocabulary.
    expect(code).not.toContain('replacement_requests_previous_status_valid');
    expect(code).not.toContain('id_records');

    // The restore list is still the five the transition graph reaches, and still excludes the
    // new status - the assertion that would go red if someone widened it "for consistency".
    const restorable = APPLICATION_STATUSES.filter((status) =>
      APPLICATION_STATUS_TRANSITIONS[status].includes('replacement_requested'),
    );
    expect(restorable).toEqual([
      'approved',
      'for_printing',
      'rfid_assigned',
      'ready_for_release',
      'released',
    ]);
    expect(restorable).not.toContain('cancelled');
  });

  it('does not relax the timestamp CHECK that refuses draft -> cancelled', () => {
    expect(code).not.toContain('id_applications_submitted_needs_timestamp');
    expect(code).not.toContain('submitted_at');
  });

  it('adds a status and rewrites no data', () => {
    expect(code).not.toMatch(/\bUPDATE\b/);
    expect(code).not.toMatch(/\bDELETE\b/);
    expect(code).not.toMatch(/\bINSERT\b/);
    expect(code).not.toMatch(/\bCREATE TABLE\b/);
    expect(code).not.toMatch(/\bDROP TABLE\b/);
    expect(code).not.toMatch(/\bADD COLUMN\b/);
  });

  it('touches only the two tables whose CHECKs it widens', () => {
    const altered = [...code.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]);
    expect([...new Set(altered)]).toEqual(['id_applications', 'application_status_history']);
  });

  it('rolls the twelve-value lists back rather than deleting a withdrawal', () => {
    const down = code.slice(code.indexOf('export async function down'));

    for (const constraint of WIDENED_CHECKS) {
      expect(down, `down() never restores ${constraint}`).toContain(`ADD CONSTRAINT ${constraint}`);
      expect(
        constraintBodyAfter(`ADD CONSTRAINT ${constraint}\n      CHECK (`, down),
        constraint,
      ).toMatch(/STATUSES_AS_PHASE_2/);
    }

    // Honest about what that means: PostgreSQL validates the restored CHECK against every row,
    // so a rollback after any real cancellation fails 23514 instead of quietly erasing evidence.
    expect(down).not.toMatch(/\bDELETE\b/);
  });

  it('sorts after every migration whose CHECK it widens, so it is applied second', () => {
    // File names are timestamps, and `migrate.latest()` applies them in that order. A widening
    // that ran before the constraint existed would fail on the DROP.
    const names = readdirSync(new URL('../src/db/migrations/', import.meta.url)).sort();
    const own = names.indexOf('20261108000001_cancelled_status.ts');
    expect(own, 'the widening migration is not in the migrations directory').toBeGreaterThanOrEqual(
      0,
    );

    for (const earlier of [
      '20261031000003_applications.ts',
      '20261105000001_status_history.ts',
      '20261107000002_replacement_requests.ts',
    ]) {
      expect(names.indexOf(earlier), `${earlier} is not sorted before this migration`).toBeLessThan(
        own,
      );
    }
  });
});

describe('cancelled in the shared vocabulary', () => {
  it('is the thirteenth and last status, so every prefix comparison stays honest', () => {
    expect(APPLICATION_STATUSES).toHaveLength(13);
    expect(APPLICATION_STATUSES[12]).toBe('cancelled');
  });

  it('is a terminal status - nothing resumes an application the student ended', () => {
    expect(APPLICATION_STATUS_TRANSITIONS.cancelled).toEqual([]);
  });

  it('is reachable only from statuses nobody has judged', () => {
    const sources = APPLICATION_STATUSES.filter((status) =>
      APPLICATION_STATUS_TRANSITIONS[status].includes('cancelled'),
    );
    expect(sources).toEqual(['draft', 'submitted']);
  });

  it('does not leak into the replacement ledger vocabulary', () => {
    // The two vocabularies were kept separate on purpose; a shared word would merge them.
    expect(REPLACEMENT_REQUEST_STATUSES).not.toContain('cancelled');
  });
});
