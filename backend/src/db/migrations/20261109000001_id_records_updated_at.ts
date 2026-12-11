import type { Knex } from 'knex';

/**
 * Phase 5B Group 3: `id_records` gets the `updated_at` trigger its own migration promised.
 *
 * `20261107000001_id_records.ts` created the table without one and said why: "No column of this
 * table is written by Phase 5A code, so nothing can leave `updated_at` stale yet. If 5B wants it
 * maintained, it belongs in a new additive migration - an applied migration is never edited."
 * Group 3 is that writer. Issuance moves the superseded card to `replaced`, and from this round on
 * that UPDATE would leave the row claiming it had never changed since it was created - which is
 * worse than not having the column, because every other mutable table in this schema maintains it
 * and a reader has no reason to suspect this one does not.
 *
 * The function itself belongs to `20261031000002_identity.ts` and is not touched here; this file
 * only attaches it, the same way `20261107000002_replacement_requests.ts` does for the ledger.
 *
 * What is deliberately NOT here:
 * - no change to any `id_records` constraint. `id_records_application_unique`,
 *   `id_records_one_live_per_student` and `id_records_replacement_chain_coherent` are exactly what
 *   issuance needs them to be, and the one-live-card index already leaves room for a `replaced`
 *   card's successor.
 * - no `released_at`, `printed_at` or print-batch column. Those are deferred, and issuance does not
 *   need them: a card created by a replacement is `pending_print`, which is not a release.
 * - no backfill. Rows written before this trigger exists keep the `created_at` value they carry,
 *   and no UPDATE has ever touched them, so `updated_at` is already correct for every row in the
 *   table.
 *
 * `down()` drops only the trigger. The column stays, because removing it would be a data-destroying
 * edit to a convention the rest of the schema shares.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TRIGGER id_records_set_updated_at
      BEFORE UPDATE ON id_records
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    COMMENT ON COLUMN id_records.updated_at IS
      'Maintained by id_records_set_updated_at from Phase 5B Group 3, the first writer this table had.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP TRIGGER IF EXISTS id_records_set_updated_at ON id_records');
}
