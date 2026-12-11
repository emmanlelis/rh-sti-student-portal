import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ACTOR_ROLES,
  APPLICATION_STATUSES,
  APPLICATION_STATUS_TRANSITIONS,
  REPLACEMENT_REASONS,
  REPLACEMENT_REQUEST_STATUSES,
  USER_ROLES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The replacement ledger is the one Phase 5A table whose vocabulary is enforced twice: once
 * as TypeScript the services will read, once as SQL PostgreSQL will check. Group 3 changed
 * the shared list from the five pipeline-shaped values it was born with to the ledger's own
 * four, and nothing but this file notices if the two drift back apart - the type would say a
 * request may be `withdrawn` while the CHECK refuses to store it.
 *
 * The restore-target list is derived rather than copied. `previous_application_status` is
 * legal exactly when the application really could have been standing there when
 * `replacement_requested` suspended it, and the transition graph is the only place that says
 * so. Copying five strings would freeze an answer instead of the reasoning.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261107000002_replacement_requests.ts', import.meta.url),
  ),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

/**
 * The header argues for its own omissions in prose, so absence is asserted against
 * statements only; `--` comment lines are the only comments `up()` uses.
 */
const statements = upSql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

/**
 * Same text with the line breaks folded away. This migration wraps a declaration when the
 * single line would run past the file's width - the `resulting_application_id` UNIQUE is split
 * after the name - so the structural comparisons read the flattened view, and an absence
 * checked against it cannot be hidden by a newline either.
 */
const flattened = statements.replace(/\s+/g, ' ');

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

function statementStartingWith(prefix: string): string {
  const start = statements.indexOf(prefix);
  if (start === -1) throw new Error(`Statement "${prefix}..." was not found in the up() SQL.`);
  return statements.slice(start, statements.indexOf(';', start));
}

