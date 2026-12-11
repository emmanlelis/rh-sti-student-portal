import type { Knex } from 'knex';

/**
 * The office's seventh word for a piece of plastic, and the loosening of one of the six it already
 * had (owner's ruling of 2026-11-23: the status list had grown past what the screen could explain).
 *
 * **`disabled` is a live card with the current switched off.** It is reached only from `assigned` and
 * left only for `assigned`: the student stays named on the plastic, the ledger row stays live, and
 * both partial unique indexes keep holding that student's one credential and that card's one live row.
 * It is therefore not a fourth way an assignment ends - retirement, loss and replacement are the
 * endings, and any of them can be acted on a disabled card - and it is not the account's
 * `deactivated`, which is a different object in a different table. Both edges are in the guard below:
 * `assigned` is the only way in, and `assigned`, `retired` and `lost` are the only ways out. Going out
 * onto the shelf is the one move that would leave a live ledger row naming a card the register claims
 * it still has, so the database refuses it rather than the service alone.
 *
 * **`lost` stops being an ending.** The same ruling says a card found again goes back on the shelf, so
 * `lost` now has exactly one exit - to `in_stock`, by the mark-found write - and `retired` and
 * `voided` are the two states from which nothing moves a card. This is the part of the ruling that
 * cannot live in the service alone: `reject_rfid_inventory_write` froze `lost` beside `retired` and
 * `voided`, and a guard that refuses the UPDATE the office asked for is worth more than a writer that
 * remembers not to attempt it.
 *
 * **What is deliberately NOT here:**
 *
 * - No new columns. The mutable whitelist already carries `stock_status`, and a disabled card has no
 *   metadata the card table would need - unlike a retirement, which is attributed and timed, switching
 *   a credential off is a decision the office takes again and again and records once, on the row.
 * - No data rewrite. Every existing card keeps its status; the office disables what it wants off.
 * - No change to `rfid_cards_retired_pairing`. Its arms read `stock_status = 'retired'` and
 *   `stock_status <> 'retired'`, and a disabled card falls in the second arm exactly as stock does.
 *
 * `down()` puts the six words and the frozen `lost` back, and PostgreSQL validates the constraint on
 * the way in - so a rollback after any card has been disabled fails with `23514` rather than quietly
 * re-labelling plastic the office switched off. That is the same shape every widening here rolls back.
 */

const WIDENED_CHECK = `CHECK (
        stock_status IN ('in_stock', 'visitor_pass', 'assigned', 'disabled', 'lost', 'retired', 'voided')
      )`;

/** What `20261123000006_rfid_visitor_pass.ts` left behind, restored verbatim on the way down. */
const PREVIOUS_CHECK = `CHECK (
        stock_status IN ('in_stock', 'visitor_pass', 'assigned', 'lost', 'retired', 'voided')
      )`;

const UPDATED_COMMENT =
  'in_stock | visitor_pass | assigned | disabled | lost | retired | voided. assigned means a live assignment row holds it, and disabled is the same assignment with the credential switched off. in_stock is the only assignable plastic; visitor_pass is unissued plastic kept for the front desk. retired and voided are terminal and kill the UID for good; lost has one exit, the mark-found write back to in_stock.';

const RESTORED_COMMENT =
  'in_stock | visitor_pass | assigned | lost | retired | voided. assigned means an assignment row holds it; lost, retired and voided are terminal and nothing returns a card to stock. visitor_pass is unissued plastic the office keeps for visitors: it retires and voids like in_stock and, unlike in_stock, is never assignable to a student.';

/**
 * The inventory guard as `20261112000001_rfid_cards.ts` wrote it, with its one frozen-status block
 * replaced by three narrower ones. The deletion-branch, the changed-columns computation, the
 * referential-depth allowance, the mutable whitelist and the retirement-metadata rules are
 * byte-for-byte what they were: this file changes which statuses are frozen and which moves between
 * the rest are legal, and nothing else about what may be edited.
 */
