import type { Knex } from 'knex';

/**
 * Phase 6C: the card records that the office stopped it.
 *
 * `deactivated` was always in the vocabulary. `20261107000001_id_records.ts` put it in
 * `id_records_status_valid`, `ID_RECORD_LIVE_STATUSES` left it out of the four statuses that hold a
 * student's one live card, and every workflow that could reach it declined to: printing refuses it,
 * readiness refuses it, release refuses it, replacement eligibility refuses it. Until this migration
 * the status was a slot in a CHECK that nothing in the system could fill, because a card the office
 * has disowned is a claim it has to be able to stand behind - which card, when, in whose capacity -
 * and there was nowhere to put any of that.
 *
 * The three columns are the release trio seen from the other side of the counter, and they are built
 * the same way on purpose (see `20261111000001_id_records_release_columns.ts`):
 *
 * - **`deactivated_at`** - when the card stopped being the student's. No `DEFAULT now()`, for the
 *   same reason `released_at` has none: a column default would date every card this table gains,
 *   closed or not, and the coherence rule below would read a card still on the shelf as one the
 *   office had withdrawn the moment it was created.
 * - **`deactivated_by`** - who withdrew it. Nullable with `SET NULL`, because an administrator who
 *   leaves the institution must not take the record of their acts with them; `RESTRICT` would make a
 *   former employee's closed cards the thing that blocks deleting their account.
 * - **`deactivated_by_role`** - the capacity the withdrawal was made in, which survives the person.
 *
 * `id_records_deactivation_metadata_coherent` ties them to `status`, with three branches rather than
 * the release rule's two-and-a-half, because a card has four relationships to being withdrawn rather
 * than three:
 *
 *     deactivated               -> deactivated_at present, deactivated_by_role = 'admin'
 *     pending_print/printed/
 *       ready/released          -> no deactivation metadata at all
 *     replaced                  -> no deactivation metadata at all
 *
 * Branch C is stricter than the release rule's third branch, and the strictness is a fact about the
 * workflow rather than a preference. `id_records_release_metadata_coherent` lets a `replaced` card
 * keep its hand-over because a replaced card *was* handed over - issuance refuses every prior status
 * but `released`. The same guard, read on the locked card at
 * `replacements/repository.ts:1015`, says a `replaced` card was never deactivated: withdrawal moves
 * `released` to `deactivated`, and `deactivated` is not on the eligibility list that transaction
 * checks. So a row at `replaced` carrying deactivation metadata describes a card closed two different
 * ways, and unlike the release case there is no sequence of acts that produced it. The release rule
 * cannot ask that of `replaced` because the release genuinely happened first; this one can.
 *
 * `deactivated_by_role IS NOT DISTINCT FROM 'admin'` and not `= 'admin'`, for the reason
 * `20261111000001` gives and `deactivation-columns-schema-contract.test.ts` freezes: a CHECK is
 * satisfied by anything that is not FALSE, and `NULL = 'admin'` is NULL. With the plain operator a
 * deactivated row with no role would make branch A NULL while branches B and C stayed FALSE for it,
 * so the whole expression would be NULL and PostgreSQL would accept exactly the row the rule exists to
 * refuse. Every other leaf is a null-test or a comparison against a NOT NULL column and cannot go
 * NULL.
 *
 * Why the role is only ever `admin`: withdrawal is an act of the office, and the endpoint is
 * `requireRole('admin')`. The column is a snapshot so that the day a second role can close a card is a
 * widening migration here rather than a silent one in the service. No separate `*_valid` CHECK on the
 * column, because the coherence rule already settles its domain in every branch.
 *
 * **The legacy rows, and why the constraint arrives NOT VALID.** There cannot be a legacy offender:
 * `deactivated` has had no writer in any phase, and this suite's own fixtures patch the status onto a
 * card only inside a test that begins with `TRUNCATE`. So the count this migration takes - cards
 * already at `deactivated` with no withdrawal record - is expected to be zero, and when it is the
 * constraint is validated in the same transaction that created it, which is the schema a fresh install
 * ends up with. The `NOT VALID` install and the count are not a plan for excusing rows; they are the
 * guard that makes an unexpected row *visible* rather than fatal, and the instruction that closes the
 * gap if one turns up. Nothing here backfills, moves a status, or invents a timestamp.
 *
 * What is deliberately NOT here:
 *
 * - no `deactivation_reason`. The rule this table keeps is *status-dependent* explanation: a hand-over
 *   requires none, a print failure requires a note, a history row requires a reason only when the
 *   application was rejected or sent back. Nothing in the approved 6C rules says a withdrawal does, and
 *   a column nobody is required to fill is a column whose absence means nothing.
 * - no card-status history table. `id_records` is the withdrawal record, one writer owns those four
 *   columns, and the Phase 5A and 6B-A rulings stand. See the service's own header for what that means
 *   for auditing: this is card-level lifecycle metadata, not an append-only event log.
 * - no index on `deactivated_by`. `released_by`, `reviewed_by`, `performed_by` and `changed_by` have
 *   none either; the read this column serves is "who closed card X", answered from the card's own row.
 * - no new status, no change to `id_records_status_valid`, to the one-live-per-student predicate, or to
 *   `id_records_release_metadata_coherent`. A card withdrawn after release keeps its hand-over, which
 *   is what the release rule's third branch already allows.
 *
 * `down()` refuses rather than erases, exactly as the release migration does. Dropping a column is
 * refused by nothing, so while any card carries withdrawal metadata the rollback raises instead of
 * deleting the evidence that the office closed it.
 *
 * One consequence of the trigger that already exists: `id_records_set_updated_at` is a BEFORE UPDATE
 * trigger and `ON DELETE SET NULL` is an UPDATE, so deleting a user moves `updated_at` on every card
 * that named them as its administrator - and `SET NULL` keeping `deactivated_by_role` is what preserves
 * the attribution the timestamp no longer describes.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_records
      ADD COLUMN deactivated_by      uuid REFERENCES users (id) ON DELETE SET NULL,
      ADD COLUMN deactivated_by_role text,
      ADD COLUMN deactivated_at      timestamptz;
  `);

  await knex.raw(`
    ALTER TABLE id_records
      ADD CONSTRAINT id_records_deactivation_metadata_coherent CHECK (
        -- A withdrawal says when, and in whose capacity. Not who: that half survives as NULL the day
        -- the administrator's row is deleted, which is why no branch below requires it.
        (
          status = 'deactivated'
          AND deactivated_at IS NOT NULL
          AND deactivated_by_role IS NOT DISTINCT FROM 'admin'
        )
        OR (
          -- Still the office's card, or a card it handed over and never withdrew. Nothing has been
          -- stopped, so nothing may be claimed about stopping it.
          status IN ('pending_print', 'printed', 'ready_for_release', 'released')
          AND deactivated_at IS NULL
          AND deactivated_by IS NULL
          AND deactivated_by_role IS NULL
        )
        OR (
          -- Superseded by a replacement. Reaching this status proves the card was released and never
          -- withdrawn, so a withdrawal record beside it describes an act that did not happen.
          status = 'replaced'
          AND deactivated_at IS NULL
          AND deactivated_by IS NULL
          AND deactivated_by_role IS NULL
        )
      ) NOT VALID;
  `);

  // The predicate the rule's first branch refuses, and nothing else: the three columns are NULL
  // everywhere one statement after being added, so the only incoherence reachable here is a card
  // already asserted withdrawn with no record of the withdrawal.
  const found = await knex.raw<{ rows: { undocumented: number }[] }>(`
    SELECT count(*)::int AS undocumented
    FROM id_records
    WHERE status = 'deactivated'
      AND (deactivated_at IS NULL OR deactivated_by_role IS DISTINCT FROM 'admin')
  `);
  const undocumented = found.rows[0]?.undocumented ?? 0;

  if (undocumented === 0) {
    await knex.raw(`
      ALTER TABLE id_records VALIDATE CONSTRAINT id_records_deactivation_metadata_coherent;
    `);
  }

  // Per-database state, so it is stored rather than assumed: `pg_dump` and `\d` say whether the rule
  // was validated and, if not, what would close the gap. A rollback takes the comment with it.
  const comment =
    undocumented === 0
      ? 'A withdrawn card carries deactivated_at and deactivated_by_role = admin; a card the office never withdrew carries neither. Validated: no row predated the rule.'
      : `A withdrawn card carries deactivated_at and deactivated_by_role = admin; a card the office never withdrew carries neither. Not validated when this migration ran: ${String(undocumented)} card(s) were already deactivated with no withdrawal record, and the rule cannot be applied after the fact to an act nobody witnessed. Those rows are exempt; every INSERT and every UPDATE against them is enforced. Reconcile or remove them, then run: ALTER TABLE id_records VALIDATE CONSTRAINT id_records_deactivation_metadata_coherent;`;

  await knex.raw(`
    COMMENT ON CONSTRAINT id_records_deactivation_metadata_coherent ON id_records IS '${comment.replace(/'/gu, "''")}';

    COMMENT ON COLUMN id_records.deactivated_at IS
      'When the office stopped the card. Required while deactivated, never written on a status the withdrawal rules say cannot have been withdrawn.';
    COMMENT ON COLUMN id_records.deactivated_by IS
      'The administrator who withdrew the card. NULL after that row is gone, or for a withdrawal nobody could name; deactivated_by_role keeps the capacity. No index, matching every committed actor column.';
    COMMENT ON COLUMN id_records.deactivated_by_role IS
      'Snapshot of the role the withdrawal was made in. admin is the only value the coherence rule admits, and only on a card that has been withdrawn.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $do$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM id_records
        WHERE deactivated_at IS NOT NULL OR deactivated_by IS NOT NULL OR deactivated_by_role IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'id_records holds % withdrawal record(s); dropping these columns would delete the evidence that the office closed a card. Remove the workflow that writes them first.',
          (SELECT count(*) FROM id_records
            WHERE deactivated_at IS NOT NULL OR deactivated_by IS NOT NULL OR deactivated_by_role IS NOT NULL)
        USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;

    -- The constraint goes first: it is the only thing that reads the three columns. The foreign key
    -- needs no statement of its own - dropping the column takes id_records_deactivated_by_fkey with it.
    ALTER TABLE id_records DROP CONSTRAINT IF EXISTS id_records_deactivation_metadata_coherent;
    ALTER TABLE id_records
      DROP COLUMN IF EXISTS deactivated_at,
      DROP COLUMN IF EXISTS deactivated_by_role,
      DROP COLUMN IF EXISTS deactivated_by;
  `);
}
