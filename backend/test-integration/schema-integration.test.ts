import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { sqlErrorCode, testKnex } from './support/db.js';
import { API, COMPLETE_INFORMATION, makeLiveApp, registerStudent } from './support/live-app.js';

/**
 * The schema contract, enforced by PostgreSQL rather than by reading the migration text.
 *
 * `backend/test/schema-contract.test.ts` and `application-schema-contract.test.ts` parse the
 * SQL files and compare the vocabularies with `@rh-sti/shared`. That is the only way to test
 * a CHECK on a machine with no database, and it has a blind spot: it proves the words are in
 * the file, not that PostgreSQL accepts them. This file is what caught the `now()` in the
 * `refresh_tokens_live_idx` predicate - an index predicate must be IMMUTABLE, so that
 * migration failed with 42P17 on a real server while every text-based test stayed green.
 *
 * Each case writes the illegal row itself. Going through the API would prove only that the
 * API is polite.
 */

let app: ReturnType<typeof makeLiveApp>;

beforeAll(() => {
  app = makeLiveApp();
});

async function expectErrorCode(code: string, action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
  } catch (error) {
    const actual = sqlErrorCode(error);
    expect(actual, `expected ${code}, got: ${String((error as Error).message)}`).toBe(code);
    return actual ?? '';
  }
  throw new Error(`Expected PostgreSQL to reject this with ${code}; the statement succeeded.`);
}

/** A student row straight from the roster, bypassing registration. */
async function insertStudent(studentNumber = '2026-00009'): Promise<string> {
  const [row] = await testKnex('students')
    .insert({
      student_number: studentNumber,
      first_name: 'Ana',
      last_name: 'Reyes',
      course: 'BSIT',
    })
    .returning('id');
  return String(row?.id);
}

async function insertApplication(studentId: string): Promise<string> {
  const [row] = await testKnex('id_applications')
    .insert({ student_id: studentId, full_name: 'Ana Reyes' })
    .returning('id');
  return String(row?.id);
}

function generatedKey(): string {
  const id = randomUUID();
  return `documents/${id.slice(0, 2)}/${id}.jpg`;
}

async function insertDocument(
  studentId: string,
  applicationId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const [row] = await testKnex('student_documents')
    .insert({
      student_id: studentId,
      application_id: applicationId,
      document_type: 'photo',
      storage_key: generatedKey(),
      mime_type: 'image/jpeg',
      size_bytes: 1024,
      sha256: 'a'.repeat(64),
      width_px: 200,
      height_px: 260,
      ...overrides,
    })
    .returning('id');
  return String(row?.id);
}

describe('the migrated schema is really there', () => {
  it('records every migration as applied', async () => {
    const rows = await testKnex('knex_migrations').select('name', 'batch').orderBy('id');

    expect(rows.map((row) => row.name)).toEqual([
      '20261031000001_baseline.ts',
      '20261031000002_identity.ts',
      '20261031000003_applications.ts',
      '20261105000001_status_history.ts',
      '20261105000002_history_deletion_restricted.ts',
    ]);
    expect(rows.every((row) => Number(row.batch) >= 1)).toBe(true);
  });

  it("holds each foreign key to the delete rule the schema's story says", async () => {
    // Read from the catalogue, not from the files: the pair of history migrations tells one
    // story as written (a cascade) and another as it stands (a restrict), and only the live
    // rule is what a DELETE has to reckon with.
    const rows = await testKnex.raw(`
      select tc.table_name || '.' || kcu.column_name as column_name, rc.delete_rule
      from information_schema.referential_constraints rc
      join information_schema.table_constraints tc on tc.constraint_name = rc.constraint_name
      join information_schema.key_column_usage kcu on kcu.constraint_name = rc.constraint_name
      where tc.table_schema = 'public'
      order by column_name
    `);

    const rules = Object.fromEntries(
      rows.rows.map((row: { column_name: string; delete_rule: string }) => [
        row.column_name,
        row.delete_rule,
      ]),
    );

    expect(rules).toMatchObject({
      // The audit record outlives the row it describes.
      'application_status_history.application_id': 'RESTRICT',
      // Deciding that a student may not be erased along with their decisions.
      'id_applications.student_id': 'RESTRICT',
      // The student's own files go with the student; names go but rows stay.
      'student_documents.application_id': 'CASCADE',
      'application_status_history.changed_by': 'SET NULL',
      'id_applications.reviewed_by': 'SET NULL',
    });
  });

  it('has every table the ERD names', async () => {
    const rows = await testKnex.raw(`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_name <> 'knex_migrations'
        and table_name <> 'knex_migrations_lock'
      order by table_name
    `);

    expect(rows.rows.map((row: { table_name: string }) => row.table_name)).toEqual([
      'application_status_history',
      'id_applications',
      'refresh_tokens',
      'student_accounts',
      'student_documents',
      'students',
      'users',
    ]);
  });

  it('kept the live-session index predicate immutable enough to build', async () => {
    // The 42P17 regression: `expires_at > now()` is STABLE and cannot appear in an index.
    const rows = await testKnex.raw(`
      select indexdef from pg_indexes
      where schemaname = 'public' and indexname = 'refresh_tokens_live_idx'
    `);
    const definition = String(rows.rows[0]?.indexdef ?? '');

    expect(definition).toContain('WHERE (revoked_at IS NULL)');
    expect(definition).not.toContain('now()');
  });

  it('builds the one-current-document rule as a partial unique index', async () => {
    const rows = await testKnex.raw(`
      select indexdef from pg_indexes
      where schemaname = 'public' and indexname = 'student_documents_one_current_per_application'
    `);

    expect(String(rows.rows[0]?.indexdef)).toContain('WHERE is_current');
  });

  it('keeps the documents-required trigger attached to the application table', async () => {
    const rows = await testKnex.raw(`
      select tgname from pg_trigger
      where tgrelid = 'id_applications'::regclass and not tgisinternal
    `);
    const names = rows.rows.map((row: { tgname: string }) => row.tgname);

    expect(names).toContain('id_applications_require_documents_on_write');
    expect(names).toContain('id_applications_set_updated_at');
  });
});