function columnDefinition(column: string): string {
  const match = statements.match(new RegExp(`^\\s*${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${column}" was not found in the up() SQL.`);
  return match[0];
}

/** Every status the transition graph lets reach `replacement_requested`. */
const restorableStatuses = APPLICATION_STATUSES.filter((status) =>
  APPLICATION_STATUS_TRANSITIONS[status].includes('replacement_requested'),
);

describe('replacement_requests schema matches the shared contract', () => {
  it('replacement_requests_status_valid allows exactly REPLACEMENT_REQUEST_STATUSES', () => {
    expect(allowedValuesFor('replacement_requests_status_valid')).toEqual([
      ...REPLACEMENT_REQUEST_STATUSES,
    ]);
  });

  it('names the four states as the ledger lifecycle, not the application workflow', () => {
    // Two of the five values this CHECK replaced were application statuses; if they come back
    // the two vocabularies have been merged and the ledger has started imitating a pipeline.
    for (const pipelineStatus of ['submitted', 'under_review', 'fulfilled']) {
      expect(REPLACEMENT_REQUEST_STATUSES).not.toContain(pipelineStatus);
    }
    expect(REPLACEMENT_REQUEST_STATUSES).toEqual(['open', 'issued', 'withdrawn', 'rejected']);
  });

  it('lets a person open a request and nobody else', () => {
    expect(allowedValuesFor('replacement_requests_role_valid')).toEqual([...USER_ROLES]);
  });

  it('lets a job resolve a request, which is why ACTOR_ROLES exists', () => {
    expect(allowedValuesFor('replacement_requests_reviewer_role_valid')).toEqual([...ACTOR_ROLES]);
    expect(ACTOR_ROLES).toContain('system');
    expect(USER_ROLES).not.toContain('system');
  });

  it('allows restore values exactly where the transition graph can reach replacement_requested', () => {
    expect(allowedValuesFor('replacement_requests_previous_status_valid')).toEqual([
      ...restorableStatuses,
    ]);
    // The derivation is the point, but these two consequences were proved when the list was
    // agreed and are worth naming: restoration never hands a student back an editable
    // application, and never lands on a terminal one.
    expect(restorableStatuses).not.toContain('draft');
    expect(restorableStatuses).not.toContain('needs_correction');
    expect(restorableStatuses).not.toContain('replaced');
  });

  it('replacement_requests_reason_valid allows exactly REPLACEMENT_REASONS', () => {
    expect(allowedValuesFor('replacement_requests_reason_valid')).toEqual([...REPLACEMENT_REASONS]);
  });

  it('demands a detail when the reason says other', () => {
    const body = constraintBody('replacement_requests_reason_detail_when_other');

    expect(body).toContain(`reason_type <> 'other'`);
    // Not merely "not null": a whitespace-only note is not an answer.
    expect(body).toContain('btrim(');
    expect(body).toContain('length(');
  });

  it('keeps an open request unreviewed and a resolved request attributed', () => {
    const body = constraintBody('replacement_requests_resolution_coherent');

    expect(body).toContain(`status = 'open'`);
    expect(body).toContain('reviewed_at IS NULL');
    expect(body).toContain('reviewed_by IS NULL');
    expect(body).toContain(`status <> 'open'`);
    expect(body).toContain('reviewed_at IS NOT NULL');
    expect(body).toContain('reviewed_by_role IS NOT NULL');
    // reviewed_by stays outside both branches: a machine resolves, and has no user row.
    expect(body).not.toMatch(/status <> 'open'[\s\S]*?reviewed_by IS NOT NULL/);
  });

  it('refuses a rejection that did not come from an administrator', () => {
    expect(constraintBody('replacement_requests_rejected_by_admin')).toContain(
      `reviewed_by_role = 'admin'`,
    );
  });

  it('ties the ledger to its application so no request can commit unlinked', () => {
    // D-12: NOT NULL plus a non-deferred, explicitly named UNIQUE. Deferred would move the
    // failure to COMMIT and remove no wait edge, so the absence is part of the decision.
    expect(columnDefinition('resulting_application_id')).toContain('NOT NULL');
    expect(columnDefinition('resulting_application_id')).toContain(
      'REFERENCES id_applications (id) ON DELETE RESTRICT',
    );
    expect(flattened).toContain(
      'CONSTRAINT replacement_requests_resulting_application_unique UNIQUE (resulting_application_id)',
    );
    expect(flattened).not.toContain('DEFERRABLE');
  });

  it('restricts the three facts it depends on and nulls the two names it does not', () => {
    expect(columnDefinition('student_id')).toContain('REFERENCES students (id) ON DELETE RESTRICT');
    expect(columnDefinition('id_record_id')).toContain(
      'REFERENCES id_records (id) ON DELETE RESTRICT',
    );
    // The snapshot outlives the account: deleting a person must not delete the record of who
    // asked, and must not delete the request either.
    expect(columnDefinition('requested_by')).toContain('REFERENCES users (id) ON DELETE SET NULL');
    expect(columnDefinition('reviewed_by')).toContain('REFERENCES users (id) ON DELETE SET NULL');
    expect(columnDefinition('requested_by_role')).toContain('NOT NULL');
    expect(flattened).not.toContain('ON DELETE CASCADE');
  });

  it('carries no request number, and no soft delete', () => {
    expect(flattened).not.toContain('request_number');
    expect(flattened).not.toContain('deleted_at');
  });

  it('guards one open request per student and one per card, as separate rules', () => {
    const student = statementStartingWith(
      'CREATE UNIQUE INDEX replacement_requests_one_open_per_student',
    );
    const card = statementStartingWith(
      'CREATE UNIQUE INDEX replacement_requests_one_open_per_id_record',
    );

    expect(student).toContain('ON replacement_requests (student_id)');
    expect(card).toContain('ON replacement_requests (id_record_id)');
    for (const index of [student, card]) {
      expect(index).toContain(`WHERE status = 'open'`);
    }
    // Neither index can answer an unrestricted scan, so the full supporting pair is required.
    expect(statements).toContain('CREATE INDEX replacement_requests_student_idx');
    expect(statements).toContain('CREATE INDEX replacement_requests_id_record_idx');
  });

  it('attaches the shared updated_at trigger without redefining the function', () => {
    expect(statements).toContain('CREATE TRIGGER replacement_requests_set_updated_at');
    expect(statements).toContain('EXECUTE FUNCTION set_updated_at()');
    expect(statements).not.toContain('CREATE OR REPLACE FUNCTION');
    // And the column the function writes really exists - the reason the pair came back.
    expect(columnDefinition('updated_at')).toContain('timestamptz NOT NULL DEFAULT now()');
  });

  it('names its unique rules so an error handler can tell them apart', () => {
    // `isUniqueViolation` discriminates by substring, so a name that contains another would
    // make the service report the wrong conflict. See backend/src/modules/users/repository.ts.
    const discriminated = [
      'users_email_unique',
      'students_number_unique',
      'student_accounts_student_unique',
      'student_accounts_user_unique',
      'student_documents_one_current_per_application',
      'replacement_requests_resulting_application_unique',
      'replacement_requests_one_open_per_student',
      'replacement_requests_one_open_per_id_record',
    ];

    for (const first of discriminated) {
      for (const second of discriminated) {
        if (first === second) continue;
        expect(
          first.includes(second),
          `"${first}" contains "${second}", so a 23505 on either would be reported as both`,
        ).toBe(false);
      }
    }
  });

  it('drops the trigger, the indexes and the table on rollback - but not the shared function', () => {
    const down = migrationSql.slice(migrationSql.indexOf('export async function down'));

    expect(down).toContain('DROP TRIGGER IF EXISTS replacement_requests_set_updated_at');
    for (const name of [
      'replacement_requests_id_record_idx',
      'replacement_requests_student_idx',
      'replacement_requests_one_open_per_id_record',
      'replacement_requests_one_open_per_student',
      'DROP TABLE IF EXISTS replacement_requests',
    ]) {
      expect(down, `down() never drops ${name}`).toContain(name);
    }
    // set_updated_at() belongs to the identity migration and outlives this one.
    expect(down).not.toContain('DROP FUNCTION');
  });
});
