import type { Knex } from 'knex';

/**
 * Phase 6D Group 1: the RFID card register.
 *
 * `rfid_cards` says which pieces of plastic the institution owns and what happened to each one.
 * It is deliberately not a table about students, about ID cards, or about readers: a card exists
 * before anyone holds it, keeps existing after the last assignment to it ends, and is described
 * here by the only identifier that was ever guaranteed to be unique on it - the normalised UID.
 * The relationship between one of these rows and a person lives in `rfid_assignments`, in the next
 * migration, because that relationship starts and ends and the card does not.
 *
 * The table is written as raw SQL because the rules that make it useful are the ones Knex's schema
 * builder cannot express: a named unique constraint the application can address by name, and
 * statement-level triggers. See `knex-config.ts` for the same reason on every other migration here.
 *
 * The decisions this migration encodes:
 *
 * - **A UID is never reused, and uniqueness is a constraint the application can name.**
 *   `ON CONSTRAINT rfid_cards_uid_normalized_unique` is how the registration path (G2) says "this
 *   UID already exists" without guessing what PostgreSQL chose to call the index, so the name is
 *   declared rather than inferred. An unnamed inline UNIQUE would be auto-named `…_key` and the
 *   `ON CONSTRAINT` clause would then fail at run time with 42704 - a bug invisible to every
 *   text-based test.
 * - **The five inventory statuses are the whole lifecycle, and three of them are terminal.**
 *   `in_stock -> assigned` is the only beginning; `lost`, `retired` and `voided` are ends. Nothing
 *   here models a reader, a frequency, or a card type, because requirement 12 forbids assuming the
 *   hardware - the only thing this table can honestly say about a card is what it has been told.
 * - **Attribution survives the person, and only the person.** `registered_by` is nullable with
 *   `SET NULL`, and `registered_by_role` is not, so an administrator leaving the institution takes
 *   their name out of the record and not the record itself. `registered_at` has no DEFAULT for the
 *   same reason `released_at` has none in 6B-A: a column default would date every card this table
 *   gains, including cards registered before the rule existed.
 * - **There is no `INSERT` trigger on this table, and there must never be one.** Registration is an
 *   `INSERT ... ON CONSTRAINT ... DO NOTHING`, and a skipped insert still fires a BEFORE INSERT row
 *   trigger - a guard attached there would refuse a statement that wrote no row at all, turning a
 *   normal concurrent loss into a 500. Attribution at registration time is therefore the service's
 *   job in G2. The role CHECK below is what the database can say about it without a trigger.
 *
 * What the guards refuse, stated once here and enforced in the functions below:
 * `DELETE` at any depth, `TRUNCATE` while the table holds evidence, any change to `id`, `created_at`,
 * `uid_normalized`, or the `registered_*` trio (except a referential action blanking
 * `registered_by`), and any step out of a terminal status.
 *
 * Two things a reader should not mistake for accidents:
 *
 * - `reject_rfid_inventory_write` fires **before** `rfid_cards_set_updated_at`, because PostgreSQL
 *   orders same-event row triggers alphabetically by trigger name and `r` precedes `s`. The
 *   consequence is that the guard cannot see the `updated_at` the stamping trigger is about to
 *   write, so `updated_at` is excluded from its comparison. That exclusion is load-bearing, not
 *   tidiness: an `ON DELETE SET NULL` from `users` legitimately advances it.
 * - The comparison is **fail-closed**. The guard asks the row what changed, over the live rowtype,
 *   and refuses anything outside a named whitelist. A column added by a future widening migration
 *   is therefore unprotected by default and will break ordinary UPDATEs until someone edits this
 *   whitelist on purpose - which is the intended cost, and the reason AD-16 requires an explicit
 *   source review of any new trigger function rather than trusting the inventory alone.
 *
 * `pg_trigger_depth()` says that a statement ran inside another trigger. It does not say which
 * trigger, and it does not distinguish a direct `TRUNCATE` from one reached by `CASCADE`: measured
 * as 1 on both paths. Nothing below uses it for attribution, and the truncate guards name their own
 * table in their own message for exactly that reason.
 */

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

      -- Terminal is terminal. lost never returns to stock, and a retired or voided card is not
      -- re-entered into the register.
      IF OLD.stock_status IN ('lost', 'retired', 'voided')
         AND NEW.stock_status <> OLD.stock_status THEN
        RAISE EXCEPTION
          'a % card is not given another status; the successor event belongs to a new row, not to this one',
          OLD.stock_status
          USING ERRCODE = 'check_violation';
      END IF;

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
  `);

  await knex.raw(`
    -- Its own function, inspecting its own table. One shared function attached to both RFID tables
    -- would report the wrong relation and would be a single point of failure for two rules; the
    -- approved design forbids it.
    CREATE OR REPLACE FUNCTION reject_rfid_inventory_truncate() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF EXISTS (SELECT 1 FROM rfid_cards) THEN
        RAISE EXCEPTION
          'rfid_cards holds registered-card evidence and cannot be truncated. Retire or void the cards instead.'
          USING ERRCODE = 'check_violation';
      END IF;

      -- Empty means there is no evidence to destroy, which is the only case this covers: the test
      -- harness truncates the whole schema, and it must keep working while the RFID tables are empty.
      RETURN NULL;
    END;
    $fn$;
  `);

  await knex.raw(`
    CREATE TABLE rfid_cards (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- Canonical hex, produced by shared/src/rfid-uid.ts and never edited here. Rule 6: a UID that
      -- has been registered is not handed to a second card, ever.
      uid_normalized text NOT NULL,

      -- Named stock_status and not status, on purpose: rfid_assignments.status is a different
      -- vocabulary that happens to contain the same word assigned, and a row that says which one
      -- it means is a row that cannot be misread by a later join.
      stock_status   text NOT NULL DEFAULT 'in_stock',

      -- Registration: who put this card in the register, and in what capacity. registered_at and
      -- registered_by_role are required; registered_by is nullable so that the person leaving
      -- does not take the registration with it.
      registered_at       timestamptz NOT NULL,
      registered_by       uuid REFERENCES users (id) ON DELETE SET NULL,
      registered_by_role  text,

      -- Retirement is the only inventory event this table attributes. Loss is attributed on the
      -- assignment - reporting a loss is a statement about a card someone was holding - and a void
      -- is the office's own decision about a card it can no longer stand behind, which leaves no
      -- per-row evidence to record.
      retired_at          timestamptz,
      retired_by          uuid REFERENCES users (id) ON DELETE SET NULL,
      retired_by_role     text,

      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT rfid_cards_uid_normalized_unique UNIQUE (uid_normalized),

      CONSTRAINT rfid_cards_stock_status_valid CHECK (
        stock_status IN ('in_stock', 'assigned', 'lost', 'retired', 'voided')
      ),

      -- No registered_by_role_valid CHECK beside this one: the rule below settles the column's
      -- whole domain in every row, and a second constraint would be a copy of a fact one writer owns.
      CONSTRAINT rfid_cards_registered_by_role_admin CHECK (
        registered_by_role IS NOT DISTINCT FROM 'admin'
      ),

      -- Retirement is a claim about a card and a moment and an office, or it is not a record. Null-safe
      -- throughout: a CHECK passes on anything that is not FALSE, and NULL = 'admin' is NULL, so the
      -- plain operator would excuse a retired card with no capacity at all.
      CONSTRAINT rfid_cards_retired_pairing CHECK (
        (stock_status = 'retired'
           AND retired_at IS NOT NULL
           AND retired_by_role IS NOT DISTINCT FROM 'admin')
        OR
        (stock_status <> 'retired'
           AND retired_at IS NULL
           AND retired_by IS NULL
           AND retired_by_role IS NULL)
      )
    );

    CREATE TRIGGER rfid_cards_reject_write
      BEFORE UPDATE OR DELETE ON rfid_cards
      FOR EACH ROW EXECUTE FUNCTION reject_rfid_inventory_write();

    CREATE TRIGGER rfid_cards_set_updated_at
      BEFORE UPDATE ON rfid_cards
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    CREATE TRIGGER rfid_cards_reject_truncate
      BEFORE TRUNCATE ON rfid_cards
      FOR EACH STATEMENT EXECUTE FUNCTION reject_rfid_inventory_truncate();

    COMMENT ON TABLE rfid_cards IS 'The institution''s RFID card register: one row per physical card, from registration to a terminal status. Never edited, never deleted, never truncated while it holds evidence.';
    COMMENT ON CONSTRAINT rfid_cards_uid_normalized_unique ON rfid_cards IS 'Rule 6: a registered UID is never reused. Named so the registration path can address it with ON CONSTRAINT instead of inferring an auto-generated name.';
    COMMENT ON COLUMN rfid_cards.uid_normalized IS 'Canonical hex from shared/src/rfid-uid.ts - separators and prefixes removed, upper-cased. What a reader reports and what the register stores are the same string, or the uniqueness rule is decoration.';
    COMMENT ON COLUMN rfid_cards.stock_status IS 'in_stock | assigned | lost | retired | voided. assigned means an assignment row holds it; lost, retired and voided are terminal and nothing returns a card to stock.';
    COMMENT ON COLUMN rfid_cards.registered_at IS 'When the card entered the register, equal to the registering transaction''s start clock. No DEFAULT: a column default would date cards this table gains as well as cards this office registers.';
    COMMENT ON COLUMN rfid_cards.registered_by IS 'NULL after that person''s row is gone, or for a registration nobody could name; registered_by_role keeps the capacity. No index, matching every committed actor column.';
    COMMENT ON COLUMN rfid_cards.retired_at IS 'Set once, by the statement that moves stock_status to retired, and never rewritten. NULL on every card the office has not retired.';
    COMMENT ON COLUMN rfid_cards.retired_by IS 'Who retired the card. Nullable with SET NULL for the same reason as registered_by: an administrator''s departure is not a reason to lose the fact that a card was retired.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  // The guard reads this table only. `rfid_assignments` is gone by the time Knex reaches this
  // rollback - it rolls back in reverse order - so a symmetric check here would fail with 42P01 on a
  // dropped relation instead of refusing to destroy evidence. The previous migration's own guard is
  // what refuses when either table holds rows.
  await knex.raw(`
    DO $do$
    BEGIN
      IF EXISTS (SELECT 1 FROM rfid_cards) THEN
        RAISE EXCEPTION
          'rfid_cards holds % row(s) of card evidence; the RFID register is not rollback-able once it has been used.',
          (SELECT count(*) FROM rfid_cards)
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;
  `);

  await knex.raw(`
    DROP TRIGGER IF EXISTS rfid_cards_reject_truncate ON rfid_cards;
    DROP TRIGGER IF EXISTS rfid_cards_set_updated_at ON rfid_cards;
    DROP TRIGGER IF EXISTS rfid_cards_reject_write ON rfid_cards;
    DROP TABLE IF EXISTS rfid_cards;
    DROP FUNCTION IF EXISTS reject_rfid_inventory_truncate();
    DROP FUNCTION IF EXISTS reject_rfid_inventory_write();
  `);
}
