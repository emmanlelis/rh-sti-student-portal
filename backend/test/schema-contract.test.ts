import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  SEX_VALUES,
  STUDENT_ACCOUNT_STATUSES,
  STUDENT_NUMBER_PATTERN,
  USER_ROLES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The database restates the shared status vocabularies as CHECK constraints so it
 * can enforce them on its own. This test is what keeps the two copies honest without
 * needing a live PostgreSQL: it reads the migration text and compares each list to
 * the shared constant.
 *
 * Without it, adding a status to @rh-sti/shared would produce a schema that rejects
 * the new value at insert time, and the failure would surface as a confusing 500 in
 * whichever phase happened to exercise that path.
 */

const migrationSql = readFileSync(
  fileURLToPath(new URL('../src/db/migrations/20261031000002_identity.ts', import.meta.url)),
  'utf8',
);

/**
 * Every CHECK in this migration is written on a single line, so the quoted literals
 * on that line are the allowed values. If a future migration wraps a constraint the
 * lookup fails loudly here rather than passing vacuously.
 */
function allowedValuesFor(constraintName: string): string[] {
  const line = migrationSql
    .split('\n')
    .find((row) => row.includes(`CONSTRAINT ${constraintName} CHECK (`));

  if (!line) {
    throw new Error(
      `CHECK constraint "${constraintName}" was not found on its own line in the identity migration.`,
    );
  }

  return [...line.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

describe('identity schema matches the shared contract', () => {
  it('users_role_valid allows exactly USER_ROLES', () => {
    expect(allowedValuesFor('users_role_valid')).toEqual([...USER_ROLES]);
  });

  it('student_accounts_status_valid allows exactly STUDENT_ACCOUNT_STATUSES', () => {
    expect(allowedValuesFor('student_accounts_status_valid')).toEqual([
      ...STUDENT_ACCOUNT_STATUSES,
    ]);
  });

  it('students_sex_valid allows exactly SEX_VALUES', () => {
    expect(allowedValuesFor('students_sex_valid')).toEqual([...SEX_VALUES]);
  });

  it('students_number_format accepts and rejects the same values as the shared pattern', () => {
    const dbPattern = migrationSql.match(/student_number ~ '([^']+)'/)?.[1];
    expect(dbPattern, 'student_number CHECK regex missing from migration').toBeDefined();

    const dbRegex = new RegExp(dbPattern as string);
    for (const sample of [
      '2026-00001',
      '2026-12345',
      '2026-1',
      '202600001',
      '2026-000011',
      'abcd-00001',
      '',
    ]) {
      expect(dbRegex.test(sample), `mismatch for ${JSON.stringify(sample)}`).toBe(
        STUDENT_NUMBER_PATTERN.test(sample),
      );
    }
  });

  it('declares one login per student and one student per login', () => {
    expect(migrationSql).toContain('CONSTRAINT student_accounts_user_unique UNIQUE (user_id)');
    expect(migrationSql).toContain(
      'CONSTRAINT student_accounts_student_unique UNIQUE (student_id)',
    );
  });

  it('keeps soft deletion available on the master records', () => {
    for (const table of ['users', 'students']) {
      expect(migrationSql).toContain(`${table} (`);
    }
    expect(migrationSql.match(/deleted_at\s+timestamptz/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
