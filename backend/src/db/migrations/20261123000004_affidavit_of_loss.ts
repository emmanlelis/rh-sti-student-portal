import type { Knex } from 'knex';

/**
 * A replacement for a lost card carries an affidavit of loss, and an affidavit is a page.
 *
 * The school asks the student for a sworn statement, which arrives either as a scan of the signed
 * paper (a JPG or a PNG, the same shapes the photograph already is) or as the document itself,
 * exported to PDF from a word processor or a scanner. `student_documents` was cut in Phase 2 for
 * two pictures: its CHECK said the MIME type was one of the two image types, that the generated key
 * ended in `.jpg` or `.png`, and that the row carried positive pixel dimensions - a fact the image
 * validator reads out of the header and nothing else can supply. Four constraints stand between a
 * PDF and this table, and all four are widened here rather than worked around, because the
 * alternative is a second storage path for one kind of file: a second upload route with its own
 * ownership rule, a second reader with its own authorisation, and a second set of bytes nobody
 * sweeps.
 *
 * A PDF has no pixels, and this migration does not pretend the column can be empty. It says what
 * the shape of the data is: **an image carries its dimensions, a PDF carries zeroes**. That keeps
 * `width_px` an integer in every row the code has to reason about - no nullable column, and no
 * reader having to decide what `null` means for a file that was never measured - and states the rule
 * where a wrong write can be caught: a PDF with a size claimed for it, or a photograph with none,
 * is refused by the database.
 *
 * What is deliberately NOT here:
 *
 * - No change to `student_documents_size_sane`. An affidavit is held to the same 5 MiB as a
 *   photograph, because the ceiling is multer's buffer and the validator's first check, not a
 *   judgement about pictures. A student whose scan is larger is told the size in words.
 * - No change to `student_documents_one_current_per_application`. It is partial over
 *   `(application_id, document_type)`, so an affidavit is already allowed exactly one current row
 *   per application and keeps the versioned supersession the photo has.
 * - No new document type in any other table's vocabulary. `document_type` is named by
 *   `id_applications_require_documents()` only for `photo` and `signature`, and that trigger says
 *   what an application must carry to leave draft. An affidavit is not one of those, so a `new`
 *   application is unaffected and no existing row changes status.
 *
 * `down()` puts the four Phase 2 constraints back and lets PostgreSQL validate them against every
 * row. A rollback after an affidavit has been filed therefore fails with 23514 instead of deleting
 * a student's sworn statement, which is the correct outcome for a migration that would destroy data
 * to succeed.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE student_documents DROP CONSTRAINT student_documents_type_valid;
    ALTER TABLE student_documents ADD CONSTRAINT student_documents_type_valid
      CHECK (document_type IN ('photo', 'signature', 'other', 'affidavit'));

    ALTER TABLE student_documents DROP CONSTRAINT student_documents_mime_valid;
    ALTER TABLE student_documents ADD CONSTRAINT student_documents_mime_valid
      CHECK (mime_type IN ('image/jpeg', 'image/png', 'application/pdf'));

    -- Written out rather than built from the Phase 2 text, because a widening that only exists in a
    -- template expression is a widening no contract test can read off the page.
    ALTER TABLE student_documents DROP CONSTRAINT student_documents_key_generated;
    ALTER TABLE student_documents ADD CONSTRAINT student_documents_key_generated
      CHECK (storage_key ~ '^documents/[0-9a-f]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(jpg|png|pdf)$');

    -- The image validator reads width and height out of a PNG's IHDR or a JPEG's start-of-frame,
    -- and a PDF header holds neither. Zero is the answer that means "this file has no pixels", and
    -- the second half of the CHECK is what stops it being used as a way of not looking.
    ALTER TABLE student_documents DROP CONSTRAINT student_documents_dimensions_sane;
    ALTER TABLE student_documents ADD CONSTRAINT student_documents_dimensions_sane
      CHECK (
        (mime_type = 'application/pdf' AND width_px = 0 AND height_px = 0)
        OR (mime_type <> 'application/pdf' AND width_px > 0 AND height_px > 0)
      );

    COMMENT ON COLUMN student_documents.width_px IS
      'Pixels, from the bytes. Zero on a PDF, which has no measured size; never a client claim.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE student_documents DROP CONSTRAINT student_documents_dimensions_sane;
    ALTER TABLE student_documents ADD CONSTRAINT student_documents_dimensions_sane
      CHECK (width_px > 0 AND height_px > 0);

    -- Exactly the Phase 2 text, as migration 20261031000003_applications wrote it.
    ALTER TABLE student_documents DROP CONSTRAINT student_documents_key_generated;
    ALTER TABLE student_documents ADD CONSTRAINT student_documents_key_generated
      CHECK (storage_key ~ '^documents/[0-9a-f]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(jpg|png)$');

    ALTER TABLE student_documents DROP CONSTRAINT student_documents_mime_valid;
    ALTER TABLE student_documents ADD CONSTRAINT student_documents_mime_valid
      CHECK (mime_type IN ('image/jpeg', 'image/png'));

    ALTER TABLE student_documents DROP CONSTRAINT student_documents_type_valid;
    ALTER TABLE student_documents ADD CONSTRAINT student_documents_type_valid
      CHECK (document_type IN ('photo', 'signature', 'other'));

    COMMENT ON COLUMN student_documents.width_px IS NULL;
  `);
}
