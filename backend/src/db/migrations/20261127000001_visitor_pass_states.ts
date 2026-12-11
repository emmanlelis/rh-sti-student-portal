import type { Knex } from 'knex';

/**
 * VP-2: the visitor book learns what happened to the pass.
 *
 * `20261126000001_campus_monitoring.ts` cut the table with a window and no state, on the reasoning
 * that a pass which is not current is simply outside its window - and while nothing could write to the
 * book, that was the whole truth. Once the desk can register a visitor, three different endings appear
 * that the window cannot tell apart: a visit that overran its booking, a pass handed back at the
 * counter, and a pass the office cancelled by name. The first is a fact about the clock; the other two
 * are decisions, made by a person, that a screen has to show and a gate has to honour. Storing them by
 * shortening `valid_until` would destroy the difference the owner's brief of 2026-11-27 asks for, and
 * would rewrite the visit itself: a returned pass was booked until six, whatever the desk did at four.
 *
 * **The three columns, and why they are not one.** `status` is the desk's word for where the pass
 * stands - `active`, `returned`, `revoked`. `closed_at` is when it stopped, and it exists because
 * "who is on site now" is a question with a timestamp in the answer. `closed_by` / `closed_by_role`
 * attribute the decision the same way `issued_by` / `issued_by_role` attributes the issue, because a
 * revoked pass is an accusation about somebody's plastic and the office needs to know who said so.
 *
 * **`returned` and `revoked` are both endings and neither is the other.** A returned pass means the
 * card is back in the drawer, which is the fact the RFID register cares about; a revoked one means it
 * walked out in a pocket, which is the fact it does not. Collapsing them into a single `closed` value
 * would make the register's next move - re-issue, or retire the UID - something the book can no longer
 * answer, and the gate's refusal sentence would have to say "no longer valid" about plastic that is
 * ready for the next visitor.
 *
 * **The gate gets a seventh word.** `campus_events.refusal` has admitted `pass_expired` since the
 * register was cut, and after this migration a closed pass is not an expired one: an expired pass is a
 * visit that overran and the desk waits for the person to come out, while a closed pass is a decision
 * already taken. The CHECK below is widened rather than replaced elsewhere so that the log's domain
 * stays the single place the refusals are enumerated, and `down()` puts the six back - which is why it
 * refuses to roll back over a `pass_closed` row rather than letting PostgreSQL invalidate the
 * constraint it is asked to restore.
 *
 * **One card, one open pass.** `visitors_one_active_per_card` is a partial unique index, and it is the
 * database's version of the front desk's rule that the plastic has to come back before it goes out
 * again. Without it, `campus/repository.ts` reading `ORDER BY valid_from DESC` would quietly let a
 * second booking override the first: the older visitor's card would open the door for the newer
 * visitor's name, and the book would show both. The base migration deliberately left
 * `rfid_card_id` non-unique - a card re-issued next term is a different visit - and this index keeps
 * that while making "next term" begin after "this visit" ends. It is partial, and therefore immutable
 * in its predicate, because `valid_until > now()` cannot appear in an index (the 42P17 the
 * `refresh_tokens_live_idx` comment records).
 *
 * **No data rewrite.** Every existing row becomes `active` through the column default, including the
 * rows whose windows have long since closed. That is the honest reading: nobody at a desk ever closed
 * them, and the gate already refuses a lapsed window as `pass_expired`. A migration that stamped
 * `returned` onto them would be inventing an office act - and inventing the one act that tells the
 * register the plastic is back in the drawer.
 *
 * **The book is written once.** `reject_visitor_pass_write` restricts an authored update to the four
 * closing columns, requires them to be written in the statement that changes the state, and refuses any
 * update at all to a closed row. A receptionist who mistyped a name revokes the pass and cuts a new
 * one; a pass is not edited after the visit it describes, because the gate acted on what was written.
 * `issued_by` and `closed_by` keep their `ON DELETE SET NULL` - a departed staff member's account must
 * not be blocked by the book - so the guard allows exactly one column blanked at referential depth, in
 * the shape `reject_rfid_inventory_write` already uses. Deletion is not guarded: `campus_events` holds
 * the passage either way, and a visitor's personal record is the one thing in this schema a school may
 * be asked to remove.
 */

