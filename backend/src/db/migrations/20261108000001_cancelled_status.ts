import type { Knex } from 'knex';

/**
 * Phase 5B Group 1: `cancelled`, added to the vocabulary rather than written into it.
 *
 * The approved rule is that a student who withdraws a replacement request leaves `A_new`
 * `cancelled` while `A_old` goes back to the status the ledger captured. The twelve-value
 * vocabulary the Phase 2 migration created has no word for that: `rejected` is an
 * administrator's judgement on the merits, and reusing it would put a refusal in the record
 * where the student withdrew.
 *
 * Three CHECKs restate the application vocabulary and all three are applied constraints, so
 * this migration widens them in place. `20261031000003_applications.ts` and
 * `20261105000001_status_history.ts` are left exactly as they ran - an applied migration is a
 * record of what happened, and the contract tests in `backend/test/` read their text as the
 * Phase 2 and Phase 3 state of the vocabulary. This file is where the thirteenth value lives,
 * and `cancelled-status-schema-contract.test.ts` is what ties the three lists to
 * `APPLICATION_STATUSES` in `@rh-sti/shared`.
 *
 * What is deliberately NOT here:
 *
 * - No `replacement_requests_previous_status_valid` change. That CHECK holds the five statuses a
 *   suspended application can be restored *to*; `cancelled` is what a replacement application
 *   ends as, never what an original one was standing at when it was suspended. Adding it would
 *   let a ledger row promise to restore an application to a status it never held.
 * - No widening of `id_applications_submitted_needs_timestamp`. It says any status that is not
 *   `draft` carries a `submitted_at`, which is why `draft -> cancelled` is refused by the
 *   database today even though `transitions.ts` permits it - a withdrawn draft has no honest
 *   submission time to write. Relaxing it would mean deciding what `submitted_at` means for an
 *   application that was never submitted, which is a schema question this group was not given,
 *   and the answer is not this migration's to invent. The collision is measured and reported
 *   instead.
 * - No `deleted_at`, no status-history backfill, no data rewrite. Nothing existing is recoded.
 *
 * `down()` is honest about one thing: it puts the twelve-value lists back, and PostgreSQL
 * validates the new CHECK against every row on the way in. So a rollback after any application
 * has actually been cancelled fails with 23514 rather than quietly deleting a student's record
 * of a withdrawal. That is the correct outcome for a migration that would destroy data to
 * succeed, and it is the reason no `DELETE FROM id_applications WHERE status = 'cancelled'`
 * appears below.
 */

const STATUSES_WITH_CANCELLED =
  "('draft', 'submitted', 'under_review', 'needs_correction', 'approved', 'rejected', " +
  "'for_printing', 'rfid_assigned', 'ready_for_release', 'released', 'replacement_requested', " +
  "'replaced', 'cancelled')";

/** Exactly the Phase 2 list, character for character as `20261031000003_applications.ts` wrote it. */
const STATUSES_AS_PHASE_2 =
  "('draft', 'submitted', 'under_review', 'needs_correction', 'approved', 'rejected', " +
  "'for_printing', 'rfid_assigned', 'ready_for_release', 'released', 'replacement_requested', " +
  "'replaced')";

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications DROP CONSTRAINT id_applications_status_valid;
    ALTER TABLE id_applications ADD CONSTRAINT id_applications_status_valid
      CHECK (status IN ${STATUSES_WITH_CANCELLED});

    ALTER TABLE application_status_history
      DROP CONSTRAINT application_status_history_from_status_valid;
    ALTER TABLE application_status_history ADD CONSTRAINT application_status_history_from_status_valid
      CHECK (from_status IN ${STATUSES_WITH_CANCELLED});

    ALTER TABLE application_status_history
      DROP CONSTRAINT application_status_history_to_status_valid;
    ALTER TABLE application_status_history ADD CONSTRAINT application_status_history_to_status_valid
      CHECK (to_status IN ${STATUSES_WITH_CANCELLED});

    -- The stored comment said twelve. It is a description, not a constraint, and leaving it
    -- behind is how the next reader ends up trusting a number the schema no longer honours.
    COMMENT ON COLUMN id_applications.status IS
      '13-state workflow; legal moves live in @rh-sti/shared transitions.ts. cancelled was added by this migration.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications DROP CONSTRAINT id_applications_status_valid;
    ALTER TABLE id_applications ADD CONSTRAINT id_applications_status_valid
      CHECK (status IN ${STATUSES_AS_PHASE_2});

    ALTER TABLE application_status_history
      DROP CONSTRAINT application_status_history_from_status_valid;
    ALTER TABLE application_status_history ADD CONSTRAINT application_status_history_from_status_valid
      CHECK (from_status IN ${STATUSES_AS_PHASE_2});

    ALTER TABLE application_status_history
      DROP CONSTRAINT application_status_history_to_status_valid;
    ALTER TABLE application_status_history ADD CONSTRAINT application_status_history_to_status_valid
      CHECK (to_status IN ${STATUSES_AS_PHASE_2});

    COMMENT ON COLUMN id_applications.status IS
      '12-state workflow; legal moves live in @rh-sti/shared transitions.ts.';
  `);
}