function inventoryGuard(frozenLost: boolean): string {
  const terminalBlock = frozenLost
    ? `      -- Terminal is terminal. lost never returns to stock, and a retired or voided card is not
      -- re-entered into the register.
      IF OLD.stock_status IN ('lost', 'retired', 'voided')
         AND NEW.stock_status <> OLD.stock_status THEN
        RAISE EXCEPTION
          'a % card is not given another status; the successor event belongs to a new row, not to this one',
          OLD.stock_status
          USING ERRCODE = 'check_violation';
      END IF;`
    : `      -- Two endings are final. A retired or voided card is never given another status, and neither
      -- is re-entered into the register by the UID it still carries.
      IF OLD.stock_status IN ('retired', 'voided')
         AND NEW.stock_status <> OLD.stock_status THEN
        RAISE EXCEPTION
          'a % card is not given another status; the successor event belongs to a new row, not to this one',
          OLD.stock_status
          USING ERRCODE = 'check_violation';
      END IF;

      -- A lost card has exactly one way back, and it is the shelf. Whatever else an office might do
      -- with found plastic, it does it after the mark-found write: assignment, retirement and voiding
      -- are refused here, from the lost state, rather than left to the service to remember.
      IF OLD.stock_status = 'lost' AND NEW.stock_status <> 'in_stock' THEN
        RAISE EXCEPTION
          'a lost card returns to in_stock or stays lost; it is not assigned, retired or voided from the lost state'
          USING ERRCODE = 'check_violation';
      END IF;

      -- A disabled card is a live card with the current switched off, and both of its edges are the
      -- same fact read from either side. It is entered from 'assigned' alone - plastic nobody holds is
      -- not switched off, it is put away - and it leaves for the endings that live assignment already
      -- permits: back into service, superseded and retired, or lost. Never straight onto the shelf,
      -- because the row that names this card stays live while it is disabled.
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
      END IF;`;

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

      -- What did this statement actually change, over the live rowtype and not over a list I
      -- wrote by hand? updated_at is the only exclusion, because the stamping trigger has not
      -- run yet when this one does.
      SELECT coalesce(array_agg(k), '{}'::text[])
        INTO changed
        FROM jsonb_object_keys(to_jsonb(OLD)) AS k
       WHERE k <> 'updated_at'
         AND (to_jsonb(OLD) -> k) IS DISTINCT FROM (to_jsonb(NEW) -> k);

      IF pg_trigger_depth() > 1 THEN
        -- A referential action: one attribution column, going from named to anonymous. Anything
        -- else at this depth - a blanked UID, an rewritten link, two columns in one pass - is
        -- refused, and cardinality = 1 is what makes it singular.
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

      -- An authored UPDATE. id, created_at, uid_normalized, registered_* and
      -- stock_status's history are immutable because they are absent from this list, not because
      -- something else says so.
      IF NOT changed <@ ARRAY['stock_status', 'retired_at', 'retired_by', 'retired_by_role'] THEN
        RAISE EXCEPTION
          'rfid_cards columns are not editable once written (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

${terminalBlock}

      -- Retirement metadata is written once, by the statement that retires the card, and never
      -- revised afterwards.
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
    ALTER TABLE rfid_cards DROP CONSTRAINT rfid_cards_stock_status_valid;
    ALTER TABLE rfid_cards ADD CONSTRAINT rfid_cards_stock_status_valid ${WIDENED_CHECK};

    COMMENT ON COLUMN rfid_cards.stock_status IS '${UPDATED_COMMENT}';
  `);

  await knex.raw(inventoryGuard(false));
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(inventoryGuard(true));

  await knex.raw(`
    ALTER TABLE rfid_cards DROP CONSTRAINT rfid_cards_stock_status_valid;
    ALTER TABLE rfid_cards ADD CONSTRAINT rfid_cards_stock_status_valid ${PREVIOUS_CHECK};

    COMMENT ON COLUMN rfid_cards.stock_status IS '${RESTORED_COMMENT}';
  `);
}
