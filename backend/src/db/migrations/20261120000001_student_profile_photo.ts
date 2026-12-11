import type { Knex } from 'knex';

/**
 * The picture a student chooses for their own account, which is not the picture on the card.
 *
 * Three nullable columns on `students` rather than a row in `student_documents`, because that table
 * answers to an application: its `application_id` is NOT NULL, its unique index holds one current
 * image *per application*, and its review status means something to a queue that never looks at an
 * account. A profile picture belongs to the person and exists before, during and after any
 * application - including for the student who never files one - so it lives beside `contact_number`,
 * where the other account-level details are.
 *
 * The columns mirror what the storage provider needs to read the bytes back: the opaque key inside
 * the provider's namespace, the MIME type the bytes actually carried, and when they last changed.
 * Dimensions and the digest are left out on purpose. The card's photograph is measured because a
 * reviewer judges it; an avatar is only drawn, and a second copy of a picture the student may
 * replace every minute is a row to keep in sync for nothing.
 *
 * `students_profile_photo_coherent` is the same rule as the emergency contact above it: all three or
 * none, with the explicit `IS NOT NULL` branches for the reason
 * `20261114000001_student_emergency_contact.ts` gives - a CHECK passes on anything that is not
 * FALSE, so a NULL leaf would admit exactly the half-written row the rule exists to refuse. A key
 * with no MIME type is an object the API would have to serve with a guessed `Content-Type`; a MIME
 * type with no key is a picture that 500s on every load.
 *
 * Every existing row is NULL in all three, so the constraint validates in place and nothing is
 * backfilled. `down()` refuses to run while any account has a picture, because dropping these
 * columns would strand the bytes on the volume with nothing left that names them.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE students
      ADD COLUMN profile_photo_key        text,
      ADD COLUMN profile_photo_mime       text,
      ADD COLUMN profile_photo_updated_at timestamptz;
  `);

  await knex.raw(`
    ALTER TABLE students
      ADD CONSTRAINT students_profile_photo_coherent CHECK (
        (
          profile_photo_key IS NULL
          AND profile_photo_mime IS NULL
          AND profile_photo_updated_at IS NULL
        )
        OR (
          profile_photo_key IS NOT NULL AND length(btrim(profile_photo_key)) > 0
          AND profile_photo_mime IS NOT NULL AND length(btrim(profile_photo_mime)) > 0
          AND profile_photo_updated_at IS NOT NULL
        )
      );
  `);

  await knex.raw(`
    ALTER TABLE students
      ADD CONSTRAINT students_profile_photo_mime_valid CHECK (
        profile_photo_mime IS NULL OR profile_photo_mime IN ('image/jpeg', 'image/png')
      );
  `);

  await knex.raw(`
    COMMENT ON COLUMN students.profile_photo_key IS
      'Opaque key of the avatar inside the storage provider (profile-photos/<shard>/<uuid>.<ext>), never a path or a URL. NULL exactly when mime and updated_at are NULL.';
    COMMENT ON COLUMN students.profile_photo_mime IS
      'The type the bytes actually were, from the magic-number check - the upload header is not trusted. JPEG and PNG only, the same allowlist as the card photograph.';
    COMMENT ON COLUMN students.profile_photo_updated_at IS
      'When the picture last changed. Not the row''s updated_at, which any other edit moves: this one answers "has the avatar changed since I drew it?".';
    COMMENT ON CONSTRAINT students_profile_photo_coherent ON students IS
      'An avatar is a key, a type and a timestamp, or it is nothing. Half a reference is an <img> that never loads.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $do$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM students WHERE profile_photo_key IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'students holds % profile photo reference(s); dropping these columns would strand the stored bytes with nothing left that names them. Delete the pictures through the API, or run the orphan sweep afterwards.',
          (SELECT count(*) FROM students WHERE profile_photo_key IS NOT NULL)
        USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;

    ALTER TABLE students DROP CONSTRAINT IF EXISTS students_profile_photo_mime_valid;
    ALTER TABLE students DROP CONSTRAINT IF EXISTS students_profile_photo_coherent;
    ALTER TABLE students
      DROP COLUMN IF EXISTS profile_photo_key,
      DROP COLUMN IF EXISTS profile_photo_mime,
      DROP COLUMN IF EXISTS profile_photo_updated_at;
  `);
}
