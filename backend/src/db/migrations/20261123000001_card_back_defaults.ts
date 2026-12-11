import type { Knex } from 'knex';

/**
 * The school's own back of the card, kept once instead of typed onto every card.
 *
 * The migration beside it gives each `id_records` row a Principal, a grid and a stroke list, and every
 * one of those columns means *the school's standing answer* when it is NULL. Until this table existed
 * that phrase had nothing behind it: the standing Principal and the standing two years were constants
 * in the print desk's source, and the standing signature was a sentence in a comment. So the office
 * signed the same name four hundred times. This is the row those NULLs point at.
 *
 * **Three facts, chosen by the office, and only three.** The Principal's ink and the Officer in
 * Charge's ink are the two a person used to draw per card. The grid joins them because a term begins
 * for the whole school at once - `Grade 11 - 2027-2028` is not a decision about a student - and typing
 * it once here is the difference between a new term costing one minute and costing the queue. The
 * Principal's *name* is deliberately absent. It is a word on a card rather than a mark the office
 * makes at the desk, it already has a home in `CARD_BACK.signatory`, and moving it in here would mean
 * a school that renames an officer has to open this panel to find out why the cards did not change.
 *
 * **One row, and the database is what keeps it to one.** `id` is an `integer` primary key whose only
 * legal value is `1`, so there is no second standing signature to choose between, no ordering to
 * agree on and no `LIMIT 1` that could read the wrong half of a mistake. The writer relies on that
 * key: it upserts on `id`, which is why a school that has never opened the panel has no row here at
 * all rather than an empty one - absence and emptiness are the same answer to the card, and the table
 * does not have to be seeded to be correct on the day it is created.
 *
 * **The ink is stored the way a card stores it.** Same JSON array of pen strokes, same fractions of
 * the pad that drew them, same path data replaying them at whichever box they print into - the
 * Principal's over the rule on the signatory band, the OIC's centred across the two Initials columns
 * of the school-year band. `card-back.ts` owns that vocabulary and does not care whose hand made it,
 * which is why one type covers three columns and why a signature the office drew once is as crisp on
 * the four hundredth card as on the first.
 *
 * **`NULL` on this table is a different sentence from `NULL` on a card, and both are needed.** On
 * `id_records` it says *ask the school*. Here it says *the school has never answered*, which is where
 * the chain of fallbacks stops: a card with no ink, at a school with no standing ink, prints its rule
 * unsigned exactly as it did before either migration ran. Nothing in this table is NOT NULL for that
 * reason, and nothing in it has a DEFAULT - a default written by the schema would be the school
 * asserting a Principal's hand that nobody drew.
 *
 * **What the CHECKs guard, and what they leave alone.** Exactly what the per-card migration guards:
 * the *size* of each document, because that is the part that costs the row something, and because a
 * `numeric`-shaped rule cannot be written against a JSON array without inventing a function. The
 * ceilings are the same numbers as the card's own - sixty strokes and 32 kB of ink, four rows and
 * 4 kB of grid - because a standing signature is bought once and printed on everything, which makes it
 * the least likely place in this schema to run out of budget, not the most. The shape of a stroke and
 * the range of a coordinate stay where they arrive: `isPrincipalSignature` in `@rh-sti/shared` and
 * `updateCardBackDefaultsSchema` at the route, and that route is this table's only writer.
 *
 * **The `CASE` around `jsonb_array_length` is not decoration**, for the reason the migration beside
 * this one spells out: `AND` does not guarantee the order its operands are evaluated in, so
 * `jsonb_typeof(x) = 'array' AND jsonb_array_length(x) <= 60` is a CHECK that can abort on a non-array
 * before it discovers it is looking at one. `CASE` is ordered, and `ELSE -1` fails any non-array on the
 * same branch as the empty array beside it.
 *
 * **No `NOT VALID`, and no exemption.** The table is created empty, so there is no row on any database
 * this could blame.
 *
 * What is deliberately NOT here:
 *
 * - no seeded row, and no copy of the print desk's constants into it. A school that has not said who
 *   signs its cards should print what it has always printed, which is the standing name over an
 *   unsigned rule.
 * - no attribution columns beyond the timestamps. *Which* administrator signed for the school is a
 *   question the school did not ask, and a single row with a writer on it is a row whose history is
 *   the audit log rather than the table.
 * - no foreign key to `id_records`, and no column on `id_records` pointing back. The inheritance is
 *   resolved where the card is drawn - `print-layout.ts`, which already owns the fallback chain - and
 *   a card that stored which standing row it read would be a card that went stale the next term.
 * - no per-card OIC column. The Principal's ink is overridable per card because the office asked to be
 *   able to sign one card by hand the week the Principal is away. The OIC's is a mark on the
 *   school-year grid, which is the same for every card in a term; the day one card needs its own, that
 *   column gets its own migration.
 * - no change to `students`, `id_applications`, `documents`, or either face's geometry.
 *
 * The trigger that already exists applies: `set_updated_at()` belongs to the identity migration, and
 * attaching it here is what lets the office see when the school last changed hands.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE card_back_defaults (
      id                  integer     PRIMARY KEY DEFAULT 1,
      principal_signature jsonb,
      oic_signature       jsonb,
      stamp_rows          jsonb,
      created_at          timestamptz NOT NULL DEFAULT now(),
      updated_at          timestamptz NOT NULL DEFAULT now(),

      -- The key is not enough on its own: a second administrator who inserts id 2 gets a second
      -- standing Principal, and the reader would have to start choosing.
      CONSTRAINT card_back_defaults_is_one_row CHECK (id = 1)
    );
  `);

  await knex.raw(`
    ALTER TABLE card_back_defaults
      ADD CONSTRAINT card_back_defaults_principal_signature_shape CHECK (
        principal_signature IS NULL
        OR (
          -- The same document a card holds, at the same price: 1 to 60 pen strokes inside 32 kB of
          -- coordinates. The point counts and the 0..1 ranges belong to the caller.
          CASE
            WHEN jsonb_typeof(principal_signature) = 'array'
            THEN jsonb_array_length(principal_signature)
            ELSE -1
          END BETWEEN 1 AND 60
          AND octet_length(principal_signature::text) <= 32768
        )
      );

    ALTER TABLE card_back_defaults
      ADD CONSTRAINT card_back_defaults_oic_signature_shape CHECK (
        oic_signature IS NULL
        OR (
          -- A signature is a signature: the box it prints into is the only thing the OIC's and the
          -- Principal's disagree about, and the box is not in this row.
          CASE
            WHEN jsonb_typeof(oic_signature) = 'array'
            THEN jsonb_array_length(oic_signature)
            ELSE -1
          END BETWEEN 1 AND 60
          AND octet_length(oic_signature::text) <= 32768
        )
      );

    ALTER TABLE card_back_defaults
      ADD CONSTRAINT card_back_defaults_stamp_rows_shape CHECK (
        stamp_rows IS NULL
        OR (
          -- The school's card has two stamped rows; four is room for a card that grows, not an
          -- open-ended form. Each row is three short strings.
          CASE
            WHEN jsonb_typeof(stamp_rows) = 'array'
            THEN jsonb_array_length(stamp_rows)
            ELSE -1
          END BETWEEN 1 AND 4
          AND octet_length(stamp_rows::text) <= 4096
        )
      );

    CREATE TRIGGER card_back_defaults_set_updated_at
      BEFORE UPDATE ON card_back_defaults
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  `);

  await knex.raw(`
    COMMENT ON TABLE card_back_defaults IS
      'The school''s own back of the card - the ink and the school years every card inherits unless it says otherwise. One row, id 1.';

    COMMENT ON CONSTRAINT card_back_defaults_is_one_row ON card_back_defaults IS
      'There is one standing answer per column, so there is one row. The key alone would allow a second Principal.';

    COMMENT ON CONSTRAINT card_back_defaults_principal_signature_shape ON card_back_defaults IS
      'Either no standing Principal''s signature, or a JSON array of 1 to 60 strokes within 32 kB. The coordinate ranges are enforced on the request, not here.';
    COMMENT ON CONSTRAINT card_back_defaults_oic_signature_shape ON card_back_defaults IS
      'Either no standing Officer in Charge''s signature, or a JSON array of 1 to 60 strokes within 32 kB.';
    COMMENT ON CONSTRAINT card_back_defaults_stamp_rows_shape ON card_back_defaults IS
      'Either no standing school-year grid, or a JSON array of 1 to 4 rows within 4 kB.';

    COMMENT ON COLUMN card_back_defaults.id IS
      'Always 1. The primary key exists so the writer can upsert the standing record without reading it first.';
    COMMENT ON COLUMN card_back_defaults.principal_signature IS
      'The signature every card prints over the Principal''s rule, drawn once at the desk. NULL: the school has no standing ink, and a card with none of its own prints unsigned.';
    COMMENT ON COLUMN card_back_defaults.oic_signature IS
      'The Officer in Charge''s signature, printed centred across the two Initials columns of the school-year grid. NULL: those boxes print only what the registrar typed in them.';
    COMMENT ON COLUMN card_back_defaults.stamp_rows IS
      'The school years a term begins with, as an array of { schoolYear, firstInitials, secondInitials }. NULL: the grid the print desk has always drawn.';
    COMMENT ON COLUMN card_back_defaults.created_at IS
      'When the office first saved a standing back. Absence of a row is not a gap in this column - it is the school never having opened the panel.';
    COMMENT ON COLUMN card_back_defaults.updated_at IS
      'When the standing ink or the standing years last changed, which is the date a school renames an officer by.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    -- The trigger goes with the table, and so do the four CHECKs, which is why a single DROP reaches
    -- all of them - unlike the per-card migration, where the constraints had to be named before the
    -- columns because the columns they read belong to a table that stays.
    DROP TABLE IF EXISTS card_back_defaults;
  `);
}
