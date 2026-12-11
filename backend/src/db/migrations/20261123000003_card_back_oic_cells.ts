import type { Knex } from 'knex';

/**
 * The Officer in Charge's mark prints in as many boxes of the school-year grid as the office checks.
 *
 * `20261123000002` asked which *one* box and stored `{ row, column }`. The office answered that a term
 * is signed in more than one place - the same hand in Row 1 first, Row 1 second, Row 2 first, and so
 * on - so the answer is a list of boxes rather than a box, and the column that holds it is renamed to
 * say so. This converts the one into the other on a database where the old column is already live.
 *
 * **Rename instead of re-type.** `oic_cell` cannot keep its name while holding `[ ... ]`: the reader
 * that says "the box" and the CHECK that says "an object" would both be lying, and a lie in a schema is
 * discovered by the person who cannot fix it. One migration adds `oic_cells`, copies the box into a
 * one-element list, and drops the old column with its constraint.
 *
 * **A box that was chosen becomes a list with one box in it.** `NULL` stays `NULL`, because `NULL` means
 * *nobody chose* on both sides of this change - {@link DEFAULT_OIC_SIGNATURE_CELLS}, the first Initials
 * box of the first row - so every card prints the same paper before this runs as after it.
 *
 * **The `WHERE` is there for the trigger, not for the data.** `set_updated_at()` fires on every UPDATE
 * of this row, and a school that never chose a box has had its "when the standing back last changed"
 * date rewritten by a migration that changed nothing about it. Absence needs no copy: the new column
 * arrives NULL, which is already the answer.
 *
 * **What the CHECK bounds, and what the route owns.** `stamp_rows`, the array beside this one, has the
 * same arrangement: the table counts elements and bytes, while `isOicSignatureCells` and
 * `updateCardBackDefaultsSchema` decide that an element names a row of this grid and one of its two
 * Initials columns. The old column could spell out its object inside a CHECK because it held one of
 * them; an array of them would need the same test written eight times, or a subquery a CHECK is not
 * allowed to run. The empty list is legal here on purpose - it is the office unchecking everything,
 * which prints the ink nowhere and keeps the hand on file - and it is the one value the previous
 * column could not hold.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE card_back_defaults
      ADD COLUMN oic_cells jsonb;

    -- The one box the office chose becomes a list holding it. A row that chose nothing is left out of
    -- the UPDATE entirely, so its updated_at still names the day the school last signed something.
    UPDATE card_back_defaults
       SET oic_cells = jsonb_build_array(oic_cell)
     WHERE oic_cell IS NOT NULL;

    ALTER TABLE card_back_defaults
      DROP CONSTRAINT IF EXISTS card_back_defaults_oic_cell_shape;

    ALTER TABLE card_back_defaults
      DROP COLUMN IF EXISTS oic_cell;

    ALTER TABLE card_back_defaults
      ADD CONSTRAINT card_back_defaults_oic_cells_shape CHECK (
        oic_cells IS NULL
        OR (
          -- Zero is a choice, and the only element ceiling is the grid's own count of boxes: four rows,
          -- two Initials columns. Anything more repeats a box.
          CASE
            WHEN jsonb_typeof(oic_cells) = 'array'
            THEN jsonb_array_length(oic_cells)
            ELSE -1
          END BETWEEN 0 AND 8
          AND octet_length(oic_cells::text) <= 512
        )
      );
  `);

  await knex.raw(`
    COMMENT ON CONSTRAINT card_back_defaults_oic_cells_shape ON card_back_defaults IS
      'Either no standing choice, which prints the ink in the first Initials box of the first row, or a JSON array of 0 to 8 boxes within 512 bytes. Which boxes are legal is the route''s answer, not this one.';

    COMMENT ON COLUMN card_back_defaults.oic_cells IS
      'Which boxes of the school-year grid the Officer in Charge''s signature prints inside, as an array of { row, column }. NULL: the first Initials box of the first row - the box every card printed before this column existed. An empty array: the mark prints nowhere, and the ink stays on file.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    -- Back to one box, which is the box the office checked first. A school that had checked three keeps
    -- the first and loses the other two; a school that had unchecked everything keeps nothing, which is
    -- the same card the column's absence prints.
    ALTER TABLE card_back_defaults
      DROP CONSTRAINT IF EXISTS card_back_defaults_oic_cells_shape;

    ALTER TABLE card_back_defaults
      ADD COLUMN oic_cell jsonb;

    UPDATE card_back_defaults
       SET oic_cell = CASE
         WHEN jsonb_typeof(oic_cells) = 'array' AND jsonb_array_length(oic_cells) > 0
         THEN oic_cells -> 0
         ELSE NULL
       END
     WHERE oic_cells IS NOT NULL;

    ALTER TABLE card_back_defaults
      ADD CONSTRAINT card_back_defaults_oic_cell_shape CHECK (
        oic_cell IS NULL
        OR (
          jsonb_typeof(oic_cell) = 'object'
          AND jsonb_typeof(oic_cell -> 'row') = 'number'
          AND (oic_cell ->> 'row') IN ('0', '1', '2', '3')
          AND (oic_cell ->> 'column') IN ('firstInitials', 'secondInitials')
        )
      );

    ALTER TABLE card_back_defaults
      DROP COLUMN IF EXISTS oic_cells;
  `);

  await knex.raw(`
    COMMENT ON CONSTRAINT card_back_defaults_oic_cell_shape ON card_back_defaults IS
      'Either no standing choice, which prints the ink in the first Initials box of the first row, or a JSON object naming that row (0 to 3) and one of the two Initials columns.';

    COMMENT ON COLUMN card_back_defaults.oic_cell IS
      'Which box of the school-year grid the Officer in Charge''s signature prints inside, as { row, column }. NULL: the first Initials box of the first row - the box every card printed before this column existed.';
  `);
}
