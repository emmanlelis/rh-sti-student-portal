import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_IMAGE_MIME_TYPES,
  DOCUMENT_MIME_TYPES,
  DOCUMENT_TYPES,
  MAX_DOCUMENT_BYTES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * The four `student_documents` CHECKs that stood between a PDF and this table.
 *
 * `20261123000004_affidavit_of_loss.ts` widens them in place, which is the same move
 * `20261108000001_cancelled_status.ts` made for the application vocabulary: an applied migration
 * records what ran, so the Phase 2 text keeps describing three document types and two image types,
 * and `application-schema-contract.test.ts` reads it as that prefix. This file is where the live
 * contract lives - what the table accepts on the machine running today's schema.
 *
 * It reads the migration as text for the same reason the Phase 2 test does: the drift worth catching
 * on a laptop with no PostgreSQL is a shared constant changing without anybody touching SQL. The
 * behavioural half - a PDF row actually landing, a photograph with no pixels actually refused - is
 * proved against the database by `backend/test-integration/affidavit-integration.test.ts`.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261123000004_affidavit_of_loss.ts', import.meta.url),
  ),
  'utf8',
);

/** The body of `up()`, so an assertion cannot be satisfied by the text `down()` restores. */
function up(): string {
  const start = migrationSql.indexOf('export async function up');
  const end = migrationSql.indexOf('export async function down');
  if (start < 0 || end < 0) throw new Error('The affidavit migration lost one of its two halves.');
  return migrationSql.slice(start, end);
}

/** Everything from the first `export` down: the SQL this migration runs, without its preamble. */
function statements(): string {
  const start = migrationSql.indexOf('export async function up');
  if (start < 0) throw new Error('The affidavit migration has no up().');
  return migrationSql.slice(start);
}

function allowedValuesFor(constraintName: string): string[] {
  const declaration = up().match(
    new RegExp(`ADD CONSTRAINT ${constraintName}\\s+\\n?\\s*CHECK \\(([^)]*)\\)`),
  );
  if (!declaration) {
    throw new Error(`"${constraintName}" is not re-declared inside up() of this migration.`);
  }
  return [...declaration[1]!.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

function storageKeyPattern(): RegExp {
  // The migration is TypeScript source, so `\\.` in it means the `\.` PostgreSQL sees.
  const declared = up().match(/storage_key ~ '([^']+)'/)?.[1];
  if (!declared) throw new Error('The storage_key CHECK regex is missing from up().');
  return new RegExp(declared.replace(/\\\\/gu, '\\'));
}

describe('the affidavit migration matches the shared upload contract', () => {
  it('student_documents_type_valid allows exactly DOCUMENT_TYPES', () => {
    expect(allowedValuesFor('student_documents_type_valid')).toEqual([...DOCUMENT_TYPES]);
  });

  it('student_documents_mime_valid allows the images and the affidavit, and nothing else', () => {
    expect(allowedValuesFor('student_documents_mime_valid')).toEqual([...DOCUMENT_MIME_TYPES]);
    // A PDF is the widening; the two image types are what they have always been.
    expect(DOCUMENT_MIME_TYPES).toContain('application/pdf');
    expect(DOCUMENT_MIME_TYPES.filter((type) => type.startsWith('image/'))).toEqual([
      ...ALLOWED_IMAGE_MIME_TYPES,
    ]);
  });

  it('generates a key for a PDF, and still refuses every key shape it always refused', () => {
    const pattern = storageKeyPattern();
    const accepts = (value: string): boolean => pattern.test(value);
    const uuid = '1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13';

    expect(accepts(`documents/1b/${uuid}.pdf`)).toBe(true);
    expect(accepts(`documents/1b/${uuid}.jpg`)).toBe(true);
    expect(accepts(`documents/0a/0af0c1d2-e3b4-4c5d-8e6f-708192a3b4c5.png`)).toBe(true);

    for (const rejected of [
      `documents/1b/${uuid}.exe`,
      `documents/1b/${uuid}.gif`,
      `documents/1b/${uuid}`,
      `documents/1b/../2c/affidavit.pdf`,
      '/etc/affidavit.pdf',
      'uploads/2026-00001/AFFIDAVIT.PDF',
    ]) {
      expect(accepts(rejected), rejected).toBe(false);
    }
  });

  it('measures an image in pixels and a PDF in nothing, and lets neither pass for the other', () => {
    const dimensions = up().match(
      /ADD CONSTRAINT student_documents_dimensions_sane\s+CHECK \(([\s\S]*?)\);/u,
    )?.[1];
    expect(dimensions, 'the dimensions CHECK is missing from up()').toBeDefined();

    expect(dimensions).toContain(
      "mime_type = 'application/pdf' AND width_px = 0 AND height_px = 0",
    );
    expect(dimensions).toContain(
      "mime_type <> 'application/pdf' AND width_px > 0 AND height_px > 0",
    );
    // Dropping NOT NULL would have been the other way to say it, and the worse one: every reader
    // would then have to decide what an absent measurement means for a file it is about to draw.
    expect(up()).not.toMatch(/width_px\s+DROP NOT NULL/u);
  });

  it('leaves the byte ceiling, the versioning index and the draft trigger alone', () => {
    // An affidavit is stored under the same 5 MiB multer limit as a photograph, superseded by the
    // same partial unique index, and is not something an application has to carry to leave draft.
    // Measured on the two function bodies: the header comment names all three to explain why this
    // file does not touch them, and an explanation is not a write.
    expect(statements()).not.toContain('DROP CONSTRAINT student_documents_size_sane');
    expect(statements()).not.toContain('student_documents_one_current_per_application');
    expect(statements()).not.toContain('id_applications_require_documents');
    // ... which is only a fair assertion because the ceiling still comes from the shared constant.
    expect(MAX_DOCUMENT_BYTES).toBe(5 * 1024 * 1024);
  });

  it('puts the Phase 2 constraints back on the way down, rather than deleting the file', () => {
    const down = migrationSql.slice(migrationSql.indexOf('export async function down'));

    expect(down).toContain("CHECK (document_type IN ('photo', 'signature', 'other'))");
    expect(down).toContain("CHECK (mime_type IN ('image/jpeg', 'image/png'))");
    expect(down).toContain('CHECK (width_px > 0 AND height_px > 0)');
    expect(down).toContain('(jpg|png)$');
    expect(down).not.toMatch(/DELETE FROM student_documents/u);
  });
});
