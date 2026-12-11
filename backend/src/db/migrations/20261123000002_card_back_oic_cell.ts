import type { Knex } from 'knex';

/**
 * Which box of the school-year grid the Officer in Charge signs in.
 *
 * `20261123000001` stores the school's ink. This says where one half of it is printed, because the
 * office asked for the mark *inside* one of the Initials boxes rather than floated across the pair of
 * them, and the box it picks is a decision about the school's card rather than about a student's.
 * That makes it a fact of the standing record, and it joins this table's existing three the same way
 * they joined it: nullable, unseeded and read by every card that says nothing of its own.
 *
 * **One document, not two columns.** `{ row, column }` travels together and means nothing apart - a
 * row with no column is the top of a grid nobody named, and a column with no row is a box in no
 * year - so a pair of columns would need a constraint just to keep them married. `jsonb` lets the
 * route that already owns the shape own this one too, and the desk sends the object it holds.
 *
 * **`NULL` is the box the office was already signing in.** The card prints
 * {@link DEFAULT_OIC_SIGNATURE_CELL} - the first Initials box of the first row - when this column is
 * absent, which is the same box every card printed the day before this ran. So a school that signed
 * its Officer in Charge last week keeps the card it already has, and the option only moves ink when
 * somebody chooses a different box. Nothing is back-filled, because a default written into the schema
 * would be the school asserting a choice nobody made.
 *
 * **The CHECK bounds what a box can be, not what a signature is.** `row` is a JSON number spelled
 * `0`, `1`, `2` or `3` - one per grid row, the same ceiling `card_back_defaults_stamp_rows_shape`
 * counts - and `column` is one of the two Initials words. `->>` yields text either way, so the number
 * is tested for being a number first: without `jsonb_typeof`, `{"row": "2"}` would pass as the third
 * box, and the desk would have stored a string where the renderer reads an index.
 *
 * **Why the school year is not an option.** The year column prints what the registrar typed, and a
 * signature laid across it makes the card unreadable at exactly the moment it matters - at a gate,
 * with the card held up. The two Initials columns are the space the school's own card leaves for a
 * hand, which is the space this option lets the office choose a box from.
 *
 * What is deliberately NOT here:
 *
 * - no column on `id_records`. The officer signs a term, not a student, and the per-card override the
 *   Principal's ink has would ask somebody to redraw the same hand a hundred times to move it one box.
 * - no change to the grid itself, to either ink, to `id_records`, or to the geometry of either face.
 * - no `NOT VALID`, and no data touched: the table has one row at most and the column arrives empty on
 *   it, which is the same answer as no row at all.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE card_back_defaults
      ADD COLUMN oic_cell jsonb;

    ALTER TABLE card_back_defaults
      ADD CONSTRAINT card_back_defaults_oic_cell_shape CHECK (
        oic_cell IS NULL
        OR (
          jsonb_typeof(oic_cell) = 'object'
          -- A box is named by an index into the grid and by one of its two Initials columns. The
          -- row is tested for being a number before it is read as text, because ->> answers in text
          -- for a string too, and '{"row": "1"}' is not a box the renderer can index with.
          AND jsonb_typeof(oic_cell -> 'row') = 'number'
          AND (oic_cell ->> 'row') IN ('0', '1', '2', '3')
          AND (oic_cell ->> 'column') IN ('firstInitials', 'secondInitials')
        )
      );
  `);

  await knex.raw(`
    COMMENT ON CONSTRAINT card_back_defaults_oic_cell_shape ON card_back_defaults IS
      'Either no standing choice, which prints the ink in the first Initials box of the first row, or a JSON object naming that row (0 to 3) and one of the two Initials columns.';

    COMMENT ON COLUMN card_back_defaults.oic_cell IS
      'Which box of the school-year grid the Officer in Charge''s signature prints inside, as { row, column }. NULL: the first Initials box of the first row - the box every card printed before this column existed.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    -- The rule goes before the column it reads, and the column takes its comment with it. Every card
    -- that had picked a box falls back to the first one, which is the box those cards were printed
    -- from the day the school signed.
    ALTER TABLE card_back_defaults
      DROP CONSTRAINT IF EXISTS card_back_defaults_oic_cell_shape;

    ALTER TABLE card_back_defaults
      DROP COLUMN IF EXISTS oic_cell;
  `);
}
