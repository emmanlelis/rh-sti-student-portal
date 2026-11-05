import type { Knex } from 'knex';

/**
 * Requirement 17 against requirement 3: a decision outlives the application it describes.
 *
 * `20261105000001_status_history` declared `application_id ... ON DELETE CASCADE`, so deleting
 * an application took its whole status history with it. That was justified in the migration
 * comment as the behaviour a student's data-removal request needs, but the same clause applies
 * to an application that has been approved, rejected or sent back - and requirement 7 asks for
 * a record of exactly those transitions. A cascade made the audit trail as deletable as the row
 * it describes.
 *
 * RESTRICT is the rule now, and it is the rule the rest of the schema already uses for the same
 * problem: `id_applications.student_id` is `ON DELETE RESTRICT`, because an application is not
 * the student's property to erase.
 *
 * What that changes in practice:
 *
 * - A draft with no history row is still deletable. Nothing was ever decided about it, so there
 *   is nothing to preserve, and an operator clearing a stray empty draft is not blocked.
 * - An application with any history row cannot be hard-deleted. The statement fails with 23503
 *   instead of quietly emptying the audit trail.
 * - `student_documents.application_id` keeps its `ON DELETE CASCADE`: a draft's photographs and
 *   signatures still go with the draft. It is the record of decisions that became durable, not
 *   the files.
 *
 * `changed_by ... ON DELETE SET NULL` is untouched. An administrator leaving the institution
 * must not take their decisions with them, and a SET NULL on that column is the one referential
 * action still expected against this table - which is why the append-only trigger keeps its
 * `pg_trigger_depth() > 1` exemption.
 *
 * The constraint name is PostgreSQL's own default for the inline `REFERENCES` the first
 * migration wrote, reused here so the rename is invisible to anything reading the catalog.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE application_status_history
      DROP CONSTRAINT application_status_history_application_id_fkey;

    ALTER TABLE application_status_history
      ADD CONSTRAINT application_status_history_application_id_fkey
      FOREIGN KEY (application_id) REFERENCES id_applications (id) ON DELETE RESTRICT;

    COMMENT ON COLUMN application_status_history.application_id IS
      'ON DELETE RESTRICT: a decided application cannot be hard-deleted, because its transitions are the record requirement 7 asks for. A draft with no history row is still deletable.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE application_status_history
      DROP CONSTRAINT application_status_history_application_id_fkey;

    ALTER TABLE application_status_history
      ADD CONSTRAINT application_status_history_application_id_fkey
      FOREIGN KEY (application_id) REFERENCES id_applications (id) ON DELETE CASCADE;

    COMMENT ON COLUMN application_status_history.application_id IS NULL;
  `);
}