describe('rules only the database can enforce', () => {
  it('refuses a second current photo for one application, but keeps the history', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);

    await insertDocument(studentId, applicationId);

    // 23505 unique_violation, from the partial index rather than a constraint name.
    await expectErrorCode('23505', () => insertDocument(studentId, applicationId));

    // The superseded version is what makes this index partial: the same pair is fine when
    // the older row is no longer current.
    const replaced = await insertDocument(studentId, applicationId, {
      is_current: false,
      replaced_at: new Date(),
      version: 1,
    });
    expect(replaced).toMatch(/[0-9a-f-]{36}/);

    const current = await testKnex('student_documents')
      .where({ application_id: applicationId, document_type: 'photo', is_current: true })
      .count('* as count')
      .first<{ count: string }>();
    expect(Number(current?.count)).toBe(1);
  });

  it('will not let an application leave draft without both documents', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);

    // The trigger raises with ERRCODE check_violation, so it reports the same 23514 a named
    // CHECK would - which is the point: the rule lives in the schema, not in the service.
    await expectErrorCode('23514', () =>
      testKnex('id_applications').update({ status: 'submitted' }).where({ id: applicationId }),
    );

    await insertDocument(studentId, applicationId, { document_type: 'photo' });
    await expectErrorCode('23514', () =>
      testKnex('id_applications').update({ status: 'submitted' }).where({ id: applicationId }),
    );

    await insertDocument(studentId, applicationId, {
      document_type: 'signature',
      mime_type: 'image/png',
      storage_key: generatedKey().replace('.jpg', '.png'),
    });
    await testKnex('id_applications')
      .update({ status: 'submitted', submitted_at: testKnex.fn.now() })
      .where({ id: applicationId });

    const row = await testKnex('id_applications').where({ id: applicationId }).first();
    expect(row?.status).toBe('submitted');
  });

  it('pairs is_current with replaced_at instead of letting them disagree', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);

    await expectErrorCode('23514', () =>
      insertDocument(studentId, applicationId, { replaced_at: new Date() }),
    );
    await expectErrorCode('23514', () =>
      insertDocument(studentId, applicationId, { is_current: false }),
    );
  });

  it('rejects a storage key that is not the generated shape', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);

    for (const key of [
      'documents/../../etc/passwd.jpg',
      '../../frontend/public/face.png',
      'documents/zz/550e8400-e29b-41d4-a716-446655440000.jpeg',
      'https://bucket.example.com/documents/a/b.jpg',
    ]) {
      await expectErrorCode('23514', () =>
        insertDocument(studentId, applicationId, { storage_key: key }),
      );
    }

    // And accepts the one the provider actually produces.
    await insertDocument(studentId, applicationId, { storage_key: generatedKey() });
  });

  it('accepts only the status and type vocabularies the shared enums define', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);

    // Both current documents first: with them missing, the before-update trigger would raise
    // its own check_violation and the test would prove nothing about the vocabulary CHECKs.
    await insertDocument(studentId, applicationId, { document_type: 'photo' });
    await insertDocument(studentId, applicationId, {
      document_type: 'signature',
      mime_type: 'image/png',
      storage_key: generatedKey().replace('.jpg', '.png'),
    });

    // 'printed' is a word a later phase might reach for; it is not in the list, so the table
    // says no even though the API would have accepted the string. `submitted_at` comes along
    // in the same statement so the only rule that can fail is the vocabulary CHECK.
    await expectErrorCode('23514', () =>
      testKnex('id_applications')
        .update({ status: 'printed', submitted_at: testKnex.fn.now() })
        .where({ id: applicationId }),
    );
    await expectErrorCode('23514', () =>
      testKnex('id_applications').update({ type: 'duplicate' }).where({ id: applicationId }),
    );

    const legal = await testKnex('id_applications')
      .update({ status: 'under_review', submitted_at: testKnex.fn.now() })
      .where({ id: applicationId })
      .returning('status');
    expect(legal[0]?.status).toBe('under_review');
  });

  it('holds a readable application number generated by the sequence', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);
    const row = await testKnex('id_applications').where({ id: applicationId }).first();

    // RESTART IDENTITY in the harness ran, so this test is the first application of its run.
    expect(row?.application_number).toMatch(/^APP-[0-9]{4}-000001$/);

    await expectErrorCode('23514', () =>
      testKnex('id_applications')
        .update({ application_number: 'APP-26-1' })
        .where({ id: applicationId }),
    );
  });

  it('keeps a soft-deleted email reserved', async () => {
    const email = 'taken@rh-sti.edu.ph';
    const hash = 'x'.repeat(40);

    await testKnex('users').insert({
      email,
      password_hash: hash,
      role: 'student',
      full_name: 'Old Account',
      deleted_at: new Date(),
    });

    await expectErrorCode('23505', () =>
      testKnex('users').insert({
        email,
        password_hash: hash,
        role: 'student',
        full_name: 'New Account',
      }),
    );
  });

  it('refuses a student number the roster format does not allow', async () => {
    await expectErrorCode('23514', () =>
      testKnex('students').insert({
        student_number: '26-1',
        first_name: 'No',
        last_name: 'Format',
      }),
    );
  });

  it('stamps updated_at from the trigger, not the application', async () => {
    const [inserted] = await testKnex('students')
      .insert({ student_number: '2026-00010', first_name: 'Old', last_name: 'Stamp' })
      .returning('id');
    const id = String(inserted?.id);

    const before = await testKnex('students').where({ id }).first<{ updated_at: Date }>();
    await testKnex.raw('select pg_sleep(0.05)');
    await testKnex('students').update({ course: 'BSCS' }).where({ id });
    const after = await testKnex('students').where({ id }).first<{ updated_at: Date }>();

    // Nothing in the UPDATE touched `updated_at`; only the shared plpgsql trigger can have
    // moved it. Read as Dates, not via String(Date), which silently drops the milliseconds.
    expect(after?.updated_at.getTime()).toBeGreaterThan(before!.updated_at.getTime());
  });
});

describe('the API and the schema agree', () => {
  it('numbers an application through the API exactly the way the column default does', async () => {
    const student = await registerStudent(app, { seed: 991 });
    const draft = await openDraftThroughApi(student.token, student.email);

    const row = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(row?.application_number).toBe(draft.applicationNumber);
    expect(row?.status).toBe('draft');
    expect(row?.submitted_at).toBeNull();

    // The snapshot came from the students row, not from anything the request could type.
    const studentRow = await testKnex('students').where({ id: student.studentId }).first();
    expect(row?.full_name).toBe(`${studentRow?.first_name} ${studentRow?.last_name}`);
  });
});

async function openDraftThroughApi(token: string, schoolEmail: string) {
  const response = await request(app)
    .post(`${API}/applications`)
    .set('Authorization', `Bearer ${token}`)
    .send({ ...COMPLETE_INFORMATION, schoolEmail });

  if (response.status !== 200) {
    throw new Error(`Draft creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body.application as { id: string; applicationNumber: string };
}
