import type { Knex } from 'knex';

/**
 * ADM-5H: the account deletions ledger.
 *
 * An administrator can now delete a student's login outright. The route is refused by the schema
 * whenever the student has paperwork - every child of `students` that holds one is
 * `ON DELETE RESTRICT`, and `id_applications.student_id` among them, so a decided application
 * outlives any attempt to remove the person who filed it. What the constraints cannot decide is the
 * case PostgreSQL is blind to: `id_records.student_id` is a plain uuid with no foreign key by
 * decision (see `20261107000001_id_records.ts`), so nothing rejects a card left pointing at a
 * student who no longer exists. That is why the service counts the cards before it deletes, and why
 * this table exists at all.
 *
 * **A hard delete leaves no row behind.** `student_accounts` goes with the login by cascade, and it
 * is the row that says the account existed, what its verification status had reached, and who
 * confirmed it. Without a ledger the deletion is unanswerable: not "who was that student", but "was
 * there ever a student". So the write path records, in the same transaction as the two DELETEs, the
 * six facts that describe the account it is about to destroy - the login's email and name, the
 * roster's number, the account's status, and the two ids - plus who ordered it and when.
 *
 * **Identity, not the file.** The snapshots stop at what a person was called. The address, the
 * contact number, the emergency contact and the course belong to `students`, and they are deleted
 * with it: a record whose purpose is to say that an account existed does not need the data that
 * made the account useful. That line is what makes this a hard delete rather than a rename of one.
 *
 * **Why the ids carry no foreign key.** The precedent is `id_records.student_id`, and the reason is
 * the same: a reference here would either refuse the deletion it documents or, given `ON DELETE
 * CASCADE`, perform it again. `RESTRICT` would mean a student cannot be deleted because somebody
 * once deleted them, which is not a rule, it is a loop. So `user_id` and `student_id` are plain
 * uuids - dangling by design, and the only honest way to describe a row that no longer exists.
 *
 * One column does have a reference, and it is the actor: `deleted_by` follows
 * `application_status_history.changed_by`, `id_applications.reviewed_by`,
 * `id_print_events.performed_by` and `id_records.released_by` in being nullable with
 * `ON DELETE SET NULL`. An administrator who leaves the institution must not take the record of
 * their acts with them, and a former employee's account must not become the thing that blocks
 * deleting it. `deleted_by_role` is the capacity, frozen here so the attribution survives the
 * person - and `admin` is its only value, because this route is `requireRole('admin')`.
 *
 * There is no `CHECK (deleted_by IS NOT NULL)`, and there cannot be: the referential action this
 * column asks PostgreSQL to perform *is* a NULL written into it. `deleted_by_role` is NOT NULL
 * instead, which is the column that carries the meaning.
 *
 * `deleted_by_role = 'admin'` uses the plain operator, unlike `id_records`'
 * `released_by_role IS NOT DISTINCT FROM 'admin'`. That comparison lives inside a three-branch
 * disjunction where a NULL role could poison every branch and let the row through; this one is a
 * single conjunct on a NOT NULL column, which cannot go NULL and so cannot be silently satisfied.
 *
 * **Append-only, with the one exemption.** The trigger reuses `reject_append_only_write()` from
 * `20261105000001_status_history.ts` rather than writing a second copy of the same rule, and it
 * carries the same `pg_trigger_depth() > 1` allowance for referential actions. That exemption is not
 * theoretical here: deleting the administrator who signed the deletion is an `UPDATE` on this table,
 * and without the depth check the record of a deletion would be the thing that made the deletor
 * impossible to delete. `id_print_events` is the live proof that the exemption works; a case in
 * `account-deletion-integration.test.ts` proves it fires here.
 *
 * **No index, and no read path yet.** `user_id` and `student_id` answer "was this account already
 * deleted", and nothing in the product asks that question; the actor columns follow the convention
 * every committed `*_by` column keeps. If an administrator's deleted-accounts screen is built, it
 * will read newest-first over a table with a handful of rows, and that is the moment to add the
 * index rather than before it.
 *
 * What is deliberately NOT here:
 *
 * - no soft-delete column on `users` or `students`. Both already carry `deleted_at`, and this
 *   feature is the other answer. A row in this ledger means the row is gone, not hidden.
 * - no snapshot of the emergency contact, the address or the password hash. The first two are the
 *   file, not the identity; the third is a secret that has no business in a table nobody authorises
 *   against.
 * - no row when the route refuses. A refusal changes nothing, and a ledger of attempts would be a
 *   ledger of things that did not happen.
 *
 * `down()` refuses while the table holds a row, in the shape
 * `20261114000001_student_emergency_contact.ts` uses. The deletions this table describes cannot be
 * undone by a rollback, so a rollback that dropped it would be the second act of erasure and the
 * first one nobody could answer for. The rows cannot be cleared by a statement either - the trigger
 * is attached, and removing the feature is the only way to remove its records - which is deliberate.
 * When the table is empty, which is every fresh install and every test database the harness has
 * reset, the rollback is clean.
 *
 * **Superseded in part on 2026-11-30.** The owner ruled that the roster's Delete button withdraws an
 * account instead of destroying it (see the dated entry in `docs/decisions.md`), so three statements
 * above no longer describe the write path this table records:
 *
 * - `deleted` is now a hide, not a destruction. The paragraph on the schema refusing the route, and
 *   the bullet that says "a row in this ledger means the row is gone, not hidden", belong to the
 *   old contract. A ledger entry now names an account that can be restored, and the shelf's read
 *   hides an entry whose roster row came back.
 * - the erasure moved to its own route (`DELETE /students/:id/purge`), reachable only from the
 *   Recently Deleted Accounts shelf. That path still deletes rows, and it is the path that counts
 *   them, so `ACCOUNT_HAS_PAPERWORK` survived there while it was deleted from the withdrawal.
 * - `student_id` can no longer be described as "the roster row deleted with it". It is the row
 *   stamped with `deleted_at`.
 *
 * The table itself needed no change: every column means what it always meant, and a ledger of
 * withdrawals is the same evidence as a ledger of destructions. The two `COMMENT ON` strings that
 * still say "hard-deleted" were left as installed, because this migration already ran on the
 * school's server and re-commenting from the file would put the catalog out of step with it.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE account_deletions (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- Plain uuids, no references: this row must outlive both of the rows it names.
      user_id         uuid NOT NULL,
      student_id      uuid NOT NULL,

      -- The identity the two deleted rows carried, and nothing else.
      email           text NOT NULL,
      full_name       text NOT NULL,
      student_number  text NOT NULL,
      account_status  text NOT NULL,

      -- Who ordered it. NULL only when PostgreSQL wrote it there, never when this route did.
      deleted_by        uuid REFERENCES users (id) ON DELETE SET NULL,
      deleted_by_role   text NOT NULL,
      deleted_at        timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT account_deletions_status_valid CHECK (
        account_status IN ('pending', 'verified', 'rejected', 'disabled')
      ),
      CONSTRAINT account_deletions_role_valid CHECK (deleted_by_role = 'admin'),
      CONSTRAINT account_deletions_email_present CHECK (length(btrim(email)) > 3),
      CONSTRAINT account_deletions_full_name_present CHECK (length(btrim(full_name)) > 0),
      CONSTRAINT account_deletions_student_number_present CHECK (length(btrim(student_number)) > 0)
    );

    COMMENT ON TABLE account_deletions IS
      'Append-only record of every account an administrator hard-deleted. The rows it names are gone; this one says they existed.';
    COMMENT ON COLUMN account_deletions.user_id IS
      'The login that was deleted. No foreign key by decision: a reference would either refuse the deletion it documents or repeat it. Dangling is the expected state.';
    COMMENT ON COLUMN account_deletions.student_id IS
      'The roster row deleted with it, or the one that survived because paperwork held it in place - the route answers that case with a refusal, so the column is only ever written when the row goes too.';
    COMMENT ON COLUMN account_deletions.account_status IS
      'The verification status the account had at the moment it was deleted, not the reason for the deletion.';
    COMMENT ON COLUMN account_deletions.deleted_by IS
      'The administrator who ordered it. SET NULL when their own account is deleted later; deleted_by_role keeps the capacity and deleted_at the moment.';
    COMMENT ON COLUMN account_deletions.deleted_by_role IS
      'admin is the only value, because requireRole(admin) is the only way this route is reachable. Snapshot, not a join: it must survive the actor.';

    COMMENT ON CONSTRAINT account_deletions_role_valid ON account_deletions IS
      'One capacity, stated with the plain operator rather than IS NOT DISTINCT FROM: the column is NOT NULL, so there is no branch for a NULL to slip through.';
  `);

  await knex.raw(`
    -- The same rule application_status_history and id_print_events are held by, so there is one
    -- function to read and one exemption to trust.
    CREATE TRIGGER account_deletions_is_append_only
      BEFORE UPDATE OR DELETE ON account_deletions
      FOR EACH ROW EXECUTE FUNCTION reject_append_only_write();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $do$
    BEGIN
      IF EXISTS (SELECT 1 FROM account_deletions) THEN
        RAISE EXCEPTION 'account_deletions holds % deletion record(s); dropping the table would erase the only evidence that those accounts existed. The rows are append-only, so removing the feature is the only way to remove them.',
          (SELECT count(*) FROM account_deletions)
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;

    -- The trigger goes with the table. reject_append_only_write() itself belongs to
    -- 20261105000001_status_history.ts and is still attached there, so it outlives this rollback.
    DROP TRIGGER IF EXISTS account_deletions_is_append_only ON account_deletions;
    DROP TABLE IF EXISTS account_deletions;
  `);
}
