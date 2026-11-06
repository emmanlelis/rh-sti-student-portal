import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_IMAGE_MIME_TYPES,
  APPLICATION_STATUSES,
  APPLICATION_TEXT_LIMITS,
  APPLICATION_TYPES,
  DOCUMENT_TYPES,
  MAX_DOCUMENT_BYTES,
  REVIEW_STATUSES,
  type ApplicationTextField,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import {
  createApplicationSchema,
  updateApplicationSchema,
} from '../src/modules/applications/schemas.js';

/**
 * The Phase 2 migration restates the shared vocabularies and the upload ceiling as CHECK
 * constraints, for the same reason the identity migration does: the table has to hold the
 * line even when the code that writes to it is wrong.
 *
 * This test is what keeps the two copies honest on a machine with no PostgreSQL. It reads
 * the migration as text, because the alternative - proving it against a live database - is
 * exactly the check the CI integration job runs, and the drift this catches is a shared
 * constant changing without anyone touching SQL.
 */

const migrationSql = readFileSync(
  fileURLToPath(new URL('../src/db/migrations/20261031000003_applications.ts', import.meta.url)),
  'utf8',
);

function allowedValuesFor(constraintName: string): string[] {
  const line = migrationSql
    .split('\n')
    .find((row) => row.includes(`CONSTRAINT ${constraintName} CHECK (`));

  if (!line) {
    throw new Error(
      `CHECK constraint "${constraintName}" was not found on its own line in the applications migration.`,
    );
  }

  return [...line.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

describe('applications schema matches the shared contract', () => {
  it('id_applications_status_valid allows exactly APPLICATION_STATUSES', () => {
    expect(allowedValuesFor('id_applications_status_valid')).toEqual([...APPLICATION_STATUSES]);
  });

  it('id_applications_type_valid allows exactly APPLICATION_TYPES', () => {
    expect(allowedValuesFor('id_applications_type_valid')).toEqual([...APPLICATION_TYPES]);
  });

  it('gives every review status column the REVIEW_STATUSES vocabulary', () => {
    for (const constraint of [
      'id_applications_review_status_valid',
      'id_applications_signature_review_status_valid',
      'id_applications_info_review_status_valid',
      'student_documents_review_status_valid',
    ]) {
      expect(allowedValuesFor(constraint), constraint).toEqual([...REVIEW_STATUSES]);
    }
  });

  it('student_documents_type_valid allows exactly DOCUMENT_TYPES', () => {
    expect(allowedValuesFor('student_documents_type_valid')).toEqual([...DOCUMENT_TYPES]);
  });

  it('student_documents_mime_valid allows exactly the formats the validator accepts', () => {
    expect(allowedValuesFor('student_documents_mime_valid')).toEqual([...ALLOWED_IMAGE_MIME_TYPES]);
  });

  it('caps stored size at the same ceiling the upload and the validator use', () => {
    const ceiling = migrationSql.match(/size_bytes > 0 AND size_bytes <= (\d+)/);
    expect(ceiling, 'size ceiling CHECK missing').not.toBeNull();
    expect(Number(ceiling?.[1])).toBe(MAX_DOCUMENT_BYTES);
  });

  it('accepts only generated storage keys, and no key shape the provider would refuse', () => {
    const declared = migrationSql.match(/storage_key ~ '([^']+)'/)?.[1];
    expect(declared, 'storage_key CHECK regex missing').toBeDefined();

    // The migration is TypeScript source, so `\\.` in it means the `\.` PostgreSQL sees.
    const dbPattern = (declared as string).replace(/\\\\/gu, '\\');
    const test = (value: string): boolean => new RegExp(dbPattern).test(value);

    expect(test('documents/1b/1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13.jpg')).toBe(true);
    expect(test('documents/0a/0af0c1d2-e3b4-4c5d-8e6f-708192a3b4c5.png')).toBe(true);

    for (const rejected of [
      'documents/1b/../2c/photo.jpg',
      '/etc/passwd',
      'uploads/2026-00001/PHOTO.jpg',
      'documents/1b/1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13.gif',
      'C:/storage/uploads/documents/1b/x.jpg',
      'documents/1b/1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13',
    ]) {
      expect(test(rejected), rejected).toBe(false);
    }
  });

  it('declares exactly one current document per application and type', () => {
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX student_documents_one_current_per_application',
    );
    expect(migrationSql).toContain('ON student_documents (application_id, document_type)');
    // Partial, so superseded versions can accumulate: the whole point of versioning.
    expect(migrationSql).toContain('WHERE is_current');
  });

  it('keeps supersession a single fact, not two columns that can disagree', () => {
    expect(migrationSql).toContain('(is_current AND replaced_at IS NULL)');
    expect(migrationSql).toContain('(NOT is_current AND replaced_at IS NOT NULL)');
  });

  it('refuses to leave draft without both documents, in the database and not only in the API', () => {
    // A CHECK cannot hold a subquery in PostgreSQL, so this one is a trigger.
    expect(migrationSql).toContain('CREATE TRIGGER id_applications_require_documents_on_write');
    expect(migrationSql).toContain('BEFORE INSERT OR UPDATE OF status ON id_applications');
    expect(migrationSql).toContain("document_type = 'photo' AND is_current");
    expect(migrationSql).toContain("document_type = 'signature' AND is_current");
  });

  it('records the submission timestamp against the status it belongs to', () => {
    expect(migrationSql).toContain('CONSTRAINT id_applications_submitted_needs_timestamp CHECK');
    expect(migrationSql).toContain("(status = 'draft' AND submitted_at IS NULL)");
  });

  it('never stores the uploaded filename, because nothing may build a path from it', () => {
    // The migration's header comment explains why it is omitted; what must not exist is a
    // column, so the assertion is about declarations rather than the word appearing.
    for (const name of ['original_filename', 'client_name', 'upload_name', 'file_name']) {
      expect(migrationSql, name).not.toMatch(
        new RegExp(`^\\s*${name}\\s+(text|varchar|uuid|integer|timestamptz|boolean)`, 'mu'),
      );
    }
  });

  it('links documents to the student and the application, and deletes with the application', () => {
    // A student with an uploaded photo is not deletable by accident; the application owns
    // its documents, so removing one removes the bytes it points at.
    expect(migrationSql).toMatch(
      /student_id\s+uuid NOT NULL REFERENCES students \(id\) ON DELETE RESTRICT/,
    );
    expect(migrationSql).toMatch(
      /application_id\s+uuid NOT NULL REFERENCES id_applications \(id\) ON DELETE CASCADE/,
    );
  });
});

