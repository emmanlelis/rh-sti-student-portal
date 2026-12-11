import type { Knex } from 'knex';

/**
 * The doors a permanent erasure walks through, and the one thing this migration refuses to widen.
 *
 * Recently Deleted offers Delete forever for a request today. Two offices asked for the same power
 * over what hangs *below* it: a request whose card was issued, and a retired card in the RFID
 * register. Neither is erasable at the moment - the first because `id_print_events` is append-only
 * and `id_records` is RESTRICTed to nothing that would take its log with it, the second because
 * `reject_rfid_inventory_write` refuses a `DELETE` as its very first statement.
 *
 * ## A ticket, not a trigger toggle
 *
 * `20261121000002_request_deletion` settled the mechanics for one table: the guard function keeps
 * refusing everything it refused before, and admits exactly one extra answer - a `DELETE` while the
 * transaction holds a `SET LOCAL` GUC naming the row being removed. `ALTER TABLE ... DISABLE TRIGGER`
 * would need fewer words and cost more: it takes an ACCESS EXCLUSIVE lock on a table the gate reads
 * on every tap, and it leaves the guard off for the whole transaction rather than for the one
 * statement that earned it.
 *
 * The precedent is copied here, and so is its discipline. **No foreign key changes.** Detaching
 * `campus_events.card_id` from RESTRICT to SET NULL looks like the cheaper way past the register's
 * dependants, and it is not: `campus_events_card_resolution` CHECKs that any accepted event names a
 * card, and an erase that quietly turned a named passage into an anonymous one would rewrite what the
 * monitoring screen claims to show. The erasure deletes those rows, under its own ticket, so the
 * office's act of destruction is recorded as the deliberate thing it is rather than hidden in a
 * referential action.
 *
 * ## What each door opens
 *
 * - `app.purge_card_of` - one `id_records` row. Opens `id_print_events`, which gets its own function
 *   the way the status history did, so a purged request can take the print attempts of its card with it.
 * - `app.erase_rfid_of` - one `rfid_cards` row. Opens the register's `DELETE`, the assignment ledger's
 *   `DELETE` for that card, and the gate log's `DELETE` for that card. Three tables, one ticket, and a
 *   transaction that has to name the card before any of them can move.
 *
 * The two tickets are separate because the two "cards" are different rows in different tables. One
 * `app.card_of` value readable by both would let a transaction that purged an ID request also erase an
 * RFID register row whose uuid happened to be the one it named.
 *
 * ## The shared function is still not edited
 *
 * `reject_append_only_write()` belongs to `20261105000001_status_history` and guards
 * `account_deletions` too. That table keeps its refusal with no door: the deletion ledger is the one
 * record the owner ruled stays, and `account_deletions` is deliberately absent from this file.
 */

/** The transaction-local ticket naming one `id_records` row whose print attempts may be erased. */
const PRINT_TICKET = 'app.purge_card_of';

/** The transaction-local ticket naming one `rfid_cards` row that is being erased. */
const RFID_TICKET = 'app.erase_rfid_of';

/** The refusal the shared function speaks, word for word, so no operator reads a new message. */
const APPEND_ONLY_REFUSAL = `RAISE EXCEPTION 'Table % is append-only; % is not allowed', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'check_violation';`;

/**
 * The register's guard, restated with the erasure door in front of its refusal.
 *
 * `deleteBranch` is the only difference between the live rule and the rule this migration replaces, so
 * the body appears once in this file and cannot drift between up and down. Everything from the changed
 * columns scan downwards is `20261124000001_rfid_card_reinstatement`'s version, verbatim - including
 * the retired card's terminal status and the whitelisted columns, which an erasure does not touch.
 */
