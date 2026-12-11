import type { Knex } from 'knex';

/**
 * The emergency contact the printed card carries, collected when a student opens their own account.
 *
 * Three nullable columns on `students`, next to `address` and `contact_number`, because that is
 * where the details a person types about themselves live, and because the card is printed from the
 * student row - not from the application. Putting it on `application_information` instead would
 * mean a student fills in who to call in an emergency once per application, and would make the
 * contact depend on there having been an application at all.
 *
 * **Nullable, and the accounts that predate this are simply blank.** The rule the user set is that
 * every *new* registration supplies a contact; the accounts that already exist are left as they
 * are. Nothing here backfills, and nothing here invents one, because a contact remembered after
 * the fact is a number that may belong to nobody.
 *
 * `students_emergency_contact_coherent` is the whole design, in one statement: either all three
 * are present and non-blank, or none is. A half-entered contact is worse than none - it prints a
 * name with no number to call - and no route is allowed to produce one. The branches are written
 * with explicit `IS NOT NULL AND length(btrim(...)) > 0` tests rather than a bare `btrim(x) <> ''`
 * for the reason `20261111000002_id_records_deactivation_columns.ts` gives at length: a CHECK is
 * satisfied by anything that is not FALSE, and `length(btrim(NULL)) > 0` is NULL, so a lax leaf
 * would make the whole expression NULL and admit exactly the partial row the rule exists to refuse.
 *
 * The constraint validates in place, which is safe only because every row added before this
 * migration has all three columns NULL - the first branch is TRUE for all of them. `down()`
 * therefore also drops the constraint before the columns, and refuses outright if any account has
 * supplied a contact: this is personal data somebody typed about their family, and a rollback that
 * quietly deleted it would be the worst way to undo a migration.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE students
      ADD COLUMN emergency_contact_name     text,
      ADD COLUMN emergency_contact_relation text,
      ADD COLUMN emergency_contact_number   text;
  `);

  await knex.raw(`
    ALTER TABLE students
      ADD CONSTRAINT students_emergency_contact_coherent CHECK (
        (
          emergency_contact_name IS NULL
          AND emergency_contact_relation IS NULL
          AND emergency_contact_number IS NULL
        )
        OR (
          emergency_contact_name IS NOT NULL AND length(btrim(emergency_contact_name)) > 0
          AND emergency_contact_relation IS NOT NULL AND length(btrim(emergency_contact_relation)) > 0
          AND emergency_contact_number IS NOT NULL AND length(btrim(emergency_contact_number)) > 0
        )
      );
  `);

  await knex.raw(`
    COMMENT ON COLUMN students.emergency_contact_name IS
      'Who to call if the student cannot be reached. Printed on the card. NULL for an account opened before 20261114000001; never blank for one opened after, because the register schema requires it.';
    COMMENT ON COLUMN students.emergency_contact_relation IS
      'How that person is related - free text, because the school has not fixed a vocabulary. NULL exactly when the name is NULL.';
    COMMENT ON COLUMN students.emergency_contact_number IS
      'The number to ring. Same shape rule as contact_number, enforced at the API rather than by CHECK. NULL exactly when the name is NULL.';
    COMMENT ON CONSTRAINT students_emergency_contact_coherent ON students IS
      'An emergency contact is a name, a relation and a number, or it is nothing. A half-entered contact would print a name nobody can call.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $do$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM students WHERE emergency_contact_name IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'students holds % emergency contact(s); dropping these columns would delete contact details somebody typed about their family. Export them first.',
          (SELECT count(*) FROM students WHERE emergency_contact_name IS NOT NULL)
        USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;

    ALTER TABLE students DROP CONSTRAINT IF EXISTS students_emergency_contact_coherent;
    ALTER TABLE students
      DROP COLUMN IF EXISTS emergency_contact_name,
      DROP COLUMN IF EXISTS emergency_contact_relation,
      DROP COLUMN IF EXISTS emergency_contact_number;
  `);
}
