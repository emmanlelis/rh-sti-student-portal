import type { Knex } from 'knex';

/**
 * The buttons the office actually has, and the two edges that had to move for them (owner's ruling of
 * 2026-11-24, which REVERSES two of the edges `20261123000007` wrote the day before).
 *
 * The inventory row now offers the same four writes - Lost, Retire, Disable, Void - to every card that
 * still has a future, and one write to each card that does not: Recover for `lost`, Re-instate for
 * `disabled` and `voided`. `retired` is the only status with no button at all. Three edges follow from
 * that, and all three belong to the database rather than to the service:
 *
 * **`voided` stops being terminal and gains exactly one exit, to `in_stock`.** Yesterday's file said a
 * void "is not given another status" because it read the void as a fact about the plastic. The owner
 * reads it as a decision about the office's own confidence in it, and a decision can be corrected: a
 * card voided by mistake goes back on the shelf under the same UID, which is the honest record - a new
 * row would claim a second piece of plastic exists. `retired` keeps its terminal block on its own,
 * because a retirement is attributed and timed, and an office that takes one back would have to
 * un-write a name and a date from a row whose whole point is that they were fixed.
 *
 * **`disabled` becomes a switch that can sit on shelf plastic, and its way out is the shelf.** Two
 * edges from yesterday reverse here. In: a spare card and a visitor's pass can be switched off as well
 * as a worn one, because the office wants a drawer of plastic it has decided not to hand out, and the
 * row that says so is the same row. Out: a disabled card returns to `in_stock` rather than to
 * `assigned`, which is what Re-instate means - the plastic comes back available to *somebody*, not
 * necessarily to the student it was cut for. The live ledger row that names a disabled card is closed
 * by the same write, as a retirement, so the move cannot leave a credential pointing at spare stock;
 * that is why the edge is safe to open even though the reason yesterday's file closed it - "the row
 * that names this card stays live while it is disabled" - still holds. `disabled -> assigned` is gone
 * from the out-set: no writer produces it any more, and an edge nothing walks is documentation that
 * lies about the surface.
 *
 * **`lost` keeps the single exit it was given yesterday**, and `retired` stays the only status that is
 * frozen on both sides.
 *
 * **What is deliberately NOT here:**
 *
 * - No CHECK change. The seven words `20261123000007` widened the domain to are the seven this screen
 *   uses; only which moves between them are legal, and that is the guard's business.
 * - No new columns. Re-instate writes `stock_status` alone, and the ledger ending it carries reuses
 *   `rfid_assignments.retired_*`, which the retirement write already owns.
 * - No change to `rfid_cards_retired_pairing`. Its arms read `= 'retired'` and `<> 'retired'`, and a
 *   reinstated card - which never had the trio, because neither a void nor a disable writes one - falls
 *   in the second arm exactly as stock does.
 * - No data rewrite. Every card keeps its status; only the moves change.
 *
 * `down()` puts yesterday's guard back byte for byte. It cannot fail on rows the new writes produced -
 * a card reinstated from `voided` sits in `in_stock`, which the old guard permits as a source - but a
 * card currently `disabled` on the shelf does fail it, which is the correct outcome: the old rules
 * cannot describe plastic the office switched off without a holder.
 */

/** The guard as `20261123000007_rfid_card_disabled.ts` left it, restored verbatim on the way down. */
function previousGuard(): string {
  return `
    CREATE OR REPLACE FUNCTION reject_rfid_inventory_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      changed text[];
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
          'rfid_cards is a register of evidence: a card that exists is retired or voided, never deleted.'
          USING ERRCODE = 'check_violation';
      END IF;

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

      -- Two endings are final. A retired or voided card is never given another status, and neither
      -- is re-entered into the register by the UID it still carries.
      IF OLD.stock_status IN ('retired', 'voided')
         AND NEW.stock_status <> OLD.stock_status THEN
        RAISE EXCEPTION
          'a % card is not given another status; the successor event belongs to a new row, not to this one',
          OLD.stock_status
          USING ERRCODE = 'check_violation';
      END IF;

      IF OLD.stock_status = 'lost' AND NEW.stock_status <> 'in_stock' THEN
        RAISE EXCEPTION
          'a lost card returns to in_stock or stays lost; it is not assigned, retired or voided from the lost state'
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.stock_status = 'disabled' AND OLD.stock_status <> 'assigned' THEN
        RAISE EXCEPTION
          'only a card a student holds can be disabled; a % card is put away, not switched off',
          OLD.stock_status
          USING ERRCODE = 'check_violation';
      END IF;
      IF OLD.stock_status = 'disabled'
         AND NEW.stock_status NOT IN ('assigned', 'retired', 'lost') THEN
        RAISE EXCEPTION
          'a disabled card returns to service, is retired or is lost; the live assignment it carries will not let it be stock again'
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
    $fn$;
  `;
}

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION reject_rfid_inventory_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      changed text[];
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
          'rfid_cards is a register of evidence: a card that exists is retired or voided, never deleted.'
          USING ERRCODE = 'check_violation';
      END IF;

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
    $fn$;
  `);

  await knex.raw(`
    COMMENT ON COLUMN rfid_cards.stock_status IS 'in_stock | visitor_pass | assigned | disabled | lost | retired | voided. assigned means a live assignment row holds it. disabled is the switch off: worn plastic keeps its live assignment until the reinstate write closes it, shelf plastic has no assignment to close. in_stock is the only assignable plastic; visitor_pass is unissued plastic kept for the front desk. lost, voided and disabled each have exactly one way back, and it is in_stock; retired is the only terminal status, and its UID is spent.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(previousGuard());

  await knex.raw(`
    COMMENT ON COLUMN rfid_cards.stock_status IS 'in_stock | visitor_pass | assigned | disabled | lost | retired | voided. assigned means a live assignment row holds it, and disabled is the same assignment with the credential switched off. in_stock is the only assignable plastic; visitor_pass is unissued plastic kept for the front desk. retired and voided are terminal and kill the UID for good; lost has one exit, the mark-found write back to in_stock.';
  `);
}
