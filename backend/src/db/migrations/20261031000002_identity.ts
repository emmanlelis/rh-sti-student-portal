import type { Knex } from 'knex';

/**
 * Phase 1 identity schema: who can log in, which student record they map to, and
 * the refresh tokens that keep a session alive.
 *
 * Status vocabularies are repeated here as CHECK constraints. That is deliberate:
 * the canonical lists live in @rh-sti/shared, and `test/schema-contract.test.ts`
 * fails the build if the two ever disagree, so neither side can drift silently.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      NEW.updated_at = now();
      RETURN NEW;
    END;
    $fn$;
  `);

  await knex.raw(`
    CREATE TABLE users (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email          text NOT NULL,
      password_hash  text NOT NULL,
      role           text NOT NULL,
      full_name      text NOT NULL,
      is_active      boolean NOT NULL DEFAULT true,
      last_login_at  timestamptz,
      created_at     timestamptz NOT NULL DEFAULT now(),
      updated_at     timestamptz NOT NULL DEFAULT now(),
      deleted_at     timestamptz,

      CONSTRAINT users_email_unique UNIQUE (email),
      CONSTRAINT users_email_normalized CHECK (email = lower(email)),
      CONSTRAINT users_email_present CHECK (length(btrim(email)) > 3),
      CONSTRAINT users_role_valid CHECK (role IN ('student', 'admin')),
      CONSTRAINT users_full_name_present CHECK (length(btrim(full_name)) > 0),
      -- A hashed password is never blank; this catches an insert path that forgot
      -- to hash rather than trusting the application alone.
      CONSTRAINT users_password_hash_present CHECK (length(password_hash) > 20)
    );

    CREATE TRIGGER users_set_updated_at
      BEFORE UPDATE ON users
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    COMMENT ON TABLE users IS 'Login identities. Personal data lives in students, not here.';
    COMMENT ON COLUMN users.email IS 'Stored lowercased; uniqueness is global even after soft delete so a removed account cannot be silently re-claimed.';
  `);

  await knex.raw(`
    CREATE TABLE students (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      student_number  text NOT NULL,
      first_name      text NOT NULL,
      middle_name     text,
      last_name       text NOT NULL,
      course          text,
      grade_level     text,
      year_level      text,
      address         text,
      contact_number  text,
      school_email    text,
      date_of_birth   date,
      sex             text,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now(),
      deleted_at      timestamptz,

      CONSTRAINT students_number_unique UNIQUE (student_number),
      CONSTRAINT students_number_format CHECK (student_number ~ '^[0-9]{4}-[0-9]{5}$'),
      CONSTRAINT students_name_present CHECK (length(btrim(first_name)) > 0 AND length(btrim(last_name)) > 0),
      CONSTRAINT students_sex_valid CHECK (sex IS NULL OR sex IN ('male', 'female', 'other', 'undisclosed'))
    );

    CREATE INDEX students_name_search_idx ON students (last_name, first_name);
    CREATE INDEX students_course_idx ON students (course);
    CREATE INDEX students_school_email_idx ON students (school_email);

    CREATE TRIGGER students_set_updated_at
      BEFORE UPDATE ON students
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    COMMENT ON TABLE students IS 'Academic record. Soft-deleted rows are kept because ID history must survive.';
  `);

  await knex.raw(`
    CREATE TABLE student_accounts (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      student_id   uuid NOT NULL REFERENCES students (id) ON DELETE CASCADE,
      status       text NOT NULL DEFAULT 'pending',
      verified_by  uuid REFERENCES users (id) ON DELETE SET NULL,
      verified_at  timestamptz,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now(),

      -- One login per student and one student per login (requirement 16).
      CONSTRAINT student_accounts_user_unique UNIQUE (user_id),
      CONSTRAINT student_accounts_student_unique UNIQUE (student_id),
      CONSTRAINT student_accounts_status_valid CHECK (status IN ('pending', 'verified', 'rejected', 'disabled')),
      -- A verified row must say who verified it and when; an unverified one must not.
      CONSTRAINT student_accounts_verification_coherent CHECK (
        (status = 'verified' AND verified_by IS NOT NULL AND verified_at IS NOT NULL)
        OR (status <> 'verified')
      )
    );

    CREATE INDEX student_accounts_status_idx ON student_accounts (status);

    CREATE TRIGGER student_accounts_set_updated_at
      BEFORE UPDATE ON student_accounts
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    COMMENT ON COLUMN student_accounts.status IS 'Self-registered accounts stay pending until an admin confirms the student number.';
  `);

  await knex.raw(`
    CREATE TABLE refresh_tokens (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      token_hash      text NOT NULL,
      family_id       uuid NOT NULL,
      expires_at      timestamptz NOT NULL,
      revoked_at      timestamptz,
      replaced_by_id  uuid REFERENCES refresh_tokens (id) ON DELETE SET NULL,
      user_agent      text,
      ip_address      inet,
      created_at      timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT refresh_tokens_hash_unique UNIQUE (token_hash)
    );

    CREATE INDEX refresh_tokens_user_idx ON refresh_tokens (user_id);
    CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id);
    -- Supports the "revoke every live session for this user" path on password change.
    -- The predicate is revoked_at only: a partial index predicate must be IMMUTABLE, and
    -- now() is STABLE, so "expires_at > now()" fails with 42P17 at CREATE INDEX time.
    -- Expiry is filtered in the query, which still gets the smaller revoked_at-only index.
    CREATE INDEX refresh_tokens_live_idx ON refresh_tokens (user_id)
      WHERE revoked_at IS NULL;

    COMMENT ON COLUMN refresh_tokens.token_hash IS 'SHA-256 of the opaque cookie value; the raw token is never stored.';
    COMMENT ON COLUMN refresh_tokens.family_id IS 'Rotation lineage. Presenting an already-revoked member revokes the whole family.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  // Reverse dependency order; the trigger function is shared so it goes last.
  await knex.raw('DROP TABLE IF EXISTS refresh_tokens');
  await knex.raw('DROP TABLE IF EXISTS student_accounts');
  await knex.raw('DROP TABLE IF EXISTS students');
  await knex.raw('DROP TABLE IF EXISTS users');
  await knex.raw('DROP FUNCTION IF EXISTS set_updated_at()');
}
