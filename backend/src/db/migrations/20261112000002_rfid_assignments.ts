import type { Knex } from 'knex';

/**
 * Phase 6D Group 1: the assignment ledger - which card was in whose hands, and how that ended.
 *
 * An RFID assignment is a fact about the **student**, not about a card and not about an ID record
 * (ruling F-3). That is the decision the whole two-table shape turns on: the card is inventory and
 * lives in `rfid_cards`; the relationship between a card and a person starts, ends, and is never
 * edited once ended, which makes it a ledger row. The earlier draft of this design keyed the
 * assignment to `id_records` and let a replacement overwrite the row; both are gone here, and the
 * self-reference below is what replaces them.
 *
 * The decisions this migration encodes:
 *
 * - **`replacement_of_assignment_id` points from the new assignment to the one it replaced.**
 *   A replacement therefore never overwrites anything: the predecessor keeps its own row, gains the
 *   status `replaced`, and is described by the successor that names it. `rfid_assignments_not_self`
 *   is the same rule the card chain carries in 5A - a row that supersedes itself is not a chain -
 *   and there is deliberately no CHECK trying to say "a `replaced` row has a successor": the only
 *   evidence of that lives on the other row, so the pairing is a service-transaction rule, and no
 *   row-level constraint can see it (see docs/architecture.md for the enforced/service-only split).
 * - **A row is born live, and only a referential action may blank its attribution.** The INSERT
 *   branch of the guard below requires all four of `status = 'assigned'`, `assigned_at`,
 *   `assigned_by` and the `admin` capacity. The third condition is the reason the branch exists at
 *   all: `assigned_by` is nullable - it has to be, so that an administrator's departure does not
 *   delete a record of what they did - and a CHECK demanding it would refuse the very `ON DELETE
 *   SET NULL` the same row must later accept. A trigger that fires only on INSERT is the one shape
 *   that can hold both.
 * - **Only `assigned` is live.** `replaced`, `retired` and `lost` are ends, and there is no
 *   reactivation. Both partial unique indexes therefore read `WHERE status = 'assigned'`, which is
 *   the same fact `RFID_ASSIGNMENT_LIVE_STATUSES` states in @rh-sti/shared; the contract test in
 *   `backend/test/rfid-schema-contract.test.ts` is what keeps the two from disagreeing.
 * - **Two live assignments are two claims about one object.** `one_live_per_card` is requirement 3,
 *   a card cannot be in two hands; `one_live_per_student` is what the ownership ruling makes of
 *   requirement 2, a person holds one credential at a time. Both are partial unique *indexes*, which
 *   is why PostgreSQL is the database here: SQLite and MySQL cannot express "unique while live" and
 *   would force a write-then-read the application would have to lose.
 * - **Retirement and loss are attributed here; replacement is not.** A predecessor gains no `replaced_at`
 *   because the successor's `assigned_at` and its `replacement_of_assignment_id` already say when and
 *   who, and a second copy of that moment is a second thing to get wrong. `voided` is not in this
 *   vocabulary at all: voiding is what the office does to a card, not to a relationship.
 *
 * The guard mechanics are the same as `rfid_cards` and the same reasons apply - `reject_rfid_assignment_write`
 * fires **before** `rfid_assignments_set_updated_at` because PostgreSQL orders same-event row triggers
 * alphabetically, so `updated_at` is excluded from the comparison; the diff is computed over the live
 * rowtype and is **fail-closed**, so a column added later is refused until the whitelist is edited on
 * purpose; `pg_trigger_depth()` identifies nested execution and never which relation fired (measured 1
 * on both the direct and `CASCADE` truncate paths); and `DELETE` is refused at every depth.
 *
 * The singular form of the nested exception is deliberate. PostgreSQL issues one referential UPDATE
 * per constraint, so a `users` deletion that touches `assigned_by` and `lost_by` on the same row
 * arrives as two separate nested calls, each changing one column - and a version that batched them
 * would be refused loudly rather than silently blanking two attributions in one pass. The dedicated
 * RFID suite tests exactly that case.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION reject_rfid_assignment_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      changed text[];
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
          'rfid_assignments is a ledger of evidence: an assignment is replaced, retired or lost, never deleted.'
          USING ERRCODE = 'check_violation';
      END IF;

      IF TG_OP = 'INSERT' THEN
        -- Born live, attributed, and in the office's capacity. There is no OLD to compare against,
        -- which is also why this branch cannot be a CHECK: assigned_by must stay nullable for the
        -- referential action that will one day blank it.
        IF NEW.status <> 'assigned'
           OR NEW.assigned_at IS NULL
           OR NEW.assigned_by IS NULL
           OR NEW.assigned_by_role IS DISTINCT FROM 'admin' THEN
          RAISE EXCEPTION
            'a new rfid_assignments row is born live: status assigned, assigned_at, assigned_by and the admin capacity are all required.'
            USING ERRCODE = 'check_violation';
        END IF;

        RETURN NEW;
      END IF;

      SELECT coalesce(array_agg(k), '{}'::text[])
        INTO changed
        FROM jsonb_object_keys(to_jsonb(OLD)) AS k
       WHERE k <> 'updated_at'
         AND (to_jsonb(OLD) -> k) IS DISTINCT FROM (to_jsonb(NEW) -> k);

      IF pg_trigger_depth() > 1 THEN
        IF cardinality(changed) = 1
           AND ((changed[1] = 'assigned_by'
                   AND OLD.assigned_by IS NOT NULL AND NEW.assigned_by IS NULL)
                 OR (changed[1] = 'retired_by'
                   AND OLD.retired_by IS NOT NULL AND NEW.retired_by IS NULL)
                 OR (changed[1] = 'lost_by'
                   AND OLD.lost_by IS NOT NULL AND NEW.lost_by IS NULL)) THEN
          RETURN NEW;
        END IF;

        RAISE EXCEPTION
          'rfid_assignments may only be edited inside this table by the office; a referential action may blank exactly one of assigned_by, retired_by or lost_by (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- id, rfid_card_id, student_id, replacement_of_assignment_id and the assigned_* trio
      -- are immutable because they are absent from this list. A rewritten chain link would silently
      -- move a credential between people, which is the reason the link is not in the whitelist at
      -- all - and it is not protected by the RESTRICT foreign key either, since a link rewrite never
      -- touches the row it points at.
      IF NOT changed <@ ARRAY[
           'status',
           'retired_at', 'retired_by', 'retired_by_role',
           'lost_at', 'lost_by', 'lost_by_role'
         ] THEN
        RAISE EXCEPTION
          'rfid_assignments columns are not editable once written (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      IF OLD.status IN ('replaced', 'retired', 'lost') AND NEW.status <> OLD.status THEN
        RAISE EXCEPTION
          'a % assignment is not given another status; a new credential is a new row',
          OLD.status
          USING ERRCODE = 'check_violation';
      END IF;

      -- The other direction, which the rule above cannot see: replaced is not a status an old row
      -- can be talked back into, and assigned is only ever written at INSERT.
      IF NEW.status = 'assigned' AND OLD.status <> 'assigned' THEN
        RAISE EXCEPTION
          'an assignment that ended as % is never live again; issue a successor instead',
          OLD.status
          USING ERRCODE = 'check_violation';
      END IF;

      -- Each ending is written once, by the statement that ends it.
      IF 'retired_at' = ANY(changed) AND (OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL) THEN
        RAISE EXCEPTION 'rfid_assignments.retired_at is written once and never rewritten.'
          USING ERRCODE = 'check_violation';
      END IF;
      IF 'retired_by' = ANY(changed) AND (OLD.retired_by IS NOT NULL OR NEW.retired_by IS NULL) THEN
        RAISE EXCEPTION
          'rfid_assignments.retired_by records who ended the assignment; only a referential action may blank it.'
          USING ERRCODE = 'check_violation';
      END IF;
      IF 'retired_by_role' = ANY(changed)
         AND (OLD.retired_by_role IS NOT NULL OR NEW.retired_by_role IS NULL) THEN
        RAISE EXCEPTION 'rfid_assignments.retired_by_role is written once and never rewritten.'
          USING ERRCODE = 'check_violation';
      END IF;
      IF 'lost_at' = ANY(changed) AND (OLD.lost_at IS NOT NULL OR NEW.lost_at IS NULL) THEN
        RAISE EXCEPTION 'rfid_assignments.lost_at is written once and never rewritten.'
          USING ERRCODE = 'check_violation';
      END IF;
      IF 'lost_by' = ANY(changed) AND (OLD.lost_by IS NOT NULL OR NEW.lost_by IS NULL) THEN
        RAISE EXCEPTION
          'rfid_assignments.lost_by records who reported the loss; only a referential action may blank it.'
          USING ERRCODE = 'check_violation';
      END IF;
      IF 'lost_by_role' = ANY(changed)
         AND (OLD.lost_by_role IS NOT NULL OR NEW.lost_by_role IS NULL) THEN
        RAISE EXCEPTION 'rfid_assignments.lost_by_role is written once and never rewritten.'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END;
    $fn$;
  `);

  await knex.raw(`
    -- This table's own guard, reading this table. A shared function would report the wrong relation
    -- in the message an operator reads under pressure.
    CREATE OR REPLACE FUNCTION reject_rfid_assignment_truncate() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF EXISTS (SELECT 1 FROM rfid_assignments) THEN
        RAISE EXCEPTION
          'rfid_assignments holds assignment evidence and cannot be truncated. Replace, retire or report the loss instead.'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NULL;
    END;
    $fn$;
  `);

  await knex.raw(`
    CREATE TABLE rfid_assignments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- The card. RESTRICT: an assignment outlives nothing it points at, and a card that was issued
      -- to somebody is not deletable out of its own history.
      rfid_card_id uuid NOT NULL REFERENCES rfid_cards (id) ON DELETE RESTRICT,

      -- The person, by ruling F-3. There is no id_record_id column here and there must not be one
      -- added later: a credential belongs to a student whether or not the card they hold was printed
      -- by this system.
      student_id   uuid NOT NULL REFERENCES students (id) ON DELETE RESTRICT,

      status       text NOT NULL,

      assigned_at        timestamptz NOT NULL,
      assigned_by        uuid REFERENCES users (id) ON DELETE SET NULL,
      assigned_by_role   text,

      retired_at         timestamptz,
      retired_by         uuid REFERENCES users (id) ON DELETE SET NULL,
      retired_by_role    text,

      lost_at            timestamptz,
      lost_by            uuid REFERENCES users (id) ON DELETE SET NULL,
      lost_by_role       text,

      -- The assignment this one took the place of. NULL for a first issue. Immutable after INSERT:
      -- rewriting a link would move a credential between people without leaving a trace.
      replacement_of_assignment_id uuid REFERENCES rfid_assignments (id) ON DELETE RESTRICT,

      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT rfid_assignments_status_valid CHECK (
        status IN ('assigned', 'replaced', 'retired', 'lost')
      ),

      CONSTRAINT rfid_assignments_assigned_by_role_admin CHECK (
        assigned_by_role IS NOT DISTINCT FROM 'admin'
      ),

      CONSTRAINT rfid_assignments_retired_pairing CHECK (
        (status = 'retired'
           AND retired_at IS NOT NULL
           AND retired_by_role IS NOT DISTINCT FROM 'admin')
        OR
        (status <> 'retired'
           AND retired_at IS NULL
           AND retired_by IS NULL
           AND retired_by_role IS NULL)
      ),

      -- Loss is attributed here, and only here: reporting a lost card is a statement about a
      -- credential somebody was holding. rfid_cards deliberately carries no lost_* columns, so a
      -- card's own lost status has no attribution of its own - and no row constraint can tie the
      -- two, which is why loss atomicity is a service-transaction rule.
      CONSTRAINT rfid_assignments_lost_pairing CHECK (
        (status = 'lost'
           AND lost_at IS NOT NULL
           AND lost_by_role IS NOT DISTINCT FROM 'admin')
        OR
        (status <> 'lost'
           AND lost_at IS NULL
           AND lost_by IS NULL
           AND lost_by_role IS NULL)
      ),

      CONSTRAINT rfid_assignments_not_self CHECK (
        replacement_of_assignment_id IS NULL OR replacement_of_assignment_id <> id
      )
    );

    -- Full FK-support indexes, not substitutes for the partial ones below: a partial index holds
    -- only the rows its predicate admits, so it cannot answer the unrestricted referential scan or
    -- "every credential this student ever held". Actor columns get none, matching every committed
    -- actor column in this schema.
    CREATE INDEX rfid_assignments_card_idx        ON rfid_assignments (rfid_card_id);
    CREATE INDEX rfid_assignments_student_idx     ON rfid_assignments (student_id);
    CREATE INDEX rfid_assignments_predecessor_idx ON rfid_assignments (replacement_of_assignment_id);

    -- Rule 3, keyed on the card: one piece of plastic cannot be live on two assignments. Named the
    -- way every other partial unique in this schema is named, and reading assigned alone because
    -- assigned is the only live status.
    CREATE UNIQUE INDEX rfid_assignments_one_live_per_card
      ON rfid_assignments (rfid_card_id)
      WHERE status = 'assigned';

    -- Rule 2, re-keyed by the ownership ruling: the subject of an assignment is a person. What this
    -- index now means - one live assignment per student - follows from the column it reads, not from
    -- a ruling about how many credentials a student may hold.
    CREATE UNIQUE INDEX rfid_assignments_one_live_per_student
      ON rfid_assignments (student_id)
      WHERE status = 'assigned';

    CREATE TRIGGER rfid_assignments_reject_write
      BEFORE INSERT OR UPDATE OR DELETE ON rfid_assignments
      FOR EACH ROW EXECUTE FUNCTION reject_rfid_assignment_write();

    CREATE TRIGGER rfid_assignments_set_updated_at
      BEFORE UPDATE ON rfid_assignments
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    CREATE TRIGGER rfid_assignments_reject_truncate
      BEFORE TRUNCATE ON rfid_assignments
      FOR EACH STATEMENT EXECUTE FUNCTION reject_rfid_assignment_truncate();

    COMMENT ON TABLE rfid_assignments IS 'Append-only assignment ledger: one row per credential issued to a person, ending as replaced, retired or lost. Never deleted, never re-opened, never truncated while it holds evidence.';
    COMMENT ON COLUMN rfid_assignments.rfid_card_id IS 'The card. RESTRICT, and immutable after INSERT: a rewritten link would move a credential between people while leaving the history intact-looking.';
    COMMENT ON COLUMN rfid_assignments.student_id IS 'The person the credential was issued to - the subject of the assignment by ruling F-3, which is why there is no id_record_id column.';
    COMMENT ON COLUMN rfid_assignments.status IS 'assigned | replaced | retired | lost. Only assigned is live; the other three are ends, and there is no reactivation.';
    COMMENT ON COLUMN rfid_assignments.assigned_at IS 'When the card went out, equal to the assigning transaction''s start clock. No DEFAULT, for the reason registered_at has none.';
    COMMENT ON COLUMN rfid_assignments.assigned_by IS 'Required at INSERT by the write guard, nullable in the column so a departure does not delete the assignment. assigned_by_role keeps the capacity. No index, matching every committed actor column.';
    COMMENT ON COLUMN rfid_assignments.replacement_of_assignment_id IS 'The assignment this one replaced; NULL for a first issue. The successor is the only record of a replacement, which is why the predecessor carries no replaced_* columns.';
    COMMENT ON COLUMN rfid_assignments.lost_by IS 'Who reported the loss. The only attribution a lost card gets anywhere in this schema.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  // Both tables, because both still exist here and because evidence anywhere in the RFID register
  // means this rollback would destroy the chain that connects them: dropping the ledger while the
  // cards it describes survive would leave a register with no history, and the cards' own rollback
  // could not then say whether it was safe. Reverse order makes the cards migration's guard the only
  // one that ever needs to read this table.
  await knex.raw(`
    DO $do$
    DECLARE
      assignments bigint;
      cards bigint;
    BEGIN
      SELECT count(*) INTO assignments FROM rfid_assignments;
      SELECT count(*) INTO cards FROM rfid_cards;

      IF assignments > 0 OR cards > 0 THEN
        RAISE EXCEPTION
          'the RFID register holds % assignment(s) and % card(s); a ledger that has been used is not rolled back.',
          assignments, cards
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;
  `);

  await knex.raw(`
    DROP TRIGGER IF EXISTS rfid_assignments_reject_truncate ON rfid_assignments;
    DROP TRIGGER IF EXISTS rfid_assignments_set_updated_at ON rfid_assignments;
    DROP TRIGGER IF EXISTS rfid_assignments_reject_write ON rfid_assignments;
    DROP TABLE IF EXISTS rfid_assignments;
    DROP FUNCTION IF EXISTS reject_rfid_assignment_truncate();
    DROP FUNCTION IF EXISTS reject_rfid_assignment_write();
  `);
}