function inventoryGuard(deleteBranch: string): string {
  return `
    CREATE OR REPLACE FUNCTION reject_rfid_inventory_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      changed text[];
    BEGIN
${deleteBranch}

      SELECT coalesce(array_agg(k), '{}'::text[])
        INTO changed
        FROM jsonb_object_keys(to_jsonb(OLD)) AS k
       WHERE k <> 'updated_at'
         AND (to_jsonb(OLD) -> k) IS DISTINCT FROM (to_jsonb(NEW) -> k);

      IF pg_trigger_depth() > 1 THEN
        IF cardinality(changed) = 1
           AND ((changed[1] = 'registered_by'
                   AND OLD.registered_by IS NOT NULL AND NEW.registered_by IS NULL)
                 OR (changed[1] = 'retired_by'
                   AND OLD.retired_by IS NOT NULL AND NEW.retired_by IS NULL)) THEN
          RETURN NEW;
        END IF;

        RAISE EXCEPTION
          'rfid_cards may only be edited inside this table by the office; a referential action may blank exactly one of registered_by or retired_by (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      IF NOT changed <@ ARRAY['stock_status', 'retired_at', 'retired_by', 'retired_by_role'] THEN
        RAISE EXCEPTION
          'rfid_cards columns are not editable once written (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- One ending is final, and it is the attributed one. Nothing moves a retired card, because the
      -- office would have to un-write the name and moment the row exists to fix.
      IF OLD.stock_status = 'retired'
         AND NEW.stock_status <> OLD.stock_status THEN
        RAISE EXCEPTION
          'a retired card is not given another status; the successor event belongs to a new row, not to this one'
          USING ERRCODE = 'check_violation';
      END IF;

      -- A lost card has exactly one way back, and it is the shelf. Whatever else an office might do
      -- with found plastic, it does it after the mark-found write.
      IF OLD.stock_status = 'lost' AND NEW.stock_status <> 'in_stock' THEN
        RAISE EXCEPTION
          'a lost card returns to in_stock or stays lost; it is not assigned, retired or voided from the lost state'
          USING ERRCODE = 'check_violation';
      END IF;

      -- A voided card has one way back too, since the owner's ruling of 2026-11-24: a void is the
      -- office losing confidence in plastic it wrote off, and the correction is the same row put
      -- away again under the same UID. Not assigned straight out of a void, and not retired - a
      -- card that comes back is spare plastic first, and the office decides again from there.
      IF OLD.stock_status = 'voided' AND NEW.stock_status <> 'in_stock' THEN
        RAISE EXCEPTION
          'a voided card returns to in_stock or stays voided; it is not assigned, retired or lost from the voided state'
          USING ERRCODE = 'check_violation';
      END IF;

      -- Both edges of disabled follow the switch the office drew on the inventory row. Any card
      -- with a future can be switched off - it is a statement about the plastic, not about who was
      -- named on it - and every disabled card's exits are the shelf, the endings the plastic can
      -- still take, and nothing else. Back into service is gone: the button the office has is
      -- Re-instate, and it puts the card in the drawer with its live credential closed as a
      -- retirement by the same write.
      IF NEW.stock_status = 'disabled'
         AND OLD.stock_status NOT IN ('in_stock', 'visitor_pass', 'assigned') THEN
        RAISE EXCEPTION
          'only a card with a future can be disabled; a % card is recovered, reinstated or already retired',
          OLD.stock_status
          USING ERRCODE = 'check_violation';
      END IF;
      IF OLD.stock_status = 'disabled'
         AND NEW.stock_status NOT IN ('in_stock', 'retired', 'lost') THEN
        RAISE EXCEPTION
          'a disabled card goes back on the shelf, is retired or is lost; the office closes what it switched off'
          USING ERRCODE = 'check_violation';
      END IF;

      IF 'retired_at' = ANY(changed) AND (OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL) THEN
        RAISE EXCEPTION 'rfid_cards.retired_at is written once and never rewritten.'
          USING ERRCODE = 'check_violation';
      END IF;
      IF 'retired_by' = ANY(changed) AND (OLD.retired_by IS NOT NULL OR NEW.retired_by IS NULL) THEN
        RAISE EXCEPTION
          'rfid_cards.retired_by records who retired the card; only a referential action may blank it.'
          USING ERRCODE = 'check_violation';
      END IF;
      IF 'retired_by_role' = ANY(changed)
         AND (OLD.retired_by_role IS NOT NULL OR NEW.retired_by_role IS NULL) THEN
        RAISE EXCEPTION 'rfid_cards.retired_by_role is written once and never rewritten.'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END;
    $fn$;`;
}

/** The whole DELETE branch as `20261112000001` wrote it, which is also what `down()` restores. */
const INVENTORY_REFUSAL = `      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
          'rfid_cards is a register of evidence: a card that exists is retired or voided, never deleted.'
          USING ERRCODE = 'check_violation';
      END IF;`;

/** The same branch with the ticket checked first, so no other statement gains the door. */
const INVENTORY_GUARD_WITH_DOOR = `      -- The erasure ticket, checked before the refusal, and bound to the one card this transaction
      -- named. With no ticket held - which is every statement but an erase - the rule below is exactly
      -- the one 20261112000001 wrote.
      IF TG_OP = 'DELETE' THEN
        IF current_setting('${RFID_TICKET}', true) = OLD.id::text THEN
          RETURN OLD;
        END IF;

        RAISE EXCEPTION
          'rfid_cards is a register of evidence: a card that exists is retired or voided, never deleted.'
          USING ERRCODE = 'check_violation';
      END IF;`;

/**
 * The assignment ledger's guard, restated the same way. The ticket names the card, and every
 * assignment of that card goes with it - which is the point: an assignment of erased plastic is a
 * statement about a credential that no longer exists anywhere.
 */
