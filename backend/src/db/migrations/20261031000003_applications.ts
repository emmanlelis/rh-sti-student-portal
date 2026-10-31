import type { Knex } from 'knex';

/**
 * Phase 2 application and document schema (requirements sections 4, 5 and 17).
 *
 * Two tables land here. `id_applications` carries the information **snapshot** that the
 * printed ID is generated from - the profile can be edited later, but what was approved
 * must not silently change underneath the card. `student_documents` holds metadata and an
 * opaque storage key for every uploaded photograph and signature; the bytes themselves live
 * behind the StorageProvider and never in a column or a public URL.
 *
 * The status vocabularies and the upload limits are restated from `@rh-sti/shared` as
 * CHECK constraints, exactly as the identity migration does, and
 * `test/application-schema-contract.test.ts` fails the build if a copy drifts.
 *
 * Deliberate omissions:
 * - no `photo_document_id` pointer on the application. "Which file is the current photo"
 *   would then live in two places, and the partial unique index below already answers it
 *   authoritatively. The printing phase reads that index.
 * - no `original_filename`. The uploaded name is untrusted input and its only uses -
 *   guessing a type, building a path, filling a download name - are all injection vectors.
 *   Generated keys and the sniffed MIME type replace every legitimate need for it.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    -- A readable counter is what the paperwork shows a student. nextval() in a column
    -- default is race-free; rolled-back inserts leave gaps, which is fine because the
    -- number identifies an application, not a row count.
    CREATE SEQUENCE id_applications_number_seq;
  `);

  await knex.raw(`
    CREATE TABLE id_applications (
      id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      application_number       text NOT NULL DEFAULT (
        'APP-' || to_char(now(), 'YYYY') || '-' ||
        lpad(nextval('id_applications_number_seq')::text, 6, '0')
      ),
      student_id               uuid NOT NULL REFERENCES students (id) ON DELETE RESTRICT,
      type                     text NOT NULL DEFAULT 'new',
      status                   text NOT NULL DEFAULT 'draft',

      -- Snapshot taken at submission. Names and student number come from the verified
      -- student row; the student cannot type a different legal name into a form.
      full_name                text NOT NULL,
      course                   text,
      year_level               text,
      address                  text,
      contact_number           text,
      school_email             text,

      photo_review_status      text NOT NULL DEFAULT 'pending',
      signature_review_status  text NOT NULL DEFAULT 'pending',
      info_review_status       text NOT NULL DEFAULT 'pending',

      submitted_at             timestamptz,
      reviewed_by              uuid REFERENCES users (id) ON DELETE SET NULL,
      decision_reason          text,

      created_at               timestamptz NOT NULL DEFAULT now(),
      updated_at               timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT id_applications_number_unique UNIQUE (application_number),
      CONSTRAINT id_applications_number_format CHECK (application_number ~ '^APP-[0-9]{4}-[0-9]{6}$'),
      CONSTRAINT id_applications_type_valid CHECK (type IN ('new', 'replacement')),
      CONSTRAINT id_applications_status_valid CHECK (status IN ('draft', 'submitted', 'under_review', 'needs_correction', 'approved', 'rejected', 'for_printing', 'rfid_assigned', 'ready_for_release', 'released', 'replacement_requested', 'replaced')),
      CONSTRAINT id_applications_review_status_valid CHECK (photo_review_status IN ('pending', 'approved', 'rejected')),
      CONSTRAINT id_applications_signature_review_status_valid CHECK (signature_review_status IN ('pending', 'approved', 'rejected')),
      CONSTRAINT id_applications_info_review_status_valid CHECK (info_review_status IN ('pending', 'approved', 'rejected')),
      CONSTRAINT id_applications_full_name_present CHECK (length(btrim(full_name)) > 0),

      -- Requirement 5: a submission cannot proceed without a photo and a signature, and
      -- only a submitted application has a submission time. The API checks this too, but a
      -- queue built by hand or a bug in a later phase cannot get past the table.
      CONSTRAINT id_applications_submitted_needs_timestamp CHECK (
        (status = 'draft' AND submitted_at IS NULL) OR (status <> 'draft' AND submitted_at IS NOT NULL)
      )
    );

    -- Requirement 5: an application cannot leave draft without a current photo and a
    -- current signature. A CHECK cannot contain a subquery in PostgreSQL, so the rule is
    -- a trigger instead - which still beats application-only enforcement, because a bug
    -- added in a later phase hits this on the way in rather than printing a card with no
    -- face on it.
    CREATE OR REPLACE FUNCTION id_applications_require_documents() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF NEW.status <> 'draft' AND NOT (
        EXISTS (
          SELECT 1 FROM student_documents
          WHERE application_id = NEW.id AND document_type = 'photo' AND is_current
        )
        AND EXISTS (
          SELECT 1 FROM student_documents
          WHERE application_id = NEW.id AND document_type = 'signature' AND is_current
        )
      ) THEN
        RAISE EXCEPTION 'Application % cannot leave draft without a photo and a signature', NEW.application_number
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END;
    $fn$;

    CREATE TRIGGER id_applications_require_documents_on_write
      BEFORE INSERT OR UPDATE OF status ON id_applications
      FOR EACH ROW EXECUTE FUNCTION id_applications_require_documents();

    CREATE INDEX id_applications_student_idx ON id_applications (student_id);
    CREATE INDEX id_applications_status_idx ON id_applications (status);
    -- Review queue ordering (requirements section 6): oldest submitted first.
    CREATE INDEX id_applications_submitted_idx ON id_applications (submitted_at)
      WHERE status <> 'draft';

    CREATE TRIGGER id_applications_set_updated_at
      BEFORE UPDATE ON id_applications
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    COMMENT ON TABLE id_applications IS 'One application for one ID card. Snapshot fields are what printing renders.';
    COMMENT ON COLUMN id_applications.status IS '12-state workflow; legal moves live in @rh-sti/shared transitions.ts.';
    COMMENT ON COLUMN id_applications.reviewed_by IS 'Administrator who decided. NULL until the review phase writes it.';
  `);

  await knex.raw(`
    CREATE TABLE student_documents (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id      uuid NOT NULL REFERENCES students (id) ON DELETE RESTRICT,
      application_id  uuid NOT NULL REFERENCES id_applications (id) ON DELETE CASCADE,
      document_type   text NOT NULL,

      -- Provider-relative key, generated from this row's uuid. Never a URL, never a
      -- filesystem path, never derived from the uploaded filename.
      storage_key     text NOT NULL,
      mime_type       text NOT NULL,
      size_bytes      integer NOT NULL,
      sha256          text NOT NULL,
      width_px        integer NOT NULL,
      height_px       integer NOT NULL,

      review_status   text NOT NULL DEFAULT 'pending',
      version         integer NOT NULL DEFAULT 1,
      is_current      boolean NOT NULL DEFAULT true,
      replaced_at     timestamptz,
      created_by      uuid REFERENCES users (id) ON DELETE SET NULL,
      created_at      timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT student_documents_storage_key_unique UNIQUE (storage_key),
      CONSTRAINT student_documents_key_generated CHECK (storage_key ~ '^documents/[0-9a-f]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(jpg|png)$'),
      CONSTRAINT student_documents_type_valid CHECK (document_type IN ('photo', 'signature', 'other')),
      CONSTRAINT student_documents_mime_valid CHECK (mime_type IN ('image/jpeg', 'image/png')),
      CONSTRAINT student_documents_size_sane CHECK (size_bytes > 0 AND size_bytes <= 5242880),
      CONSTRAINT student_documents_dimensions_sane CHECK (width_px > 0 AND height_px > 0),
      CONSTRAINT student_documents_sha256_hex CHECK (sha256 ~ '^[0-9a-f]{64}$'),
      CONSTRAINT student_documents_review_status_valid CHECK (review_status IN ('pending', 'approved', 'rejected')),
      CONSTRAINT student_documents_version_positive CHECK (version > 0),
      -- Supersession is a pair of facts stated once, not two columns that can disagree.
      CONSTRAINT student_documents_supersession_coherent CHECK (
        (is_current AND replaced_at IS NULL) OR (NOT is_current AND replaced_at IS NOT NULL)
      )
    );

    -- Requirements 5 and 23: exactly one current photo and one current signature per
    -- application. Partial, because superseded versions must pile up freely - a UNIQUE
    -- over (application, type, is_current) would allow only one rejected draft. A
    -- concurrent double upload loses here, and the loser's file is then deleted instead
    -- of being left orphaned.
    CREATE UNIQUE INDEX student_documents_one_current_per_application
      ON student_documents (application_id, document_type)
      WHERE is_current;

    CREATE INDEX student_documents_student_idx ON student_documents (student_id);
    CREATE INDEX student_documents_application_idx ON student_documents (application_id);

    COMMENT ON TABLE student_documents IS 'Upload metadata. Image bytes live behind StorageProvider.';
    COMMENT ON COLUMN student_documents.is_current IS 'Versioned replacement: the previous row keeps its bytes and review history.';
    COMMENT ON COLUMN student_documents.created_by IS 'Who uploaded it - the student, or an administrator capturing at a counter.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP TABLE IF EXISTS student_documents');
  await knex.raw('DROP TABLE IF EXISTS id_applications');
  await knex.raw('DROP FUNCTION IF EXISTS id_applications_require_documents()');
  await knex.raw('DROP SEQUENCE IF EXISTS id_applications_number_seq');
}
