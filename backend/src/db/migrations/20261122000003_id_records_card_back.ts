import type { Knex } from 'knex';

/**
 * What the office writes on the back of a card that no student's application carries.
 *
 * The back of the card names a Principal, shows that Principal's signature, and keeps a grid the
 * registrar stamps with initials as each school year is paid for. None of those three facts is about
 * the student, so none of them is on `id_applications` - but all three are decided for one card, at
 * one desk, and the school's instruction about the desk is that a card must not come out of it
 * wearing another card's Principal. That makes them properties of the `id_records` row, beside the
 * framing columns, written by the same kind of PATCH.
 *
 * **NULL means the school's standing default**, and that is why no existing card changes appearance
 * when this runs. A card with `principal_name IS NULL` prints the name the print desk has always
 * printed; a card with `principal_signature IS NULL` has no signature on it yet, which is the true
 * state of every card released so far. Unlike the framing columns, there is no meaningful
 * "un-edited but identical" pair to preserve here: nothing is stored until somebody types or draws,
 * so the migration adds three absentees and no back-fill.
 *
 * **The signature is stored as ink, not as a picture of ink.** The value is a JSON array of pen
 * strokes, each stroke an array of `{ x, y }` points measured as fractions of the pad that drew them
 * (0..1 on both axes), so the card replays the gesture at any size and a reprint in three years is
 * still crisp at the 30 mm it prints into. `card-back.ts` owns that vocabulary; this file only bounds
 * what one row may cost.
 *
 * **Two `jsonb` columns, not one.** The name, the signature and the grid change for different
 * reasons - the Registrar types a year each term, the Principal signs once, the school renames an
 * officer occasionally - and the desk's Save writes whichever of them moved. A single blob would make
 * "the grid was edited" overwrite a signature the same row was carrying, which is the inheritance bug
 * this whole feature is asked to avoid.
 *
 * **What the CHECKs do and do not guard.** SQL bounds the *size* of the two documents - the number
 * of strokes and the bytes of either - because that is the part that costs the card table something,
 * and because a `numeric`-shaped rule cannot be written against a JSON array without inventing a
 * function. It deliberately does not try to re-derive the point ranges: jsonpath comparisons throw on
 * a value of the wrong type rather than returning false, and an error inside a CHECK turns a bad
 * request into a 500 on a row the office is holding. The shape of a stroke and the range of a
 * coordinate are guarded where they arrive - `isPrincipalSignature` in `@rh-sti/shared` and
 * `updateCardBackSchema` at the route - and the only writer of these columns is that route.
 *
 * **The `CASE` around `jsonb_array_length` is not decoration.** `AND` does not guarantee that its
 * left operand is evaluated first, so `jsonb_typeof(x) = 'array' AND jsonb_array_length(x) <= 60` is
 * a CHECK that can abort on a non-array before it discovers it is looking at one. `CASE` is
 * guaranteed ordered, and the `ELSE -1` makes any non-array fail the `BETWEEN` like the empty array
 * beside it.
 *
 * **No `NOT VALID`, and no exemption.** Every column arrives as NULL and every rule begins by
 * accepting NULL, so there is no row on any database this could blame - the same argument the
 * framing migration beside it makes.
 *
 * What is deliberately NOT here:
 *
 * - no index: nothing is queried by these columns; the only read is "what goes on card X", answered
 *   by primary key.
 * - no copy onto a replacement card, and no default written from a settings table. A replacement is
 *   a new row, and a new row means the desk looks at the back again.
 * - no column for the student's own signature. It is already there, as an uploaded document, and the
 *   school's card does not print it on the back.
 * - no change to `students`, `id_applications`, `documents`, or the front of the card.
 *
 * The trigger that already exists applies: `id_records_set_updated_at` is BEFORE UPDATE, so saving
 * the back moves `updated_at`. The row changed, on purpose, by an act of the office.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_records
      ADD COLUMN principal_name       text,
      ADD COLUMN principal_signature  jsonb,
      ADD COLUMN stamp_rows           jsonb;
  `);

  await knex.raw(`
    ALTER TABLE id_records
      ADD CONSTRAINT id_records_principal_name_short CHECK (
        -- Not edited by this desk: print the school's standing name.
        principal_name IS NULL
        OR (
          -- Edited. Long enough to be a name and short enough to print on one line above the rule,
          -- and not the blank the desk sends when someone selects-all and deletes.
          principal_name <> ''
          AND btrim(principal_name) <> ''
          AND char_length(principal_name) <= 40
        )
      );

    ALTER TABLE id_records
      ADD CONSTRAINT id_records_principal_signature_shape CHECK (
        principal_signature IS NULL
        OR (
          -- The strokes are a document, so what this bounds is how big a document one card may
          -- carry. A signature is signed, not sketched: 1 to 60 pen-down-to-pen-up movements, inside
          -- 32 kB of coordinates. The point counts and the 0..1 ranges belong to the caller.
          CASE
            WHEN jsonb_typeof(principal_signature) = 'array'
            THEN jsonb_array_length(principal_signature)
            ELSE -1
          END BETWEEN 1 AND 60
          AND octet_length(principal_signature::text) <= 32768
        )
      );

    ALTER TABLE id_records
      ADD CONSTRAINT id_records_stamp_rows_shape CHECK (
        stamp_rows IS NULL
        OR (
          -- The school's card has two stamped rows; four is room for a card that grows, not an
          -- open-ended form. Each row is three short strings, which is why the byte ceiling is a
          -- fraction of the signature's.
          CASE
            WHEN jsonb_typeof(stamp_rows) = 'array'
            THEN jsonb_array_length(stamp_rows)
            ELSE -1
          END BETWEEN 1 AND 4
          AND octet_length(stamp_rows::text) <= 4096
        )
      );
  `);

  await knex.raw(`
    COMMENT ON CONSTRAINT id_records_principal_name_short ON id_records IS
      'Either no name typed at this desk, or a non-blank one of at most 40 characters. NULL is the school''s standing signatory.';
    COMMENT ON CONSTRAINT id_records_principal_signature_shape ON id_records IS
      'Either no Principal''s signature, or a JSON array of 1 to 60 strokes within 32 kB. The coordinate ranges are enforced on the request, not here.';
    COMMENT ON CONSTRAINT id_records_stamp_rows_shape ON id_records IS
      'Either no school-year grid, or a JSON array of 1 to 4 rows within 4 kB.';

    COMMENT ON COLUMN id_records.principal_name IS
      'The signatory printed above the rule on the back of this card. NULL: the school''s standing name.';
    COMMENT ON COLUMN id_records.principal_signature IS
      'The Principal''s signature as pen strokes - an array of arrays of { x, y } points, each a fraction of the pad that drew it. NULL: unsigned.';
    COMMENT ON COLUMN id_records.stamp_rows IS
      'The school-year grid as the registrar filled it: an array of { schoolYear, firstInitials, secondInitials }. NULL: the standing rows.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    -- The constraints go first, for the same reason the framing migration gives: they are the only
    -- things that read these columns, and a column dropped under a live CHECK fails on the order of
    -- operations rather than on the data.
    ALTER TABLE id_records DROP CONSTRAINT IF EXISTS id_records_principal_name_short;
    ALTER TABLE id_records DROP CONSTRAINT IF EXISTS id_records_principal_signature_shape;
    ALTER TABLE id_records DROP CONSTRAINT IF EXISTS id_records_stamp_rows_shape;
    ALTER TABLE id_records
      DROP COLUMN IF EXISTS stamp_rows,
      DROP COLUMN IF EXISTS principal_signature,
      DROP COLUMN IF EXISTS principal_name;
  `);
}
