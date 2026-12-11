import type { Knex } from 'knex';

/**
 * The desk's framing of the two pictures printed on a card.
 *
 * A student crops their own photograph to the shape of the box it prints into, and a student draws
 * their own signature, but neither of them sees the card. The face can still be too small in the
 * frame, or pressed against the edge of it, and the only person who can tell - standing at this
 * card with the cards already released in front of them - is the administrator at the print desk.
 * So the desk is given the adjustment, and this is where the adjustment has to survive, because a
 * reprint next term that quietly returns to the student's own crop is a different card from the one
 * that was handed over.
 *
 * **A transform, not a new picture.** The six numbers say where to look at the stored image, not
 * what the image is: a zoom and a pan along each axis, for the photograph and for the signature.
 * The alternative - re-exporting a cropped picture - overwrites the student's document with a
 * decision nobody asked them to make, cannot be undone when the next administrator disagrees, and
 * does nothing at all for a photograph the desk uploaded from a photo of paper. A transform is
 * reversible by moving six numbers back, and it is the same arithmetic the preview applies, which
 * is the only reason what is on the screen is what is on the plastic.
 *
 * **Six columns, not a JSON document.** The rule that makes a framing safe is arithmetic - a
 * photograph enlarged to `z` has half of `z - 1` of a box to slide on, and further than that the
 * box shows its own background - and a rule that lives inside a `jsonb` value cannot be stated as a
 * CHECK. The columns also keep the two pictures independent: a card whose face is centred and whose
 * signature drifts left is a normal thing to find, and one blob would have to be replaced whole.
 *
 * **NULL means the student's own framing**, and it is the state of every card that exists today and
 * of every card issued from now on until somebody at a desk moves a picture. It is not spelled
 * `1 / 0 / 0`, and the difference is worth the null handling: those two framings print identically,
 * but one of them records that an administrator looked. A column default of the identity would have
 * written that claim onto every card in the table the moment this migration ran.
 *
 * **The slack rule is restated here**, in SQL, as the same inequality `card-framing.ts` clamps
 * against - and `card-framing-schema-contract.test.ts` fails the build when the two copies disagree,
 * exactly as it does for the upload ceiling and the status vocabularies. The code clamps what the
 * desk asks for; this refuses what a future writer that forgot to tries to store.
 *
 * **Why the null tests are written out, and not left to the arithmetic.** PostgreSQL is satisfied
 * by a CHECK that is not FALSE, and `1.00 >= abs(NULL)` is not FALSE - it is NULL. So a row that
 * holds a zoom and a horizontal pan but no vertical pan would slide through the second branch of
 * the disjunction, and "half a framing" is the one state here that has no meaning: the renderer
 * would have to invent the missing axis, and an invented offset on a printed card is a picture in
 * the wrong place with nothing in the schema saying so. Each branch therefore names all three
 * columns, and the only shape the rule admits is the whole transform or none of it.
 *
 * **No `NOT VALID`, and no exemption.** The columns arrive as NULLs, and every existing row is
 * therefore already inside the first branch, so the constraint is installed validated in the same
 * statement that creates it: there is nothing on any database - including the one with cards that
 * were released before anyone recorded who released them - for the rule to blame.
 *
 * What is deliberately NOT here:
 *
 * - no index. Six columns nobody queries by; the only read is "how is card X framed", which is
 *   answered from the card's own row by primary key.
 * - no framing on `id_print_events`. The log records that a card went to the printer; the framing
 *   is a property of the card, and the reprint is judged from the row, not from history.
 * - no copy onto a replacement card. A replacement is a new row, and a new row means the desk looks
 *   at the new card again - which is right, because the request that replaced this one is often
 *   exactly a complaint about how the picture sat.
 * - no re-crop of the student's document, and no change to `documents`, the storage provider or the
 *   crop the student made in their own form.
 * - no status coupling. A card may be framed at any point in its life that the desk can print it,
 *   and framing is not a step a card has to pass through to leave the office.
 *
 * One effect of the trigger that already exists: `id_records_set_updated_at` is BEFORE UPDATE, so
 * saving a framing moves `updated_at`. That is honest - the row changed, on purpose, by an act of
 * the office - and it is the same behaviour the release columns document for `ON DELETE SET NULL`.
 *
 * `down()` drops without a guard, which is unlike the release migration beside it. Release metadata
 * is the record of an event that cannot be re-enacted: erase it and no one can say again when the
 * card left. A framing is a preference about a picture that is still sitting in storage, and the
 * desk that set it can set it again in a minute. Nothing irreversible is stored here.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_records
      ADD COLUMN photo_zoom         numeric(3,2),
      ADD COLUMN photo_offset_x     numeric(4,2),
      ADD COLUMN photo_offset_y     numeric(4,2),
      ADD COLUMN signature_zoom     numeric(3,2),
      ADD COLUMN signature_offset_x numeric(4,2),
      ADD COLUMN signature_offset_y numeric(4,2);
  `);

  await knex.raw(`
    ALTER TABLE id_records
      ADD CONSTRAINT id_records_photo_framing_whole CHECK (
        -- Not framed. What every card looks like until a desk drags the picture, and what every card
        -- was before this migration existed.
        (
          photo_zoom IS NULL
          AND photo_offset_x IS NULL
          AND photo_offset_y IS NULL
        )
        OR (
          -- Framed. Every axis named, the zoom inside the slider's range, and each pan inside the
          -- slack that zoom leaves: a photograph at 1x may not be moved at all, and at 2x by half a
          -- box. Beyond that the card prints its own background, on plastic, after the cut.
          photo_zoom IS NOT NULL
          AND photo_offset_x IS NOT NULL
          AND photo_offset_y IS NOT NULL
          AND photo_zoom BETWEEN 1.00 AND 4.00
          AND (photo_zoom - 1) / 2 >= abs(photo_offset_x)
          AND (photo_zoom - 1) / 2 >= abs(photo_offset_y)
        )
      );

    ALTER TABLE id_records
      ADD CONSTRAINT id_records_signature_framing_whole CHECK (
        (
          signature_zoom IS NULL
          AND signature_offset_x IS NULL
          AND signature_offset_y IS NULL
        )
        OR (
          -- The signature prints whole inside its strip rather than cropped to fill it, so the
          -- margin beside it is already there and the pan only spends that margin. Half a strip is
          -- as far as it may go, which is the point where the writing has left the card.
          signature_zoom IS NOT NULL
          AND signature_offset_x IS NOT NULL
          AND signature_offset_y IS NOT NULL
          AND signature_zoom BETWEEN 1.00 AND 4.00
          AND 0.50 >= abs(signature_offset_x)
          AND 0.50 >= abs(signature_offset_y)
        )
      );
  `);

  await knex.raw(`
    COMMENT ON CONSTRAINT id_records_photo_framing_whole ON id_records IS
      'Either no photograph framing at all, or a zoom of 1.00 to 4.00 and a pan no further than the slack that zoom leaves a picture filling its box. NULL is the student''s own crop.';
    COMMENT ON CONSTRAINT id_records_signature_framing_whole ON id_records IS
      'Either no signature framing at all, or a zoom of 1.00 to 4.00 and a pan within half a strip. NULL is the signature centred in its box.';

    COMMENT ON COLUMN id_records.photo_zoom IS
      'How many times the student''s photograph is enlarged inside its 18 x 24 mm box. NULL: never framed at a desk.';
    COMMENT ON COLUMN id_records.photo_offset_x IS
      'How far the photograph is slid across its box, in box widths. Bound by the zoom: no slack at 1x.';
    COMMENT ON COLUMN id_records.photo_offset_y IS
      'How far the photograph is slid down its box, in box heights. Negative is up.';
    COMMENT ON COLUMN id_records.signature_zoom IS
      'How many times the signature is enlarged inside its strip. The signature is letterboxed, not cropped, so this is rarely anything but 1.';
    COMMENT ON COLUMN id_records.signature_offset_x IS
      'How far the signature is slid across its strip, in strip widths. Half a strip is the limit.';
    COMMENT ON COLUMN id_records.signature_offset_y IS
      'How far the signature is slid down its strip, in strip heights. Negative is up.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    -- The constraints go first: they are the only things that read the six columns, and a column
    -- dropped under a live CHECK is a rollback that fails on the order of operations rather than on
    -- the data. Nothing else in the schema names these columns, so there is nothing to reconcile.
    ALTER TABLE id_records DROP CONSTRAINT IF EXISTS id_records_photo_framing_whole;
    ALTER TABLE id_records DROP CONSTRAINT IF EXISTS id_records_signature_framing_whole;
    ALTER TABLE id_records
      DROP COLUMN IF EXISTS signature_offset_y,
      DROP COLUMN IF EXISTS signature_offset_x,
      DROP COLUMN IF EXISTS signature_zoom,
      DROP COLUMN IF EXISTS photo_offset_y,
      DROP COLUMN IF EXISTS photo_offset_x,
      DROP COLUMN IF EXISTS photo_zoom;
  `);
}
