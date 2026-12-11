import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  MAX_PRINCIPAL_NAME_CHARACTERS,
  MAX_SIGNATURE_STROKES,
  MAX_STAMP_ROWS,
} from '@rh-sti/shared';

import { sqlErrorCode, testKnex } from './support/db.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  verifyStudent,
} from './support/live-app.js';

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

/** A card on that application, straight to the table - see the header for why not through the API. */
async function insertCard(
  studentId: string,
  applicationId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const [row] = await testKnex('id_records')
    .insert({
      id_number: '2026-00009',
      student_id: studentId,
      application_id: applicationId,
      ...overrides,
    })
    .returning('id');
  return String(row?.id);
}

/** An administrator row, with only what the identity table insists on. */
async function insertAdmin(email: string): Promise<string> {
  const [row] = await testKnex('users')
    .insert({ email, password_hash: 'x'.repeat(40), role: 'admin', full_name: 'Office Staff' })
    .returning('id');
  return String(row?.id);
}

/**
 * A card in the state a release produces, built from the legal halves: on the shelf, then handed
 * over with a timestamp, a capacity and a name. Every case below starts here and mutates one part.
 */
async function insertReleasedCard(): Promise<{ cardId: string; adminId: string }> {
  const studentId = await insertStudent();
  const applicationId = await insertApplication(studentId);
  const adminId = await insertAdmin('releasing-officer@rh-sti.edu.ph');
  const cardId = await insertCard(studentId, applicationId, { status: 'ready_for_release' });

  await testKnex('id_records')
    .update({
      status: 'released',
      released_at: new Date(),
      released_by: adminId,
      released_by_role: 'admin',
    })
    .where({ id: cardId });

  return { cardId, adminId };
}

/**
 * A card the office handed over and then stopped, built the way 6C's transaction builds it: the
 * hand-over first, then the withdrawal on top of it. Both records are on the row, which is the whole
 * point of the two CHECKs agreeing with each other, and every case below mutates one part of it.
 */
async function insertWithdrawnCard(): Promise<{
  cardId: string;
  adminId: string;
  releasedAt: Date;
}> {
  const { cardId, adminId } = await insertReleasedCard();
  const before = await testKnex('id_records').where({ id: cardId }).first<{ released_at: Date }>();
  if (!before) throw new Error('The released card the withdrawal is built on is not there.');

  await testKnex('id_records')
    .update({
      status: 'deactivated',
      deactivated_at: new Date(),
      deactivated_by: adminId,
      deactivated_by_role: 'admin',
    })
    .where({ id: cardId });

  return { cardId, adminId, releasedAt: before.released_at };
}

