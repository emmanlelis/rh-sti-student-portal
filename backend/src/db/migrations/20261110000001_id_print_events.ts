import type { Knex } from 'knex';

/**
 * Phase 5C Group 2: the print log.
 *
 * `id_print_events` answers "what happened at the printer, in order". One row per attempt - a
 * failure as well as a success - written in the same transaction that moves the card. A print
 * history kept separately from the card is a history that drifts, and the question an office asks
 * after a complaint is exactly the one only a per-attempt row can answer: was this the first pass
 * or the fourth, did it fail, and who was standing at the machine.
 *
 * The table is additive. `id_records` keeps `status` as the authoritative physical lifecycle -
 * `pending_print -> printed` is still one column, still written by the card's own transaction - and
 * nothing here restates it. That asymmetry with `application_status_history` is deliberate: the
 * application's history row is proof of *who decided*, which needs its own row because a decision
 * replaces the status it describes; a print attempt proves *that an attempt happened*, which the
 * card's status cannot say twice.
 *
 * The four decisions this migration encodes:
 *
 * - **`UNIQUE (id_record_id, attempt)` makes the numbering a database fact.** The service computes
 *   the next attempt as `COALESCE(max(attempt), 0) + 1` inside the card's lock, which is correct as
 *   long as nobody else writes concurrently; the constraint is what makes it correct when they do.
 *   Two attempts numbered 3 on one card would also mean two claims about the same physical sheet,
 *   so the collision is not a bookkeeping nuisance - it is the reason the race has to lose.
 * - **A failure is a row, not the absence of one.** `printed_failed` requires a non-blank `note`,
 *   the same shape `application_status_history_reason_when_negative` uses for a refusal. The paper
 *   jam is the fact an office needs next time, and a status that stayed `pending_print` records
 *   nothing about why.
 * - **Append-only, from the shared trigger.** `reject_append_only_write()` belongs to
 *   `20261105000001_status_history.ts` and names its own table from the trigger context, which is
 *   why that migration said the Phase 5 card history would want it. A print log that can be edited
 *   is not evidence.
 * - **Actor and role snapshots, frozen.** `performed_by` is nullable with `SET NULL`, so an
 *   administrator who leaves the institution does not take the record of their printing with them,
 *   and `performed_by_role` keeps the capacity the attempt was made in. It is human-only: no job
 *   has hands at a printer, and `system` belongs to the ledger's reviewer column, not here.
 *
 * Deliberate omissions, so the next reader does not assume they were forgotten:
 * - no `updated_at`. There is no UPDATE against an append-only table to stamp, and
 *   `set_updated_at()` would then refuse every statement that tried to correct a row - which is the
 *   point.
 * - no batch, printer or page columns. Print batches are deferred; a batch id in this table would
 *   be a promise about a workflow nobody has approved.
 * - no `printed_at` / `printed_by` on `id_records`. The card's status stays authoritative; the
 *   timestamps of individual passes live here, newest last.
 * - no index on `performed_by`, matching every committed actor column, and none on
 *   `id_record_id` alone: `id_print_events_attempt_unique` leads with that column, so it answers the
 *   referential scan and the "attempts of this card" read that a bare FK index would have served.
 *   The second index below is the timeline order, not a substitute for that.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE id_print_events (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- The card this attempt fed paper through. RESTRICT, like every other reference out of a
      -- Phase 5 table: a card that has been printed is not deletable, and closing one is a status
      -- change, not a DELETE.
      id_record_id   uuid NOT NULL REFERENCES id_records (id) ON DELETE RESTRICT,

      -- 1 for the first pass at this card, and it never repeats. Assigned by the writer, under the
      -- card lock, and checked here rather than trusted there.
      attempt        integer NOT NULL,

      result         text NOT NULL,

      performed_by        uuid REFERENCES users (id) ON DELETE SET NULL,
      performed_by_role   text NOT NULL,

      note           text,

      occurred_at    timestamptz NOT NULL DEFAULT now(),
      created_at     timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT id_print_events_attempt_positive CHECK (attempt > 0),

      CONSTRAINT id_print_events_result_valid CHECK (
        result IN ('printed_ok', 'printed_failed')
      ),

      -- Human vocabulary: a machine that prints is a later phase's integration, and if it ever
      -- arrives it needs a widening migration here, not a silent 'system' in the service.
      CONSTRAINT id_print_events_role_valid CHECK (performed_by_role IN ('student', 'admin')),

      -- A jam has to be described or it is not a record. Same rule, same shape, as the reason a
      -- rejected application carries.
      CONSTRAINT id_print_events_note_when_failed CHECK (
        result <> 'printed_failed' OR length(btrim(coalesce(note, ''))) > 0
      ),

      CONSTRAINT id_print_events_attempt_unique UNIQUE (id_record_id, attempt)
    );

    -- Every read of this table is "the attempts at one card, oldest first" - the timeline order the
    -- card's own complaint answers come in.
    CREATE INDEX id_print_events_record_idx
      ON id_print_events (id_record_id, occurred_at);

    CREATE TRIGGER id_print_events_is_append_only
      BEFORE UPDATE OR DELETE ON id_print_events
      FOR EACH ROW EXECUTE FUNCTION reject_append_only_write();

    COMMENT ON TABLE id_print_events IS 'Append-only print log: one row per print attempt, successful or not. The card status stays authoritative.';
    COMMENT ON COLUMN id_print_events.id_record_id IS 'The card this attempt printed. RESTRICT: a printed card cannot be deleted out from under its own log.';
    COMMENT ON COLUMN id_print_events.attempt IS 'Per-card sequence starting at 1; a reprint is attempt 2, never a reversal of the first. Unique with the card, so a lost race is refused rather than double-counted.';
    COMMENT ON COLUMN id_print_events.result IS 'printed_ok | printed_failed. A failure is a row, not the absence of one.';
    COMMENT ON COLUMN id_print_events.performed_by IS 'NULL when the person left; performed_by_role still says what capacity the attempt was made in. No index, matching every committed actor column.';
    COMMENT ON COLUMN id_print_events.note IS 'Mandatory when result = printed_failed: what went wrong is the fact the next attempt needs.';
    COMMENT ON COLUMN id_print_events.occurred_at IS 'When the attempt happened, which a future import can backdate; created_at stays the insert time, as in application_status_history.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  // The trigger goes with the table. `reject_append_only_write()` itself belongs to
  // 20261105000001_status_history.ts and is still attached there, so it outlives this rollback.
  await knex.raw('DROP TRIGGER IF EXISTS id_print_events_is_append_only ON id_print_events');
  await knex.raw(`
    DROP INDEX IF EXISTS id_print_events_record_idx;
    DROP TABLE IF EXISTS id_print_events;
  `);
}