/**
 * The information-field limits are the second half of the same idea, and they are checked
 * against behaviour rather than text wherever behaviour can reach: a schema that accepts
 * exactly `APPLICATION_TEXT_LIMITS[field]` characters and refuses one more is the schema the
 * form can trust. The textual guard exists for the case a passing test cannot show - a number
 * typed back in beside the constant, so the constant keeps changing without the schema doing
 * anything about it.
 */

function textOfLength(field: ApplicationTextField): string {
  return 'x'.repeat(APPLICATION_TEXT_LIMITS[field]);
}

describe('information limits come from the shared constants', () => {
  it('accepts a text field at exactly its shared limit', () => {
    for (const field of ['course', 'yearLevel', 'address'] as const) {
      const result = createApplicationSchema.safeParse({ [field]: textOfLength(field) });
      expect(result.success, `${field} at ${APPLICATION_TEXT_LIMITS[field]}`).toBe(true);
    }
  });

  it('refuses a text field one character over its shared limit', () => {
    for (const field of ['course', 'yearLevel', 'address'] as const) {
      const result = createApplicationSchema.safeParse({ [field]: `${textOfLength(field)}y` });
      expect(result.success, field).toBe(false);
      if (result.success) continue;
      expect(
        result.error.issues.some((issue) => issue.path[0] === field && issue.code === 'too_big'),
        field,
      ).toBe(true);
    }
  });

  it('applies the same limits to a patch as to a new draft', () => {
    const overLimit = { address: `${textOfLength('address')}y` };
    expect(createApplicationSchema.safeParse(overLimit).success).toBe(false);
    expect(updateApplicationSchema.safeParse(overLimit).success).toBe(false);
  });

  it('restates no length of its own in the request schema', () => {
    const schemaSource = readFileSync(
      fileURLToPath(new URL('../src/modules/applications/schemas.ts', import.meta.url)),
      'utf8',
    );
    const calls = [...schemaSource.matchAll(/optionalText\(([^)]*)\)/gu)].map((match) => match[1]);

    expect(calls.length).toBeGreaterThan(0);
    for (const argument of calls) {
      expect(argument, argument).toMatch(/^APPLICATION_TEXT_LIMITS\.(course|yearLevel|address)$/u);
    }
  });
});
