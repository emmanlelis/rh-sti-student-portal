import type { Knex } from 'knex';

/**
 * The office's delete button, and the one door out of the audit trail.
 *
 * Two separate powers, because the office asks for two separate things. *Deleting* a request takes it
 * out of every list a person works from - the review queue, the print desk, the student's own page,
 * the dashboard counts - and leaves every row where it is, so a wrong click is one button from being
 * undone. *Purging* it removes the application and what was filed under it, which is what an operator
 * means when they say a test submission should not exist at all.
 *
 * ## Why `deleted_at` is a column and not a status
 *
 * `APPLICATION_STATUSES` describes where a request is in the school's workflow, and each of its values
 * is a position the state machine can leave: `rejected` can be resubmitted, `released` can be replaced.
 * A deleted request is not at a stage - it is outside the workflow while it waits to be restored or
 * purged. Writing that as a status would mean a transition edge from every status, a CHECK list to
 * widen (which every schema-contract test compares against the shared array), and a decision path that
 * could approve a deletion. The roster already solved this the other way: `students.deleted_at` and
 * `users.deleted_at` are columns, and Phase 5's ruling that a *card* is closed by status rather than
 * soft-deleted stands untouched - `id_records` and `replacement_requests` gain nothing here.
 *
 * ## What a purge has to get past, and what it may not
 *
 * Four tables hang off `id_applications`. `student_documents` is `ON DELETE CASCADE`, which is right:
 * a photograph and a signature belong to the request that asked for them, and their bytes are removed
 * beside the rows (the write path calls `StorageProvider.delete`, the same call the orphan sweep makes).
 * `id_records` and `replacement_requests.resulting_application_id` are `ON DELETE RESTRICT`, and stay
 * so - a request that produced a card is evidence about a piece of plastic the school handed to some-
 * body, and no button on a review screen should be able to un-make that. The service refuses those two
 * with its own error code rather than letting the driver answer 23503.
 *
 * `application_status_history` is the one that cannot be answered by a referential action, because its
 * FK is RESTRICT precisely so that a decision outlives the row it describes, and its trigger refuses a
 * `DELETE` nobody wrote on purpose. Both rules stay exactly as they were for every statement but one:
 *
 * - The FK is not touched. Purging is an explicit two-statement transaction, not a cascade, so the
 *   next phase that deletes an application for a reason nobody has thought of yet still meets 23503.
 * - The trigger keeps refusing `UPDATE` always, and `DELETE` unless the transaction holds a ticket.
 *
 * The ticket is `set_config('app.purge_of', <application id>, true)` - transaction-local, so it dies
 * at commit or rollback, and bound to one application id, so a transaction that purges A cannot also
 * blank out B's history. `SET LOCAL` is the only way to hold it: it is not a column, not a role
 * setting, and nothing outside that transaction can see it.
 *
 * ## The shared function is deliberately not edited
 *
 * `reject_append_only_write()` also guards `id_print_events` and `account_deletions`, and neither of
 * those has any business knowing about a purged application. This migration therefore attaches a new
 * function to `application_status_history` alone. The shared one stays byte-for-byte as
 * `20261105000001_status_history` wrote it, which is also why its contract tests read that file rather
 * than this one.
 *
 * `pg_trigger_depth() > 1` is carried over into the new function because it is still load-bearing:
 * `changed_by ... ON DELETE SET NULL` from `users` arrives as a referential action, and a deleted
 * administrator must not be able to block their own record being un-linked.
 */

/** The transaction-local ticket that lets one application's history rows be deleted. */
const PURGE_TICKET = 'app.purge_of';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications
      ADD COLUMN deleted_at timestamptz,
      ADD COLUMN deleted_by uuid REFERENCES users (id) ON DELETE SET NULL;

    -- Every live read of this table filters on it, so the index is the shape of the query rather than
    -- of the list screen: "which requests still count" is answered by the rows that have no mark.
    CREATE INDEX id_applications_live_idx ON id_applications (created_at)
      WHERE deleted_at IS NULL;

    COMMENT ON COLUMN id_applications.deleted_at IS
      'Set by an administrator to take the request out of every workflow list. Restorable; not a status, because a deleted request is outside the state machine rather than at a stage of it.';
    COMMENT ON COLUMN id_applications.deleted_by IS
      'Who deleted it. SET NULL when that administrator is deleted later, the same referential action application_status_history.changed_by already uses.';
  `);

  await knex.raw(`
    -- The status history's own guard: the shared rule, plus the one door a purge walks through.
    CREATE OR REPLACE FUNCTION reject_status_history_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      -- Unchanged from reject_append_only_write(): a referential action arrives one trigger level
      -- deeper than any statement anybody wrote, and changed_by ON DELETE SET NULL needs it.
      IF pg_trigger_depth() > 1 THEN
        IF TG_OP = 'DELETE' THEN
          RETURN OLD;
        END IF;
        RETURN NEW;
      END IF;

      -- The purge ticket. Only a DELETE, and only for the application the transaction named, so one
      -- purge cannot reach a second request's decisions and nothing can rewrite a decision that was
      -- already made.
      IF TG_OP = 'DELETE' AND current_setting('${PURGE_TICKET}', true) = OLD.application_id::text THEN
        RETURN OLD;
      END IF;

      RAISE EXCEPTION 'Table % is append-only; % is not allowed', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'check_violation';
    END;
    $fn$;

    DROP TRIGGER application_status_history_is_append_only ON application_status_history;

    -- Same name as before, so anything that reads the catalog by trigger - and the message an
    -- operator sees when they try to edit a decision - keeps saying the same thing.
    CREATE TRIGGER application_status_history_is_append_only
      BEFORE UPDATE OR DELETE ON application_status_history
      FOR EACH ROW EXECUTE FUNCTION reject_status_history_write();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS application_status_history_is_append_only ON application_status_history;

    CREATE TRIGGER application_status_history_is_append_only
      BEFORE UPDATE OR DELETE ON application_status_history
      FOR EACH ROW EXECUTE FUNCTION reject_append_only_write();

    DROP FUNCTION IF EXISTS reject_status_history_write();
  `);

  await knex.raw(`
    DROP INDEX IF EXISTS id_applications_live_idx;

    ALTER TABLE id_applications
      DROP COLUMN IF EXISTS deleted_by,
      DROP COLUMN IF EXISTS deleted_at;
  `);
}
