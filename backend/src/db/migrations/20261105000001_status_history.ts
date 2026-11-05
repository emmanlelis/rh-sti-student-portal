import type { Knex } from 'knex';

/**
 * Phase 3 review history (requirements sections 6, 7 and 17).
 *
 * `application_status_history` is the answer to "who moved this application, when, and
 * why". One row per transition, written in the same transaction as the status change it
 * describes - a history table updated separately is a table that drifts.
 *
 * Two properties are worth their cost in complexity:
 *
 * - **Append-only.** An UPDATE or DELETE written against this table is refused by trigger, so
 *   the record of a decision cannot be edited after the fact. A parent row's referential
 *   action is exempt, or the history would make the application it describes undeletable. The
 *   Phase 5 card history needs the same rule, which is why the function takes its table name
 *   from the trigger context instead of being written once per table.
 * - **A reason travels with a send-back.** `rejected` and `needs_correction` require a
 *   non-empty reason, so a student can never be told "no" without being told what to do
 *   about it (requirements section 6). The API enforces it too; this makes it unforgeable.
 *
 * `created_at` and `occurred_at` are the same instant in every row the API writes, because
 * a transition is recorded as it happens. They are kept apart because the conventions say
 * every table has `created_at`, and the timeline sorts on the business timestamp - if a
 * future phase ever imports historical decisions, only `occurred_at` will be backdated.
 *
 * Deliberate omissions:
 * - no backfill. Applications that left draft before this migration exist (Phase 2 test
 *   data) have no history, and inventing one would mean fabricating an actor. The review
 *   queue shows "no decisions recorded yet" for those, which is true.
 * - no `changed_by` requirement. A row written by a system job in a later phase has no
 *   human; `changed_by_role` still says who was responsible in principle.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE application_status_history (
      id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- The application owns its history; deleting an ID request deletes the record of
      -- what happened to it, which is the behaviour a student's data-removal request needs.
      application_id   uuid NOT NULL REFERENCES id_applications (id) ON DELETE CASCADE,

      from_status      text NOT NULL,
      to_status        text NOT NULL,

      -- Who decided. SET NULL, not CASCADE: an administrator who leaves the institution
      -- must not take the record of their decisions with them.
      changed_by       uuid REFERENCES users (id) ON DELETE SET NULL,
      changed_by_role  text NOT NULL,

      reason           text,

      occurred_at      timestamptz NOT NULL DEFAULT now(),
      created_at       timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT application_status_history_from_status_valid CHECK (from_status IN ('draft', 'submitted', 'under_review', 'needs_correction', 'approved', 'rejected', 'for_printing', 'rfid_assigned', 'ready_for_release', 'released', 'replacement_requested', 'replaced')),
      CONSTRAINT application_status_history_to_status_valid CHECK (to_status IN ('draft', 'submitted', 'under_review', 'needs_correction', 'approved', 'rejected', 'for_printing', 'rfid_assigned', 'ready_for_release', 'released', 'replacement_requested', 'replaced')),
      CONSTRAINT application_status_history_role_valid CHECK (changed_by_role IN ('student', 'admin')),

      -- A transition that arrived where it started never happened.
      CONSTRAINT application_status_history_status_changes CHECK (from_status <> to_status),

      -- Requirement 6: a refusal or a send-back is not complete without an explanation.
      CONSTRAINT application_status_history_reason_when_negative CHECK (
        to_status NOT IN ('rejected', 'needs_correction') OR length(btrim(coalesce(reason, ''))) > 0
      )
    );

    -- Every read of this table is "the timeline of one application, oldest first".
    CREATE INDEX application_status_history_application_idx
      ON application_status_history (application_id, occurred_at);

    COMMENT ON TABLE application_status_history IS 'Append-only record of every application status transition (requirements section 7).';
    COMMENT ON COLUMN application_status_history.changed_by IS 'NULL when no human was responsible; the role column still says what capacity the change was made in.';
    COMMENT ON COLUMN application_status_history.reason IS 'Administrator remarks. Mandatory when to_status is rejected or needs_correction.';
  `);

  await knex.raw(`
    -- Rules 4 and 10 in database/ERD.md: history tables are append-only. The function is
    -- shared with the Phase 5 card history, so the message names the table it fired on.
    CREATE OR REPLACE FUNCTION reject_append_only_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      -- Referential actions are the one exception, and they are the reason the exception has
      -- to be spelled out. A parent's ON DELETE CASCADE runs a DELETE on this table and an
      -- ON DELETE SET NULL runs an UPDATE, both of which this trigger would otherwise refuse
      -- - which is what it did on the first live run: the record of a decision became the
      -- thing that made the application it describes impossible to delete.
      --
      -- Those actions arrive at trigger depth 2, one below a statement anybody wrote. The
      -- guarantee that matters survives the distinction: no statement targeting this table
      -- can edit or remove a decision, and removing one is only ever a side effect of
      -- deliberately deleting the application, or the person, it was made about.
      IF pg_trigger_depth() > 1 THEN
        IF TG_OP = 'DELETE' THEN
          RETURN OLD;
        END IF;
        RETURN NEW;
      END IF;

      RAISE EXCEPTION 'Table % is append-only; % is not allowed', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'check_violation';
    END;
    $fn$;

    CREATE TRIGGER application_status_history_is_append_only
      BEFORE UPDATE OR DELETE ON application_status_history
      FOR EACH ROW EXECUTE FUNCTION reject_append_only_write();
  `);
}

export async function down(knex: Knex): Promise<void> {
  // The trigger goes with the table. The function outlives it only if a later phase has
  // already attached it elsewhere; dropping it here would be wrong in that case, but this
  // migration is the only one that has ever created it, so rolling back removes both.
  await knex.raw(
    'DROP TRIGGER IF EXISTS application_status_history_is_append_only ON application_status_history',
  );
  await knex.raw('DROP TABLE IF EXISTS application_status_history');
  await knex.raw('DROP FUNCTION IF EXISTS reject_append_only_write()');
}