function assignmentGuard(deleteBranch: string): string {
  return `
    CREATE OR REPLACE FUNCTION reject_rfid_assignment_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      changed text[];
    BEGIN
${deleteBranch}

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
    $fn$;`;
}

/** The whole DELETE branch as `20261112000002` wrote it, which is also what `down()` restores. */
const ASSIGNMENT_REFUSAL = `      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
          'rfid_assignments is a ledger of evidence: an assignment is replaced, retired or lost, never deleted.'
          USING ERRCODE = 'check_violation';
      END IF;`;

/** The same branch with the ticket checked first. */
const ASSIGNMENT_GUARD_WITH_DOOR = `      -- The same ticket the register reads, naming the same card. An assignment whose plastic is being
      -- erased has nothing left to be evidence about.
      IF TG_OP = 'DELETE' THEN
        IF current_setting('${RFID_TICKET}', true) = OLD.rfid_card_id::text THEN
          RETURN OLD;
        END IF;

        RAISE EXCEPTION
          'rfid_assignments is a ledger of evidence: an assignment is replaced, retired or lost, never deleted.'
          USING ERRCODE = 'check_violation';
      END IF;`;

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    -- The print log's own guard, on the pattern reject_status_history_write() set: the shared rule
    -- and the shared message, plus one ticket. Its trigger keeps the name it already has, so the
    -- catalog says the same thing to anything reading it before and after this migration.
    CREATE OR REPLACE FUNCTION reject_print_event_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      -- Unchanged: a referential action arrives one trigger level deeper than any statement anybody
      -- wrote, and performed_by ON DELETE SET NULL needs it.
      IF pg_trigger_depth() > 1 THEN
        IF TG_OP = 'DELETE' THEN
          RETURN OLD;
        END IF;
        RETURN NEW;
      END IF;

      IF TG_OP = 'DELETE' AND current_setting('${PRINT_TICKET}', true) = OLD.id_record_id::text THEN
        RETURN OLD;
      END IF;

      ${APPEND_ONLY_REFUSAL}
    END;
    $fn$;

    DROP TRIGGER id_print_events_is_append_only ON id_print_events;

    CREATE TRIGGER id_print_events_is_append_only
      BEFORE UPDATE OR DELETE ON id_print_events
      FOR EACH ROW EXECUTE FUNCTION reject_print_event_write();
  `);

  await knex.raw(`
    -- The gate log's own guard, for the same reason the print log has one: erasing plastic takes the
    -- taps made with it, and nothing else may do that. The refusal is the shared function's, word for
    -- word, so the message an operator reads when they try to edit a passage is unchanged.
    CREATE OR REPLACE FUNCTION reject_campus_event_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF pg_trigger_depth() > 1 THEN
        IF TG_OP = 'DELETE' THEN
          RETURN OLD;
        END IF;
        RETURN NEW;
      END IF;

      -- Bound to the card, not the event: one ticket erases the whole set of passages made with one
      -- piece of plastic, and cannot reach a card that was not named.
      IF TG_OP = 'DELETE' AND current_setting('${RFID_TICKET}', true) = OLD.card_id::text THEN
        RETURN OLD;
      END IF;

      ${APPEND_ONLY_REFUSAL}
    END;
    $fn$;

    DROP TRIGGER campus_events_is_append_only ON campus_events;

    CREATE TRIGGER campus_events_is_append_only
      BEFORE UPDATE OR DELETE ON campus_events
      FOR EACH ROW EXECUTE FUNCTION reject_campus_event_write();
  `);

  await knex.raw(inventoryGuard(INVENTORY_GUARD_WITH_DOOR));
  await knex.raw(assignmentGuard(ASSIGNMENT_GUARD_WITH_DOOR));
}

export async function down(knex: Knex): Promise<void> {
  // Each guard goes back to the body this migration replaced, and the two new functions go with it.
  await knex.raw(inventoryGuard(INVENTORY_REFUSAL));
  await knex.raw(assignmentGuard(ASSIGNMENT_REFUSAL));

  await knex.raw(`
    DROP TRIGGER IF EXISTS id_print_events_is_append_only ON id_print_events;

    CREATE TRIGGER id_print_events_is_append_only
      BEFORE UPDATE OR DELETE ON id_print_events
      FOR EACH ROW EXECUTE FUNCTION reject_append_only_write();

    DROP FUNCTION IF EXISTS reject_print_event_write();
  `);

  await knex.raw(`
    DROP TRIGGER IF EXISTS campus_events_is_append_only ON campus_events;

    CREATE TRIGGER campus_events_is_append_only
      BEFORE UPDATE OR DELETE ON campus_events
      FOR EACH ROW EXECUTE FUNCTION reject_append_only_write();

    DROP FUNCTION IF EXISTS reject_campus_event_write();
  `);
}