/** The refusal domain as `20261126000001` wrote it, restored verbatim on the way down. */
const PREVIOUS_REFUSAL_CHECK = `CHECK (
        refusal IS NULL
        OR refusal IN ('unknown_card', 'card_inactive', 'card_lost', 'no_holder', 'pass_expired', 'duplicate')
      )`;

/** The same domain with the seventh word, in the order `CAMPUS_REFUSALS` lists them. */
const WIDENED_REFUSAL_CHECK = `CHECK (
        refusal IS NULL
        OR refusal IN ('unknown_card', 'card_inactive', 'card_lost', 'no_holder', 'pass_expired', 'pass_closed', 'duplicate')
      )`;

const ORIGINAL_REFUSAL_COMMENT =
  'unknown_card | card_inactive | card_lost | no_holder | pass_expired. duplicate is never stored - see campus_events_duplicate_not_recorded.';

const UPDATED_REFUSAL_COMMENT =
  'unknown_card | card_inactive | card_lost | no_holder | pass_expired | pass_closed. duplicate is never stored - see campus_events_duplicate_not_recorded.';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE visitors
      ADD COLUMN status         text NOT NULL DEFAULT 'active',
      ADD COLUMN closed_at      timestamptz,
      ADD COLUMN closed_by      uuid REFERENCES users (id) ON DELETE SET NULL,
      ADD COLUMN closed_by_role text;

    ALTER TABLE visitors ADD CONSTRAINT visitors_status_domain CHECK (
      status IN ('active', 'returned', 'revoked')
    );

    -- The state and the moment arrive and go together, in both directions, so that a row cannot be
    -- closed without a time or open with one.
    ALTER TABLE visitors ADD CONSTRAINT visitors_state_pairing CHECK (
      (status = 'active' AND closed_at IS NULL)
      OR (status <> 'active' AND closed_at IS NOT NULL)
    );

    -- Written once, and only ever by an admin. The arm reads from the state, never from closed_by, so
    -- the SET NULL above cannot violate it years after the close.
    ALTER TABLE visitors ADD CONSTRAINT visitors_closed_by_role_admin CHECK (
      status = 'active' OR closed_by_role IS NOT DISTINCT FROM 'admin'
    );

    CREATE UNIQUE INDEX visitors_one_active_per_card ON visitors (rfid_card_id) WHERE status = 'active';

    COMMENT ON COLUMN visitors.status IS 'active | returned | revoked. The desk''s word for where the pass stands, and the only one the gate opens for. A lapsed window is not a state: it is a pass that is still active and no longer current.';
    COMMENT ON COLUMN visitors.closed_at IS 'The moment the pass stopped, from the server''s clock, written with the state that closed it and never rewritten. NULL while the pass is active.';
    COMMENT ON COLUMN visitors.closed_by IS 'The admin who returned or revoked the pass. SET NULL on an account deletion: the ending happened, and it does not depend on the account that recorded it still existing.';
    COMMENT ON COLUMN visitors.closed_by_role IS 'The capacity the close was written in, snapshotted as issued_by_role is. Only ''admin''.';
  `);

  // The state machine as the database sees it: two arms, one of which can never be left. The `changed`
  // computation, the referential allowance and the `$fn$` quoting follow `reject_rfid_inventory_write`
  // on purpose - a guard an office cannot read in ten seconds is a guard somebody eventually works
  // around from psql, and two functions that refuse a write for the same reason should look alike.
  await knex.raw(`
    CREATE OR REPLACE FUNCTION reject_visitor_pass_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      changed text[];
    BEGIN
      -- What did this statement actually change, read off the rowtype rather than a list written by
      -- hand? updated_at is excluded because the stamping trigger is not what the desk asked for.
      SELECT coalesce(array_agg(k), '{}'::text[])
        INTO changed
        FROM jsonb_object_keys(to_jsonb(OLD)) AS k
       WHERE k <> 'updated_at'
         AND (to_jsonb(OLD) -> k) IS DISTINCT FROM (to_jsonb(NEW) -> k);

      IF pg_trigger_depth() > 1 THEN
        -- A referential action: one attribution column, going from named to anonymous. Anything else
        -- at this depth is an authored write arriving through a trigger, and is refused.
        IF cardinality(changed) = 1
           AND ((changed[1] = 'issued_by'
                   AND OLD.issued_by IS NOT NULL AND NEW.issued_by IS NULL)
                 OR (changed[1] = 'closed_by'
                   AND OLD.closed_by IS NOT NULL AND NEW.closed_by IS NULL)) THEN
          RETURN NEW;
        END IF;

        RAISE EXCEPTION
          'visitors may only be edited by the desk; a referential action may blank exactly one of issued_by or closed_by (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- The name, the host, the purpose, the pass and the window are the visit. They are written when
      -- it is booked and read back ever after, which is the whole reason the book exists.
      IF NOT changed <@ ARRAY['status', 'closed_at', 'closed_by', 'closed_by_role'] THEN
        RAISE EXCEPTION
          'a visitor record is not rewritten once issued (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- An ending is an ending. Reopening a pass would make every gate refusal written after the close
      -- a lie about a card that was in fact still valid.
      IF OLD.status <> 'active' THEN
        RAISE EXCEPTION
          'a % pass is not edited: the book keeps the visit as it ended',
          OLD.status
          USING ERRCODE = 'check_violation';
      END IF;

      -- The state moves, or nothing does. A write that touched the closing columns without closing the
      -- pass would leave an open pass stamped with the time it was closed.
      IF 'status' <> ALL(changed) THEN
        RAISE EXCEPTION
          'an open pass is closed in the statement that changes its state (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- Every ending is attributed and timed as it is written, in one statement, so that no row can be
      -- left closed by somebody the book cannot name. closed_by is nullable because deleting the
      -- account that wrote it is allowed; being absent at the moment of writing is not.
      IF NEW.closed_at IS NULL OR NEW.closed_by IS NULL OR NEW.closed_by_role IS NULL THEN
        RAISE EXCEPTION
          'closing a pass names when, who and in what capacity; one of them is missing'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END;
    $fn$;
  `);

  await knex.raw(`
    CREATE TRIGGER reject_visitor_pass_write
      BEFORE UPDATE ON visitors
      FOR EACH ROW EXECUTE FUNCTION reject_visitor_pass_write();

    -- The table has carried an updated_at column since the register was cut and no trigger to fill it,
    -- because nothing could write to the book. Now the desk can.
    CREATE TRIGGER visitors_set_updated_at
      BEFORE UPDATE ON visitors
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  `);

  await knex.raw(`
    ALTER TABLE campus_events DROP CONSTRAINT campus_events_refusal_domain;
    ALTER TABLE campus_events ADD CONSTRAINT campus_events_refusal_domain ${WIDENED_REFUSAL_CHECK};

    COMMENT ON COLUMN campus_events.refusal IS '${UPDATED_REFUSAL_COMMENT}';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $do$
    DECLARE
      closed bigint;
      refused bigint;
    BEGIN
      SELECT count(*) INTO closed FROM visitors WHERE status <> 'active';
      SELECT count(*) INTO refused FROM campus_events WHERE refusal = 'pass_closed';

      IF closed > 0 OR refused > 0 THEN
        RAISE EXCEPTION
          'the visitor book has closed % pass(es) and the register has refused % tap(s) as pass_closed; a book that has been kept is not rolled back.',
          closed, refused
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;
  `);

  await knex.raw(`
    ALTER TABLE campus_events DROP CONSTRAINT campus_events_refusal_domain;
    ALTER TABLE campus_events ADD CONSTRAINT campus_events_refusal_domain ${PREVIOUS_REFUSAL_CHECK};

    COMMENT ON COLUMN campus_events.refusal IS '${ORIGINAL_REFUSAL_COMMENT}';

    DROP TRIGGER IF EXISTS visitors_set_updated_at ON visitors;
    DROP TRIGGER IF EXISTS reject_visitor_pass_write ON visitors;
    DROP FUNCTION IF EXISTS reject_visitor_pass_write();
    DROP INDEX IF EXISTS visitors_one_active_per_card;

    ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_closed_by_role_admin;
    ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_state_pairing;
    ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_status_domain;
    ALTER TABLE visitors
      DROP COLUMN closed_by_role,
      DROP COLUMN closed_by,
      DROP COLUMN closed_at,
      DROP COLUMN status;
  `);
}
