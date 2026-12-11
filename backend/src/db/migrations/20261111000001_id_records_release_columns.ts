import type { Knex } from 'knex';

/**
 * Phase 6B: the card records the hand-over.
 *
 * `ready_for_release` says the card is on the shelf; `released` says a student walked away with it.
 * Before this migration the second fact was a word in a status column and nothing else - no time, no
 * administrator, no attribution of any kind. That was a deferral, not an oversight:
 * `20261107000001_id_records.ts` lists `released_at` among the columns it left out because "a NOT NULL
 * on any of them now would reject every row", and `20261109000001_id_records_updated_at.ts` repeats
 * the deferral while recording that issuance did not need it. Phase 5B's replacement ledger had to
 * write around the gap - `REPLACEMENT_ELIGIBLE_CARD_STATUSES` is `['released']`, so the one status
 * that unlocks a replacement was the one status with nothing behind it, and the only way to reach it
 * was a status UPDATE that had nowhere to put who did it or when.
 *
 * The three columns:
 *
 * - **`released_at`** - when the card left the office.
 * - **`released_by`** - who handed it over. Nullable with `SET NULL`, for the reason
 *   `application_status_history.changed_by` and `id_print_events.performed_by` give: an administrator
 *   who leaves the institution must not take the record of their acts with them. Nothing in the rule
 *   below requires the column, and nothing here could: `id_records` has no append-only trigger, so
 *   the referential action is a plain UPDATE, and the alternative - `RESTRICT` - would make a former
 *   employee's cards the thing that blocks deleting their account.
 * - **`released_by_role`** - the capacity the hand-over was made in, which survives the person. This
 *   table's first actor snapshot.
 *
 * `id_records_release_metadata_coherent` is the one rule that joins the three to the status, and it
 * exists because a release record is a claim an office has to be able to stand behind: a hand-over
 * cannot be asserted without saying when, and cannot be forgotten once it happened. Three branches,
 * because a card has three relationships to being handed over:
 *
 *     released                     -> released_at present, released_by_role = 'admin'
 *     pending_print/printed/ready  -> no release metadata at all
 *     replaced/deactivated         -> either none, or the record kept whole
 *
 * The third branch is the one that needs arguing, and it is the difference between a rule that holds
 * and a rule that destroys evidence. `replaced` is reached only from `released` - issuance refuses
 * every other prior status - so a card that moves there was handed over, and a rule demanding NULL
 * metadata on any non-`released` row would force the writer of that UPDATE either to erase the record
 * of a hand-over that happened or to invent one. Both are the same forbidden act as backfilling a
 * timestamp, and the first is what the strict reading would do to the card every replacement begins
 * as. `deactivated` is included one phase early for the same reason: the office can withdraw a card
 * it already released, and clearing its release record to satisfy a constraint would be the erasure
 * again. A closed card may therefore have no release record - which is what every row that predates
 * this migration looks like - but may not have half of one.
 *
 * `released_by_role IS NOT DISTINCT FROM 'admin'` and not `= 'admin'`, and the distinction is what the
 * live cases in `schema-integration.test.ts` exist to prove. A CHECK is satisfied by anything that is
 * not FALSE, and `NULL = 'admin'` is NULL: with the plain operator, a released row with no role at all
 * makes the first branch NULL while the other two are FALSE - their status IN-lists do not name
 * `released` - so `NULL OR FALSE OR FALSE` is NULL and PostgreSQL accepts exactly the row the rule
 * exists to refuse. Every other leaf here is a null-test or a comparison against a NOT NULL column, so
 * it cannot go NULL and did not need the same treatment.
 *
 * Why the role is only ever `admin`, with no `student` and no `system`: releasing is an act of the
 * office, and the endpoint is `requireRole('admin')`. The column is a snapshot so that the day a
 * second role can hand a card over is a widening migration here rather than a silent one in the
 * service - the same argument `id_print_events_role_valid` makes about `system`. Because the coherence
 * rule settles the column's whole domain, there is no separate `released_by_role_valid` CHECK: a
 * second constraint would restate a fact the first one already owns in every branch.
 *
 * **The legacy rows, and why the constraint arrives NOT VALID.** The pre-migration investigation
 * (2026-11-11, both databases) found cards already sitting at `released` with nothing truthful to put
 * in these columns and no `application_status_history` row behind them: one in the development
 * database - the instructor-demo card, moved by hand with SQL in that round - and two in
 * `rh_sti_id_test`, left by an interrupted suite. Three ways to reconcile them were available and two
 * are refused:
 *
 * - *Backfill a timestamp and an actor.* Fabricates a hand-over nobody witnessed. Refused.
 * - *Move the rows back to `ready_for_release`.* Asserts the card is still on the shelf, which for the
 *   demo card is false, and rewrites somebody else's record from a migration. Refused.
 * - *Add the CHECK validated and let the migration fail.* True to the rule and useless to the project:
 *   it means nobody can migrate an existing database at all.
 *
 * So the CHECK is installed `NOT VALID`, which changes nothing about what the database accepts from
 * this moment: PostgreSQL enforces a NOT VALID CHECK on every INSERT and on every UPDATE of a row, and
 * declines only to re-judge the rows that were already there. The migration then counts the rows the
 * rule would have refused and issues `VALIDATE CONSTRAINT` only when the count is zero, so a fresh
 * install - and the test database once the harness has emptied it - ends with the constraint fully
 * validated in the same transaction it was created in. A database that keeps the exemption says so out
 * loud: the stored comment on the constraint names the count and the statement that closes the gap,
 * and closing it is left to whoever can truthfully reconcile or remove those cards.
 *
 * The count is deliberately the released-without-record predicate rather than the full negation of the
 * expression. The three columns were added as NULLs one statement earlier, so no row can yet carry
 * metadata it is forbidden to have; the only incoherence that can exist at this instant is a card
 * already asserted `released` with no release record, which is the same predicate the investigation
 * measured on both databases.
 *
 * What is deliberately NOT here:
 *
 * - no index on `released_by`. The convention this schema has kept on every actor column -
 *   `changed_by`, `reviewed_by`, `performed_by`, `requested_by` have none - is that a column nobody
 *   queries by is not worth a write-time cost. The read this one serves is "who released card X",
 *   which is answered from the card's own row by primary key. "Every card this administrator released"
 *   is a report nobody has asked for yet.
 * - no release-event table and no card-status history table. `id_records` is the release record, one
 *   writer owns it, and a second table would be a second copy of a fact the first one settles;
 *   `application_status_history` carries the transition, attributed, in the same transaction. The
 *   Phase 5A ruling, unchanged.
 * - no change to `valid_from` / `valid_until`. The validity window is a question about the printed
 *   card, not about the moment it changed hands, and it is still NULL on every row in both databases.
 * - no new status. `released` is already in `ID_RECORD_STATUSES`, in `id_records_status_valid`, in the
 *   one-live-per-student index predicate and in `APPLICATION_STATUS_TRANSITIONS`.
 * - no backfill, no `UPDATE id_records`, no data rewrite. Nothing existing is recoded.
 *
 * `down()` refuses rather than erases. `20261108000001_cancelled_status.ts` can lean on PostgreSQL to
 * fail a rollback that would have to falsify data, because re-adding a CHECK is validated against the
 * rows. Dropping a column is refused by nothing, so the guard is written here: while any card carries
 * release metadata, this rollback raises instead of deleting the evidence that a card was handed over.
 * The rows exempted by the NOT VALID branch carry no metadata, so a database holding only legacy cards
 * can still roll this back cleanly - which is what makes the exemption reversible as well as
 * non-destructive.
 *
 * One consequence of the trigger that already exists: `id_records_set_updated_at` is a BEFORE UPDATE
 * trigger, and `ON DELETE SET NULL` is an UPDATE, so deleting a user moves `updated_at` on every card
 * that named them. `updated_at` has never claimed to mean "the status changed" - issuance moves it for
 * a status change and this moves it for a bookkeeping one - and `SET NULL` keeping `released_by_role`
 * is what preserves the attribution that the timestamp no longer describes.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_records
      ADD COLUMN released_by      uuid REFERENCES users (id) ON DELETE SET NULL,
      ADD COLUMN released_by_role text,
      ADD COLUMN released_at      timestamptz;
  `);

  await knex.raw(`
    ALTER TABLE id_records
      ADD CONSTRAINT id_records_release_metadata_coherent CHECK (
        -- A hand-over says when, and in whose capacity. Not who: that half survives as NULL the day
        -- the administrator's row is deleted, which is why no branch below requires it.
        (
          status = 'released'
          AND released_at IS NOT NULL
          AND released_by_role IS NOT DISTINCT FROM 'admin'
        )
        OR (
          -- Still the office's card. Nothing has been handed over, so nothing may be claimed.
          status IN ('pending_print', 'printed', 'ready_for_release')
          AND released_at IS NULL
          AND released_by IS NULL
          AND released_by_role IS NULL
        )
        OR (
          -- Closed. Whether it was handed over is a fact the card either kept or never had, and half
          -- of a record is the same lie as a whole invented one.
          status IN ('replaced', 'deactivated')
          AND (
            (released_at IS NULL AND released_by IS NULL AND released_by_role IS NULL)
            OR (released_at IS NOT NULL AND released_by_role IS NOT DISTINCT FROM 'admin')
          )
        )
      ) NOT VALID;
  `);

  // Not the full negation of the expression above, and it cannot be: the three columns are NULL
  // everywhere one statement after being added, so the only incoherence reachable here is a card
  // already asserted released with no record of it. See the header.
  const found = await knex.raw<{ rows: { undocumented: number }[] }>(`
    SELECT count(*)::int AS undocumented
    FROM id_records
    WHERE status = 'released'
      AND (released_at IS NULL OR released_by_role IS DISTINCT FROM 'admin')
  `);
  const undocumented = found.rows[0]?.undocumented ?? 0;

  // A database with no legacy cards gets the fully validated constraint, in the same transaction that
  // created it, so the schema a fresh install builds is the schema the rule was written for.
  if (undocumented === 0) {
    await knex.raw(`
      ALTER TABLE id_records VALIDATE CONSTRAINT id_records_release_metadata_coherent;
    `);
  }

  // The exemption is per-database, so it is stored rather than assumed: `pg_dump` and `\d` on a
  // database that kept it say why, and what would close it. Phrased as what this run found, because
  // whether the constraint is enforced *now* is the catalogue's fact to give, not this file's.
  // A rollback takes the comment with the constraint.
  // COMMENT is a utility statement, which takes no parameters, so the text is quoted by hand.
  const comment =
    undocumented === 0
      ? 'A released card carries released_at and released_by_role = admin; a card that has not been handed over carries neither. Validated: no row predated the rule.'
      : `A released card carries released_at and released_by_role = admin; a card that has not been handed over carries neither. Not validated when this migration ran: ${String(undocumented)} card(s) were already released with no release record, and the rule cannot be applied after the fact to a hand-over nobody witnessed. Those rows are exempt; every INSERT and every UPDATE against them is enforced. Reconcile or remove them, then run: ALTER TABLE id_records VALIDATE CONSTRAINT id_records_release_metadata_coherent;`;

  await knex.raw(`
    COMMENT ON CONSTRAINT id_records_release_metadata_coherent ON id_records IS '${comment.replace(/'/gu, "''")}';

    COMMENT ON COLUMN id_records.released_at IS
      'When the card left the office. Required while released, kept after a card closes, impossible before the card is handed over.';
    COMMENT ON COLUMN id_records.released_by IS
      'The administrator who handed the card over. NULL after that row is gone, or for a release nobody could name; released_by_role keeps the capacity. No index, matching every committed actor column.';
    COMMENT ON COLUMN id_records.released_by_role IS
      'Snapshot of the role the hand-over was made in. admin is the only value the coherence rule admits, and only on a card that has been released.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $do$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM id_records
        WHERE released_at IS NOT NULL OR released_by IS NOT NULL OR released_by_role IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'id_records holds % release record(s); dropping these columns would delete the evidence that a card was handed over. Remove the workflow that writes them first.',
          (SELECT count(*) FROM id_records
            WHERE released_at IS NOT NULL OR released_by IS NOT NULL OR released_by_role IS NOT NULL)
        USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;

    -- The constraint goes first: it is the only thing that reads the three columns. The foreign key
    -- needs no statement of its own - dropping the column takes id_records_released_by_fkey, and any
    -- index that existed only for it, with it.
    ALTER TABLE id_records DROP CONSTRAINT IF EXISTS id_records_release_metadata_coherent;
    ALTER TABLE id_records
      DROP COLUMN IF EXISTS released_at,
      DROP COLUMN IF EXISTS released_by_role,
      DROP COLUMN IF EXISTS released_by;
  `);
}