/** The same refusal read by rule, for a row that two CHECKs could have stopped. */
async function expectConstraint(name: string, action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    const constraint = (error as { constraint?: unknown }).constraint;
    expect(constraint, `expected ${name}, got: ${String((error as Error).message)}`).toBe(name);
    expect(sqlErrorCode(error)).toBe('23514');
    return;
  }
  throw new Error(`Expected ${name} to reject this row; the statement succeeded.`);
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
      '20261107000001_id_records.ts',
      '20261107000002_replacement_requests.ts',
      '20261108000001_cancelled_status.ts',
      '20261108000002_never_submitted_statuses.ts',
      '20261109000001_id_records_updated_at.ts',
      '20261110000001_id_print_events.ts',
      '20261111000001_id_records_release_columns.ts',
      '20261111000002_id_records_deactivation_columns.ts',
      '20261112000001_rfid_cards.ts',
      '20261112000002_rfid_assignments.ts',
      '20261114000001_student_emergency_contact.ts',
      '20261114000002_account_deletions.ts',
      '20261120000001_student_profile_photo.ts',
      '20261121000001_programme_on_application.ts',
      '20261121000002_request_deletion.ts',
      '20261122000001_id_records_card_framing.ts',
      '20261122000002_section_on_application.ts',
      '20261122000003_id_records_card_back.ts',
      '20261123000001_card_back_defaults.ts',
      '20261123000002_card_back_oic_cell.ts',
      '20261123000003_card_back_oic_cells.ts',
      '20261123000004_affidavit_of_loss.ts',
      '20261123000005_application_source.ts',
      '20261123000006_rfid_visitor_pass.ts',
      '20261123000007_rfid_card_disabled.ts',
      '20261124000001_rfid_card_reinstatement.ts',
      '20261124000002_admin_totp_binding.ts',
      '20261124000003_id_records_lrn.ts',
      '20261126000001_campus_monitoring.ts',
      '20261127000001_visitor_pass_states.ts',
      '20261129000001_visitor_presented_id.ts',
      '20261130000001_record_erasure.ts',
      '20261210000001_campus_device_heartbeat.ts',
    ]);
    expect(rows.every((row) => Number(row.batch) >= 1)).toBe(true);
  });

  it('holds the programme an application states as columns of its own', async () => {
    // The rename is the one change in this schema that moves a fact between tables rather than adding
    // one, so it is pinned from the catalogue both ways: the application answers grade, section, track
    // and cluster, and the roster's `course` / `year_level` are the only place the old pair still lives.
    const columns = await testKnex.raw(`
      select table_name, column_name
      from information_schema.columns
      where table_schema = 'public'
        and table_name in ('id_applications', 'students')
        and column_name in ('course', 'year_level', 'grade', 'section', 'track', 'cluster')
      order by table_name, column_name
    `);

    expect(columns.rows).toEqual([
      { table_name: 'id_applications', column_name: 'cluster' },
      { table_name: 'id_applications', column_name: 'grade' },
      { table_name: 'id_applications', column_name: 'section' },
      { table_name: 'id_applications', column_name: 'track' },
      { table_name: 'students', column_name: 'course' },
      { table_name: 'students', column_name: 'year_level' },
    ]);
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
      // A card that has been through the printer is not deletable; the person who fed it is.
      'id_print_events.id_record_id': 'RESTRICT',
      'id_print_events.performed_by': 'SET NULL',
      // The hand-over keeps its timestamp and its capacity when the office loses the person.
      'id_records.released_by': 'SET NULL',
      // And the same is true of the withdrawal, for the same reason: a former employee's closed
      // cards must not become the thing that blocks deleting their account.
      'id_records.deactivated_by': 'SET NULL',
      // The delete rule is the same again, and this is the one column where the CHECKs overrule it:
      // an account may not be left with a verdict nobody signed.
      'student_accounts.verified_by': 'SET NULL',
      // A gate passage outlives the roster row: the person is the answer to "who", and the event is the
      // answer to "at 07:42 the entrance reader saw this card", which stays true after a deletion.
      'campus_events.student_id': 'SET NULL',
      'campus_events.visitor_id': 'SET NULL',
      // The book keeps a closed pass even when the office loses the person who closed it, which is the
      // same reason the issue is attributed the way it is.
      'visitors.issued_by': 'SET NULL',
      'visitors.closed_by': 'SET NULL',
      // The hand-back of the document is attributed the same way the visit was closed: the fact that
      // the ID went back survives the person who wrote it, which is why the pairing CHECK reads the
      // role snapshot rather than this column.
      'visitors.id_returned_by': 'SET NULL',
      // The plastic is the subject of the tap, and the register never loses a card it has issued.
      'campus_events.card_id': 'RESTRICT',
      // A door with a log is not a door the office can drop out from under its own history.
      'campus_events.device_id': 'RESTRICT',
      // The one campus reference that is a CASCADE, and the only delete rule here that is not about
      // preserving a fact: the beat row says something only about a door that still exists.
      'campus_device_heartbeats.device_id': 'CASCADE',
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
      'account_deletions',
      'application_status_history',
      'campus_device_heartbeats',
      'campus_devices',
      'campus_events',
      'card_back_defaults',
      'id_applications',
      'id_print_events',
      'id_records',
      'refresh_tokens',
      'replacement_requests',
      'rfid_assignments',
      'rfid_cards',
      'student_accounts',
      'student_documents',
      'students',
      'users',
      'visitors',
    ]);
  });

  it("holds each RFID foreign key to the delete rule the register's story says", async () => {
    // Scoped to the two RFID tables and compared with `toEqual`, where the catalogue check above
    // uses `toMatchObject`. The difference is the point: those eight rows are the whole set, so a
    // ninth foreign key - the kind a later widening migration adds without touching this file -
    // fails here instead of passing unnoticed inside a subset match.
    const rows = await testKnex.raw(`
      select kcu.table_name || '.' || kcu.column_name as column_name,
             ccu.table_name || '.' || ccu.column_name as referenced_column,
             rc.delete_rule
      from information_schema.referential_constraints rc
      join information_schema.table_constraints tc
        on tc.constraint_schema = rc.constraint_schema and tc.constraint_name = rc.constraint_name
      join information_schema.key_column_usage kcu
        on kcu.constraint_schema = rc.constraint_schema and kcu.constraint_name = rc.constraint_name
      join information_schema.constraint_column_usage ccu
        on ccu.constraint_schema = rc.constraint_schema and ccu.constraint_name = rc.constraint_name
      where tc.table_schema = 'public'
        and kcu.table_name in ('rfid_cards', 'rfid_assignments')
      order by column_name
    `);

    expect(rows.rows).toHaveLength(8);

    // Five SET NULL: the person behind an act may leave, and their departure is not a reason to
    // lose the act. Three RESTRICT: a card, a person and a chain link are evidence that other rows
    // are written in terms of, and cannot be removed from under them. The list is ordered by the
    // concatenated name, which is why `retired_by` sits before `rfid_card_id`.
    expect(rows.rows).toEqual([
      {
        column_name: 'rfid_assignments.assigned_by',
        referenced_column: 'users.id',
        delete_rule: 'SET NULL',
      },
      {
        column_name: 'rfid_assignments.lost_by',
        referenced_column: 'users.id',
        delete_rule: 'SET NULL',
      },
      {
        column_name: 'rfid_assignments.replacement_of_assignment_id',
        referenced_column: 'rfid_assignments.id',
        delete_rule: 'RESTRICT',
      },
      {
        column_name: 'rfid_assignments.retired_by',
        referenced_column: 'users.id',
        delete_rule: 'SET NULL',
      },
      {
        column_name: 'rfid_assignments.rfid_card_id',
        referenced_column: 'rfid_cards.id',
        delete_rule: 'RESTRICT',
      },
      {
        column_name: 'rfid_assignments.student_id',
        referenced_column: 'students.id',
        delete_rule: 'RESTRICT',
      },
      {
        column_name: 'rfid_cards.registered_by',
        referenced_column: 'users.id',
        delete_rule: 'SET NULL',
      },
      {
        column_name: 'rfid_cards.retired_by',
        referenced_column: 'users.id',
        delete_rule: 'SET NULL',
      },
    ]);
  });

  it('keeps the RFID register empty in this database, on every run', async () => {
    // `rh_sti_id_rfid_test` is the only project that commits a card or an assignment, and it does
    // so on purpose: its two TRUNCATE guards refuse to let committed evidence be reset, which is
    // the behaviour under test there and an unusable suite if it happened here. This suite
    // truncates the schema before every test, so a row that reaches this assertion came from
    // somewhere other than the test asserting about it - and `0` is the only honest answer.
    const rows = await testKnex.raw(`
      select (select count(*)::int from rfid_cards) as cards,
             (select count(*)::int from rfid_assignments) as assignments
    `);

    expect(rows.rows).toEqual([{ cards: 0, assignments: 0 }]);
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

  it('builds the one-open-pass-per-card rule as a partial unique index', async () => {
    // The predicate is the whole point, and it is the second time this schema had to learn it: the book
    // may hold any number of visits on one card, but not two that are still open.
    const rows = await testKnex.raw(`
      select indexdef from pg_indexes
      where schemaname = 'public' and indexname = 'visitors_one_active_per_card'
    `);
    const definition = String(rows.rows[0]?.indexdef ?? '');

    expect(definition).toContain('CREATE UNIQUE INDEX');
    expect(definition).toContain('(rfid_card_id)');
    expect(definition).toContain("WHERE (status = 'active'::text)");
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

  it('refuses a card asserted released with no time, no capacity, or neither', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);

    // The bare assertion, in both directions of writing it.
    await expectErrorCode('23514', () =>
      insertCard(studentId, applicationId, { status: 'released' }),
    );
    await expectErrorCode('23514', () =>
      insertCard(studentId, applicationId, { status: 'ready_for_release' }).then((cardId) =>
        testKnex('id_records').update({ status: 'released' }).where({ id: cardId }),
      ),
    );

    // The case a plain `released_by_role = 'admin'` would have let through: a CHECK is satisfied by
    // anything that is not FALSE, and `NULL = 'admin'` is NULL. With the missing-operator form the
    // first branch would be NULL, the two status IN-lists FALSE, and PostgreSQL would accept a card
    // released by nobody in no capacity at all - the exact row this rule exists to refuse.
    await expectErrorCode('23514', () =>
      insertCard(studentId, applicationId, { status: 'released', released_at: new Date() }),
    );
    await expectErrorCode('23514', () =>
      insertCard(studentId, applicationId, { status: 'released', released_by_role: 'admin' }),
    );
  });

  it("refuses a hand-over record on a card that never left the office's shelf", async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);

    for (const status of ['pending_print', 'printed', 'ready_for_release']) {
      await expectErrorCode('23514', () =>
        insertCard(studentId, applicationId, {
          status,
          released_at: new Date(),
          released_by_role: 'admin',
        }),
      );
    }

    // And a name without a timestamp is the same claim in the other half of the row. The id is a
    // real user, so the only rule that can fail is the CHECK and not the foreign key.
    const adminId = await insertAdmin('shelf-auditor@rh-sti.edu.ph');
    await expectErrorCode('23514', () =>
      insertCard(studentId, applicationId, { status: 'printed', released_by: adminId }),
    );
  });

  it('refuses a release made in a capacity that is not the office', async () => {
    const { cardId } = await insertReleasedCard();

    await expectErrorCode('23514', () =>
      testKnex('id_records').update({ released_by_role: 'student' }).where({ id: cardId }),
    );
    // Clearing the capacity from a card that was released is the NULL case again, arrived at from
    // the other end: the row already satisfies the rule, so only a null-safe comparison keeps it so.
    await expectErrorCode('23514', () =>
      testKnex('id_records').update({ released_by_role: null }).where({ id: cardId }),
    );
  });

  it('accepts the released card whose administrator cannot be named', async () => {
    const { cardId } = await insertReleasedCard();

    const row = await testKnex('id_records')
      .update({ released_by: null })
      .where({ id: cardId })
      .returning<{ status: string; released_at: Date | null; released_by_role: string | null }[]>([
        'status',
        'released_at',
        'released_by',
        'released_by_role',
      ]);

    // The requirement's point: `released_by` is the column that may go missing, and the two that
    // carry the claim may not.
    expect(row[0]).toMatchObject({
      status: 'released',
      released_by_role: 'admin',
      released_at: expect.any(Date),
    });
  });

  it('keeps a closed card whole: the record, or nothing', async () => {
    const { cardId } = await insertReleasedCard();

    // A replacement begins by superseding a released card, and the hand-over that made it eligible
    // has to survive that move. This is the write Phase 5B's issuance performs.
    const closed = await testKnex('id_records')
      .update({ status: 'replaced' })
      .where({ id: cardId })
      .returning<{ status: string; released_at: Date | null }[]>(['status', 'released_at']);
    expect(closed[0]).toMatchObject({ status: 'replaced' });
    expect(closed[0]?.released_at).toBeInstanceOf(Date);

    // Half a record on a closed card is the same lie as a whole invented one.
    await expectErrorCode('23514', () =>
      testKnex('id_records').update({ released_at: null }).where({ id: cardId }),
    );

    // Which is also what every card that predates the release columns looks like, so the exemption
    // and the rule agree instead of overlapping.
    await testKnex('id_records')
      .update({ released_at: null, released_by: null, released_by_role: null })
      .where({ id: cardId });

    // The second closed status stays in this case for a different reason: 6C's rule grants no
    // exemption to a card the office says it stopped, so `deactivated` arrives carrying the moment and
    // the capacity it demands, while the hand-over record beside it is still the empty one above.
    const legacy = await testKnex('id_records')
      .update({
        status: 'deactivated',
        deactivated_at: new Date(),
        deactivated_by_role: 'admin',
      })
      .where({ id: cardId })
      .returning<{ status: string; released_at: Date | null }[]>(['status', 'released_at']);
    expect(legacy[0]).toMatchObject({ status: 'deactivated', released_at: null });
  });

  it('drops the name and keeps the record when the administrator goes', async () => {
    const { cardId, adminId } = await insertReleasedCard();

    const before = await testKnex('id_records')
      .where({ id: cardId })
      .first<{ updated_at: Date; released_at: Date }>();

    await testKnex('users').delete().where({ id: adminId });

    const after = await testKnex('id_records').where({ id: cardId }).first<{
      released_by: string | null;
      released_by_role: string | null;
      released_at: Date;
      updated_at: Date;
    }>();

    expect(after?.released_by).toBeNull();
    expect(after?.released_by_role).toBe('admin');
    expect(after?.released_at.getTime()).toBe(before?.released_at.getTime());

    // `ON DELETE SET NULL` is an UPDATE, so the card's own trigger stamps it. Measured rather than
    // assumed, because the header's claim about attribution outliving the timestamp depends on it:
    // `updated_at` is not a record of a status change, and never was.
    expect(after?.updated_at.getTime()).toBeGreaterThan(before!.updated_at.getTime());
  });

  it('holds the release rule enforced against every row, exempting none that has no excuse', async () => {
    const { rows } = await testKnex.raw(`
      select c.convalidated,
             pg_get_constraintdef(c.oid) as definition,
             d.description as comment,
             (select count(*)::int from id_records
               where status = 'released' and released_at is null) as undocumented
      from pg_constraint c
      left join pg_description d on d.objoid = c.oid and d.objsubid = 0
      where c.conrelid = 'id_records'::regclass
        and c.conname = 'id_records_release_metadata_coherent'
    `);
    const constraint = rows[0] as {
      convalidated: boolean;
      definition: string;
      comment: string | null;
      undocumented: number;
    };

    // NULL-safe in the catalogue as well as in the file: PostgreSQL normalises the operator, and a
    // future edit that swaps it back for `=` lands here first.
    expect(constraint.definition).toContain('IS DISTINCT FROM');

    // The harness truncates before every test, so a database that says otherwise about its own rows
    // has an open exemption from the migration - which the stored comment is required to name.
    expect(constraint.undocumented).toBe(0);
    expect(
      constraint.convalidated,
      `release rule not validated; the migration stored: ${String(constraint.comment)}`,
    ).toBe(true);
  });

  it('refuses a card asserted withdrawn with no time, no capacity, or neither', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);

    // The bare assertion, in both directions of writing it: `deactivated` was in the vocabulary long
    // before anything could claim it, and the row that says the office stopped a card has to say when
    // and in whose capacity as well.
    await expectConstraint('id_records_deactivation_metadata_coherent', () =>
      insertCard(studentId, applicationId, { status: 'deactivated' }),
    );
    await expectConstraint('id_records_deactivation_metadata_coherent', () =>
      insertCard(studentId, applicationId, { status: 'ready_for_release' }).then((cardId) =>
        testKnex('id_records').update({ status: 'deactivated' }).where({ id: cardId }),
      ),
    );

    // The case a plain `deactivated_by_role = 'admin'` would have let through, and the reason the
    // migration spells the comparison out: a CHECK is satisfied by anything that is not FALSE, so with
    // the operator alone a card stopped by nobody in no capacity would be NULL for the first branch and
    // FALSE for the other two - accepted.
    await expectErrorCode('23514', () =>
      insertCard(studentId, applicationId, { status: 'deactivated', deactivated_at: new Date() }),
    );
    await expectErrorCode('23514', () =>
      insertCard(studentId, applicationId, { status: 'deactivated', deactivated_by_role: 'admin' }),
    );
  });

  it('refuses a withdrawal record on a card the office never stopped', async () => {
    const studentId = await insertStudent();
    const applicationId = await insertApplication(studentId);
    const adminId = await insertAdmin('withdrawal-auditor@rh-sti.edu.ph');

    // All four of the statuses that hold a student's one live card, not three: unlike the release rule,
    // this one has to refuse `released` too, because a card in the student's hands has not been
    // withdrawn yet. `ID_RECORD_LIVE_STATUSES` is the same four, which is how a withdrawal frees the
    // slot without the index being touched.
    for (const status of ['pending_print', 'printed', 'ready_for_release', 'released']) {
      await expectErrorCode('23514', () =>
        insertCard(studentId, applicationId, {
          status,
          deactivated_at: new Date(),
          deactivated_by_role: 'admin',
        }),
      );
    }

    // And a name without a moment is the same claim in the other half of the row. The id is a real
    // user, so the only rule that can fail is the CHECK and not the foreign key.
    await expectErrorCode('23514', () =>
      insertCard(studentId, applicationId, { status: 'printed', deactivated_by: adminId }),
    );

    // The branch that is stricter than the release rule's, named rather than counted because two CHECKs
    // read this row: `replaced` was reached by an issuance that refused every status but `released`, so
    // a superseded card was never withdrawn, and a withdrawal record beside it describes an act that
    // cannot have happened. `id_records_release_metadata_coherent` grants the same card its hand-over
    // because that one really did occur.
    await expectConstraint('id_records_deactivation_metadata_coherent', () =>
      insertCard(studentId, applicationId, {
        status: 'replaced',
        deactivated_at: new Date(),
        deactivated_by_role: 'admin',
      }),
    );
  });

  it('refuses a withdrawal made in a capacity that is not the office', async () => {
    const { cardId } = await insertWithdrawnCard();

    await expectErrorCode('23514', () =>
      testKnex('id_records').update({ deactivated_by_role: 'student' }).where({ id: cardId }),
    );
    // The NULL case from the other end: the row already satisfies the rule, so only a null-safe
    // comparison keeps it satisfying it.
    await expectErrorCode('23514', () =>
      testKnex('id_records').update({ deactivated_by_role: null }).where({ id: cardId }),
    );
  });

  it('accepts the withdrawn card whose administrator cannot be named', async () => {
    const { cardId } = await insertWithdrawnCard();

    const row = await testKnex('id_records')
      .update({ deactivated_by: null })
      .where({ id: cardId })
      .returning<
        {
          status: string;
          deactivated_at: Date | null;
          deactivated_by: string | null;
          deactivated_by_role: string | null;
        }[]
      >(['status', 'deactivated_at', 'deactivated_by', 'deactivated_by_role']);

    // The requirement's point, the same one 6B made: the name is the column that may go missing, and
    // the two that carry the claim may not.
    expect(row[0]).toMatchObject({
      status: 'deactivated',
      deactivated_by: null,
      deactivated_by_role: 'admin',
      deactivated_at: expect.any(Date),
    });
  });

  it('keeps both records on a card that was handed over and then stopped', async () => {
    const { cardId, releasedAt } = await insertWithdrawnCard();

    const card = await testKnex('id_records').where({ id: cardId }).first<{
      status: string;
      released_at: Date;
      released_by_role: string;
      deactivated_at: Date;
      deactivated_by_role: string;
    }>();

    // Two acts, two records, one row. The office can say both that it gave the card away and that it
    // took it back, and neither sentence erases the other - which is why the withdrawal write omits the
    // release columns from its `UPDATE` instead of restating them.
    expect(card).toMatchObject({
      status: 'deactivated',
      released_by_role: 'admin',
      deactivated_by_role: 'admin',
    });
    expect(card?.released_at.getTime()).toBe(releasedAt.getTime());
    expect(card?.deactivated_at.getTime()).toBeGreaterThanOrEqual(releasedAt.getTime());

    // Half of either record is the same lie as a whole invented one, from either side.
    await expectConstraint('id_records_release_metadata_coherent', () =>
      testKnex('id_records').update({ released_at: null }).where({ id: cardId }),
    );
    await expectConstraint('id_records_deactivation_metadata_coherent', () =>
      testKnex('id_records').update({ deactivated_at: null }).where({ id: cardId }),
    );

    // And a card the office stopped cannot later be described as superseded: that would be two closings
    // of one card, which is the state 6C's tier-4 guard refuses at the API and this branch refuses in
    // the table.
    await expectConstraint('id_records_deactivation_metadata_coherent', () =>
      testKnex('id_records').update({ status: 'replaced' }).where({ id: cardId }),
    );
  });

  it('drops the withdrawal name and keeps the record when the administrator goes', async () => {
    const { cardId, adminId } = await insertWithdrawnCard();

    const before = await testKnex('id_records')
      .where({ id: cardId })
      .first<{ updated_at: Date; deactivated_at: Date; released_at: Date }>();
    if (!before) throw new Error('The withdrawn card is not there.');

    // One delete, two attributions: the person who handed the card over is the person who stopped it.
    await testKnex('users').delete().where({ id: adminId });

    const after = await testKnex('id_records').where({ id: cardId }).first<{
      released_by: string | null;
      released_by_role: string | null;
      deactivated_by: string | null;
      deactivated_by_role: string | null;
      deactivated_at: Date;
      updated_at: Date;
    }>();

    expect(after?.deactivated_by).toBeNull();
    expect(after?.deactivated_by_role).toBe('admin');
    expect(after?.released_by).toBeNull();
    expect(after?.released_by_role).toBe('admin');
    expect(after?.deactivated_at.getTime()).toBe(before.deactivated_at.getTime());

    // Still a row the schema accepts, which is the promise the snapshot column exists to keep: a former
    // employee's closed cards do not become undeletable, and they do not become unexplained. A restated
    // value forces PostgreSQL to re-check both CHECKs against the row the delete just rewrote.
    const restated = await testKnex('id_records')
      .update({ deactivated_by_role: 'admin' })
      .where({ id: cardId });
    expect(restated).toBe(1);

    // `ON DELETE SET NULL` is an UPDATE, so the card's own trigger stamps it - the same consequence the
    // release columns have, and the reason `updated_at` is not a record of a status change.
    expect(after?.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
  });

  it('refuses to delete the administrator a verified account rests on', async () => {
    // The account and the verdict are earned through the routes, not written by hand: registration
    // leaves a `pending` row and `PATCH /students/:id/account` is the only way the office says yes.
    const student = await registerStudent(app);
    const office = await seedAdmin(app);
    await verifyStudent(app, office.token, student.studentId);

    const before = await testKnex('student_accounts')
      .where({ student_id: student.studentId })
      .first<{ status: string; verified_by: string; verified_at: Date }>();
    expect(before).toMatchObject({ status: 'verified', verified_by: office.id });
    expect(before?.verified_at).toBeInstanceOf(Date);

    // `verified_by` is `ON DELETE SET NULL`, so the delete is allowed to reach the referencing row -
    // and the coherent CHECK refuses the anonymous verdict that leaves behind. The two rules disagree,
    // and the CHECK is the one that wins.
    await expectConstraint('student_accounts_verification_coherent', () =>
      testKnex('users').delete().where({ id: office.id }),
    );

    // Nothing moved: the verdict still names the same administrator and the same moment.
    const after = await testKnex('student_accounts')
      .where({ student_id: student.studentId })
      .first<{ status: string; verified_by: string; verified_at: Date }>();
    expect(after).toMatchObject({
      status: before!.status,
      verified_by: before!.verified_by,
      verified_at: before!.verified_at,
    });

    // And the office is still there to be named by it.
    const staff = await testKnex('users').where({ id: office.id }).select('id');
    expect(staff).toHaveLength(1);
  });

  it('holds the deactivation rule enforced against every row, exempting none that has no excuse', async () => {
    const { rows } = await testKnex.raw(`
      select c.convalidated,
             pg_get_constraintdef(c.oid) as definition,
             d.description as comment,
             (select count(*)::int from id_records
               where status = 'deactivated' and deactivated_at is null) as undocumented
      from pg_constraint c
      left join pg_description d on d.objoid = c.oid and d.objsubid = 0
      where c.conrelid = 'id_records'::regclass
        and c.conname = 'id_records_deactivation_metadata_coherent'
    `);
    const constraint = rows[0] as {
      convalidated: boolean;
      definition: string;
      comment: string | null;
      undocumented: number;
    };

    // NULL-safe in the catalogue as well as in the file: PostgreSQL normalises the operator, and a
    // future edit that swaps it back for `=` lands here first.
    expect(constraint.definition).toContain('IS DISTINCT FROM');

    // The harness truncates before every test, so a database that says otherwise about its own rows has
    // an open exemption from the migration - which the stored comment is required to name. `deactivated`
    // had no writer before 6C, so zero is the expected answer and the reason the constraint is validated
    // rather than left NOT VALID.
    expect(constraint.undocumented).toBe(0);
    expect(
      constraint.convalidated,
      `deactivation rule not validated; the migration stored: ${String(constraint.comment)}`,
    ).toBe(true);
    expect(constraint.comment, 'the constraint carries no comment').not.toBeNull();
  });

  describe('a card framing of the two pictures it prints', () => {
    const PHOTO = 'id_records_photo_framing_whole';
    const SIGNATURE = 'id_records_signature_framing_whole';

    /** A card nobody has framed yet - the six NULLs every row in the database starts life with. */
    async function cardToFrame(): Promise<string> {
      const studentId = await insertStudent();
      return insertCard(studentId, await insertApplication(studentId));
    }

    async function frame(cardId: string, patch: Record<string, unknown>): Promise<void> {
      await testKnex('id_records').update(patch).where({ id: cardId });
    }

    async function framedAs(cardId: string): Promise<Record<string, string | null>> {
      const row = await testKnex('id_records')
        .where({ id: cardId })
        .first<Record<string, unknown>>();
      if (!row) throw new Error(`No card ${cardId}.`);
      const columns = [
        'photo_zoom',
        'photo_offset_x',
        'photo_offset_y',
        'signature_zoom',
        'signature_offset_x',
        'signature_offset_y',
      ];
      return Object.fromEntries(columns.map((name) => [name, String(row[name] ?? null)]));
    }

    it('refuses half of a transform on the photograph, which is the state with no meaning', async () => {
      const cardId = await cardToFrame();
      const before = await framedAs(cardId);

      // A zoom with no pan is a picture the renderer would have to invent an axis for, and an
      // invented axis on a printed card is a face in the wrong place with nothing in the schema
      // saying so. Both spellings of "two of the three" are refused.
      await expectConstraint(PHOTO, () => frame(cardId, { photo_zoom: '2.00' }));
      await expectConstraint(PHOTO, () =>
        frame(cardId, { photo_zoom: '2.00', photo_offset_x: '0.10' }),
      );

      expect(await framedAs(cardId)).toEqual(before);
    });

    it('refuses a pan further than the slack the zoom bought', async () => {
      const cardId = await cardToFrame();

      // 1x is the sharp end: a picture that exactly fills its box has nowhere to go, so the smallest
      // step the desk's slider takes is already a bare corner on the plastic.
      await expectConstraint(PHOTO, () =>
        frame(cardId, {
          photo_zoom: '1.00',
          photo_offset_x: '0.01',
          photo_offset_y: '0.00',
        }),
      );
      // 2x buys half a box on each side, and the axis is refused on its own even though the other
      // half of the row is inside its bound.
      await expectConstraint(PHOTO, () =>
        frame(cardId, {
          photo_zoom: '2.00',
          photo_offset_x: '0.51',
          photo_offset_y: '0.00',
        }),
      );
      await expectConstraint(PHOTO, () =>
        frame(cardId, {
          photo_zoom: '2.00',
          photo_offset_x: '0.00',
          photo_offset_y: '-0.51',
        }),
      );

      expect(Object.values(await framedAs(cardId))).toEqual(Array(6).fill('null'));
    });

    it('takes the widest pan each zoom can print, to the decimal', async () => {
      const cardId = await cardToFrame();

      // The three stops that bound the feature: the smallest step above "no change", where half of
      // `z - 1` is a quarter of the step the slider takes and the stored value has to be rounded
      // *down* to be printable, and the two ends of the desk's range.
      for (const [zoom, pan] of [
        ['1.10', '0.05'],
        ['2.00', '0.50'],
        ['4.00', '1.50'],
      ] as const) {
        await frame(cardId, {
          photo_zoom: zoom,
          photo_offset_x: pan,
          photo_offset_y: `-${pan}`,
        });
        expect(await framedAs(cardId)).toMatchObject({
          photo_zoom: zoom,
          photo_offset_x: pan,
          photo_offset_y: `-${pan}`,
        });
      }

      // One step past the last of those is the refusal above, restated against a row this test just
      // proved it accepted - the bound is the bound, not an accident of an empty card.
      await expectConstraint(PHOTO, () =>
        frame(cardId, {
          photo_zoom: '4.00',
          photo_offset_x: '1.51',
          photo_offset_y: '0.00',
        }),
      );
      expect(await framedAs(cardId)).toMatchObject({
        photo_zoom: '4.00',
        photo_offset_x: '1.50',
      });
    });

    it('refuses a zoom outside what the slider reaches', async () => {
      const cardId = await cardToFrame();

      // Both ends, and inside the column's own precision - a `numeric(3,2)` would happily hold
      // 0.99 and 4.01, which is why the range is a rule and not a type.
      for (const zoom of ['0.99', '4.01', '9.99']) {
        await expectConstraint(PHOTO, () =>
          frame(cardId, { photo_zoom: zoom, photo_offset_x: '0.00', photo_offset_y: '0.00' }),
        );
      }
      expect(Object.values(await framedAs(cardId))).toEqual(Array(6).fill('null'));
    });

    it('bounds the signature by its strip, not by its zoom', async () => {
      const cardId = await cardToFrame();

      // The pair that separates the two CHECKs: a letterboxed signature has the margin already, so
      // half a strip at 1x is a thing the desk does and the photograph may not.
      await frame(cardId, {
        signature_zoom: '1.00',
        signature_offset_x: '0.50',
        signature_offset_y: '-0.50',
      });
      expect(await framedAs(cardId)).toMatchObject({
        signature_zoom: '1.00',
        signature_offset_x: '0.50',
        signature_offset_y: '-0.50',
      });

      await expectConstraint(SIGNATURE, () =>
        frame(cardId, {
          signature_zoom: '1.00',
          signature_offset_x: '0.51',
          signature_offset_y: '0.00',
        }),
      );
      // ...and a quarter of a box of pan is refused by the *photograph*'s rule at the same zoom, so
      // the two arms of the desk really are two rules.
      await expectConstraint(PHOTO, () =>
        frame(cardId, { photo_zoom: '1.00', photo_offset_x: '0.25', photo_offset_y: '0.00' }),
      );
      expect(await framedAs(cardId)).toMatchObject({
        signature_offset_x: '0.50',
        photo_offset_x: 'null',
      });
    });

    it('frames the two pictures without saying anything about the other', async () => {
      const cardId = await cardToFrame();

      await frame(cardId, {
        photo_zoom: '1.30',
        photo_offset_x: '0.15',
        photo_offset_y: '0.00',
      });
      expect(await framedAs(cardId)).toMatchObject({
        photo_zoom: '1.30',
        signature_zoom: 'null',
        signature_offset_x: 'null',
      });

      // The signature on top of it, and back out of one of them, which is what the desk's Reset does
      // to a single box: a whole transform goes NULL, and the row beside it keeps its numbers.
      await frame(cardId, {
        signature_zoom: '1.00',
        signature_offset_x: '0.10',
        signature_offset_y: '0.05',
      });
      await frame(cardId, {
        photo_zoom: null,
        photo_offset_x: null,
        photo_offset_y: null,
      });
      expect(await framedAs(cardId)).toEqual({
        photo_zoom: 'null',
        photo_offset_x: 'null',
        photo_offset_y: 'null',
        signature_zoom: '1.00',
        signature_offset_x: '0.10',
        signature_offset_y: '0.05',
      });
    });

    it('holds both framing rules enforced against every row, exempting none', async () => {
      const { rows } = await testKnex.raw(`
        select c.conname,
               c.convalidated,
               pg_get_constraintdef(c.oid) as definition,
               d.description as comment,
               (select count(*)::int from id_records
                 where (photo_zoom is null) <> (photo_offset_x is null)
                    or (photo_zoom is null) <> (photo_offset_y is null)
                    or (signature_zoom is null) <> (signature_offset_x is null)
                    or (signature_zoom is null) <> (signature_offset_y is null)) as half_framed
        from pg_constraint c
        left join pg_description d on d.objoid = c.oid and d.objsubid = 0
        where c.conrelid = 'id_records'::regclass
          and c.conname in ('${PHOTO}', '${SIGNATURE}')
        order by c.conname
      `);

      expect(rows.map((row: { conname: string }) => row.conname)).toEqual([PHOTO, SIGNATURE]);
      for (const constraint of rows as {
        convalidated: boolean;
        definition: string;
        comment: string | null;
        half_framed: number;
      }[]) {
        // The columns arrive as NULLs, so the validated install cost no table scan of exceptions and
        // there is nothing on this database - or the one with the released cards - for the rule to
        // blame. The `half_framed` count is measured, not assumed.
        expect(constraint.half_framed).toBe(0);
        expect(
          constraint.convalidated,
          `${constraint.definition.slice(0, 40)} not validated; comment: ${String(constraint.comment)}`,
        ).toBe(true);
        expect(
          constraint.comment,
          `${constraint.definition.slice(0, 40)} carries no comment`,
        ).not.toBeNull();
      }
    });
  });

  describe('the back of the card the office writes', () => {
    const NAME = 'id_records_principal_name_short';
    const SIGNATURE = 'id_records_principal_signature_shape';
    const STAMPS = 'id_records_stamp_rows_shape';

    /** A card nobody has signed, named or stamped - the state every card in the database is in. */
    async function cardToWrite(): Promise<string> {
      const studentId = await insertStudent();
      return insertCard(studentId, await insertApplication(studentId));
    }

    async function writeBack(cardId: string, patch: Record<string, unknown>): Promise<void> {
      await testKnex('id_records').update(patch).where({ id: cardId });
    }

    async function readBack(cardId: string): Promise<Record<string, unknown>> {
      const row = await testKnex('id_records')
        .where({ id: cardId })
        .first<Record<string, unknown>>();
      if (!row) throw new Error(`No card ${cardId}.`);

      return {
        principal_name: row.principal_name,
        principal_signature: row.principal_signature,
        stamp_rows: row.stamp_rows,
      };
    }

    /** `count` two-point strokes, in the shape the desk sends: an array of arrays of points. */
    function strokeList(count: number): string {
      return JSON.stringify(
        Array.from({ length: count }, (_, one) => [
          { x: 0, y: one / 1_000 },
          { x: 0.25, y: one / 1_000 },
        ]),
      );
    }

    const GRID_ROW = { schoolYear: '2026-2027', firstInitials: 'ADV', secondInitials: 'JRS' };

    it('starts as three absences, so no card already printed changes appearance', async () => {
      const cardId = await cardToWrite();

      // The migration adds NULLs rather than defaults, and this is the promise that buys: the row a
      // release produced last term still prints the school's standing back, unanswered.
      expect(await readBack(cardId)).toEqual({
        principal_name: null,
        principal_signature: null,
        stamp_rows: null,
      });
    });

    it('takes a name up to the length the desk allows, and refuses one that is only space', async () => {
      const cardId = await cardToWrite();
      const longest = 'A'.repeat(MAX_PRINCIPAL_NAME_CHARACTERS);

      await writeBack(cardId, { principal_name: longest });
      expect(await readBack(cardId)).toMatchObject({ principal_name: longest });

      await expectConstraint(NAME, () => writeBack(cardId, { principal_name: `${longest}B` }));
      // Blank is not a short name, it is an absence - and absence is spelled NULL on this column.
      await expectConstraint(NAME, () => writeBack(cardId, { principal_name: '' }));
      await expectConstraint(NAME, () => writeBack(cardId, { principal_name: '   ' }));
      expect(await readBack(cardId)).toMatchObject({ principal_name: longest });

      await writeBack(cardId, { principal_name: null });
      expect(await readBack(cardId)).toMatchObject({ principal_name: null });
    });

    it('holds the signature as a document and fails a non-array on the CHECK, not on a cast', async () => {
      const cardId = await cardToWrite();

      // Every jsonb write here is a JSON string, not a JS array: node-postgres sends an array
      // parameter as a PostgreSQL array literal, which is a different thing from the document the
      // column holds.
      await writeBack(cardId, { principal_signature: strokeList(3) });
      expect(await readBack(cardId)).toMatchObject({
        principal_signature: JSON.parse(strokeList(3)),
      });

      // The one the CASE exists for. `jsonb_array_length` of an object throws 22470, and `AND` does
      // not promise to evaluate the type test first - so an unguarded CHECK would answer this write
      // with an internal error instead of a refusal. 23514, with this constraint's name, is the proof
      // the ordered CASE is what is reading the length.
      await expectConstraint(SIGNATURE, () =>
        writeBack(cardId, { principal_signature: '{"a":1}' }),
      );
      await expectConstraint(SIGNATURE, () => writeBack(cardId, { principal_signature: '"ink"' }));

      // An unsigned card is NULL, not an empty sheet of nothing.
      await expectConstraint(SIGNATURE, () => writeBack(cardId, { principal_signature: '[]' }));
    });

    it('bounds the strokes by how many and how heavy, and by nothing else', async () => {
      const cardId = await cardToWrite();

      await writeBack(cardId, { principal_signature: strokeList(MAX_SIGNATURE_STROKES) });
      await expectConstraint(SIGNATURE, () =>
        writeBack(cardId, { principal_signature: strokeList(MAX_SIGNATURE_STROKES + 1) }),
      );

      // One stroke of five thousand points is under the count rule and over the byte rule, which is
      // why both are stated: the first bounds a signature, the second bounds a row.
      const heavy = JSON.stringify([
        Array.from({ length: 5_000 }, () => ({ x: 0.1234, y: 0.9876 })),
      ]);
      await expectConstraint(SIGNATURE, () => writeBack(cardId, { principal_signature: heavy }));

      // And what SQL deliberately does not read: a coordinate outside the pad. The request guard
      // (`isPrincipalSignature` and the route's schema) is the only thing between that and a card, so
      // this row is stored - the hole is documented in the migration, and pinned here.
      await writeBack(cardId, { principal_signature: '[[{"x":99,"y":-3},{"x":0,"y":0}]]' });
      expect(await readBack(cardId)).toMatchObject({
        principal_signature: [
          [
            { x: 99, y: -3 },
            { x: 0, y: 0 },
          ],
        ],
      });
    });

    it('holds a grid of rows, and no more of them than the card has room for', async () => {
      const cardId = await cardToWrite();

      await writeBack(cardId, { stamp_rows: JSON.stringify([GRID_ROW, GRID_ROW]) });
      expect(await readBack(cardId)).toMatchObject({ stamp_rows: [GRID_ROW, GRID_ROW] });

      await expectConstraint(STAMPS, () => writeBack(cardId, { stamp_rows: '{}' }));
      await expectConstraint(STAMPS, () => writeBack(cardId, { stamp_rows: '{"a":1}' }));
      await expectConstraint(STAMPS, () =>
        writeBack(cardId, {
          stamp_rows: JSON.stringify(Array.from({ length: MAX_STAMP_ROWS + 1 }, () => GRID_ROW)),
        }),
      );
      expect(await readBack(cardId)).toMatchObject({ stamp_rows: [GRID_ROW, GRID_ROW] });

      // Four rows of cell widths nobody typed is over the grid's ceiling, which is what keeps this
      // column a table rather than an essay. The per-cell limit belongs to the request guard.
      await expectConstraint(STAMPS, () =>
        writeBack(cardId, {
          stamp_rows: JSON.stringify(
            Array.from({ length: MAX_STAMP_ROWS }, () => ({
              ...GRID_ROW,
              schoolYear: 'x'.repeat(2_000),
            })),
          ),
        }),
      );
    });

    it('holds all three rules enforced against every row, exempting none', async () => {
      const { rows } = await testKnex.raw(`
        select c.conname,
               c.convalidated,
               d.description as comment,
               (select count(*)::int from id_records
                 where principal_name is not null
                   and (btrim(principal_name) = '' or char_length(principal_name) > ${String(MAX_PRINCIPAL_NAME_CHARACTERS)})) as bad_names
        from pg_constraint c
        left join pg_description d on d.objoid = c.oid and d.objsubid = 0
        where c.conrelid = 'id_records'::regclass
          and c.conname in ('${NAME}', '${SIGNATURE}', '${STAMPS}')
        order by c.conname
      `);

      expect(rows.map((row: { conname: string }) => row.conname)).toEqual([
        NAME,
        SIGNATURE,
        STAMPS,
      ]);
      for (const constraint of rows as {
        conname: string;
        convalidated: boolean;
        comment: string | null;
        bad_names: number;
      }[]) {
        // The columns arrive as NULLs and every rule begins by accepting NULL, so the install cost no
        // table of exceptions. The name count is measured on this database, not assumed.
        expect(constraint.bad_names).toBe(0);
        expect(
          constraint.convalidated,
          `${constraint.conname} not validated; comment: ${String(constraint.comment)}`,
        ).toBe(true);
        expect(constraint.comment, `${constraint.conname} carries no comment`).not.toBeNull();
      }
    });
  });
});

describe('the API and the schema agree', () => {
  it('numbers an application through the API exactly the way the column default does', async () => {
    const student = await registerStudent(app, { seed: 991 });
    const draft = await openDraftThroughApi(student.token);

    const row = await testKnex('id_applications').where({ id: draft.id }).first();
    expect(row?.application_number).toBe(draft.applicationNumber);
    expect(row?.status).toBe('draft');
    expect(row?.submitted_at).toBeNull();

    // The snapshot came from the students row, not from anything the request could type.
    const studentRow = await testKnex('students').where({ id: student.studentId }).first();
    expect(row?.full_name).toBe(`${studentRow?.first_name} ${studentRow?.last_name}`);
  });
});

async function openDraftThroughApi(token: string) {
  const response = await request(app)
    .post(`${API}/applications`)
    .set('Authorization', `Bearer ${token}`)
    .send(COMPLETE_INFORMATION);

  if (response.status !== 200) {
    throw new Error(`Draft creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body.application as { id: string; applicationNumber: string };
}
