import type { Knex } from 'knex';

/**
 * Phase 5A Group 1: the physical ID card.
 *
 * `id_records` answers "which card exists for this student, and what has happened to it".
 * It is a new table, not a generalisation of `id_applications`: an application is a request
 * that gets decided, a record is the object that decision produces. They are one-to-one,
 * which is `database/ERD.md:38` (`ID_APPLICATIONS ||--o| ID_RECORDS "produces"`) and is
 * enforced below rather than left to prose.
 *
 * The four properties that are easy to get wrong:
 *
 * - **`id_number` is not unique.** The printed number repeats across history - a card is
 *   reissued with the same number, and the sequence is per-batch, not per-student.
 *   `ERD.md:126` marks it `UK`; that claim is contradicted by the issuance workflow and is
 *   corrected in the Group 5 docs pass. Uniqueness belongs to `application_id`, not to it.
 * - **`student_id` has no foreign key.** The approved decision, unchanged; two probes this
 *   session corrected how I described it. What is true: nothing rejects a `student_id` that
 *   points at nobody, and no cascade path out of `students` reaches this table. What is not
 *   true: that this keeps the table out of reach of the test harness. `TRUNCATE … CASCADE`
 *   follows a foreign key *reference* whatever its `ON DELETE` action - measured on
 *   `rh_sti_id_test`, where truncating `id_applications` emptied `id_records` and
 *   `application_status_history` (both `RESTRICT`) along with `student_documents` (`CASCADE`).
 *   So the table was cleaned only because it points at `id_applications`, which is somebody
 *   else's rule; `DATA_TABLES` now names `id_records` and `replacement_requests` too, since
 *   Group 3, so the harness truncates each of them by name and neither cleanup depends on a
 *   reference someone else wrote. (`COMMENT ON COLUMN id_records.student_id` below still
 *   reads "Group 4 should list it in DATA_TABLES" - that wording went out of date the same
 *   round, and a stored comment in an applied migration is not edited, so it stays.)
 * - **One live card per student.** `id_records_one_live_per_student` is a partial unique
 *   index over the four statuses where the card is still in play. A closed card
 *   (`replaced`, `deactivated`) leaves the index, so history keeps every card a student ever
 *   had while PostgreSQL itself refuses a second active one.
 * - **The replacement chain is self-consistent.** `issue_type` and
 *   `replaced_from_record_id` must agree, a row cannot replace itself, and the edge into
 *   `id_records` is `RESTRICT` - deleting `R_old` is not how a replacement is recorded.
 *
 * Schema-only. This migration creates no service, route, print batch, or release timestamp;
 * issuance, printing, release and deactivation arrive in 5B-5D.
 *
 * Deliberate omissions, so the next reader does not assume they were forgotten:
 * - no `set_updated_at` trigger. The approved 5A schema does not include one, even though
 *   `id_applications` and the Phase 5 ledger have it. No column of this table is written by
 *   Phase 5A code, so nothing can leave `updated_at` stale yet. If 5B wants it maintained, it
 *   belongs in a new additive migration - an applied migration is never edited.
 * - no `deleted_at`. A card is closed by status, not soft-deleted; adding a second way to be
 *   gone would compete with `deactivated`.
 * - no print/release columns (`print_batch_id`, `printed_by`, `printed_at`, `released_at`).
 *   `ERD.md:131-134` defers them, and a NOT NULL on any of them now would reject every row.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE id_records (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- The number printed on the card. Deliberately not unique: numbers repeat historically.
      id_number      text NOT NULL,

      -- Plain UUID by decision - no FK, so a cascade cannot reach this table from students.
      student_id     uuid NOT NULL,

      -- One application, one card. RESTRICT: a decided application keeps its record.
      application_id uuid NOT NULL REFERENCES id_applications (id) ON DELETE RESTRICT,

      issue_type     text NOT NULL DEFAULT 'new',

      -- The card this one supersedes. NULL exactly when issue_type = 'new'.
      replaced_from_record_id uuid REFERENCES id_records (id) ON DELETE RESTRICT,

      status         text NOT NULL DEFAULT 'pending_print',

      valid_from     date,
      valid_until    date,

      created_at     timestamptz NOT NULL DEFAULT now(),
      updated_at     timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT id_records_issue_type_valid CHECK (issue_type IN ('new', 'replacement')),

      CONSTRAINT id_records_status_valid CHECK (
        status IN ('pending_print', 'printed', 'ready_for_release', 'released', 'replaced', 'deactivated')
      ),

      -- A replacement names the card it replaces; a first issue cannot.
      CONSTRAINT id_records_replacement_chain_coherent CHECK (
        (issue_type = 'replacement' AND replaced_from_record_id IS NOT NULL)
        OR (issue_type = 'new' AND replaced_from_record_id IS NULL)
      ),

      -- The 1:1 from ERD.md:38, as a rule rather than a convention.
      CONSTRAINT id_records_application_unique UNIQUE (application_id),

      -- The chain walks forward. A row that supersedes itself is not a chain.
      CONSTRAINT id_records_not_self CHECK (
        replaced_from_record_id IS NULL OR replaced_from_record_id <> id
      )
    );

    -- "One live card per student", enforced by the database rather than by a read-then-write
    -- that two concurrent requests can both win.
    CREATE UNIQUE INDEX id_records_one_live_per_student
      ON id_records (student_id)
      WHERE status IN ('pending_print', 'printed', 'ready_for_release', 'released');

    -- Full FK-support indexes, not substitutes for the partial one above: a partial index
    -- holds only the rows its predicate admits, so it cannot answer the unrestricted scans
    -- the referential checks and the "every card this student ever had" query need.
    CREATE INDEX id_records_student_idx ON id_records (student_id);
    CREATE INDEX id_records_replaced_from_idx ON id_records (replaced_from_record_id);

    COMMENT ON TABLE id_records IS 'Physical ID card lifecycle. Schema-only in Phase 5A; printing, release and deactivation arrive in 5B-5D.';
    COMMENT ON COLUMN id_records.id_number IS 'Printed card number. Not unique: numbers repeat historically.';
    COMMENT ON COLUMN id_records.student_id IS 'Plain UUID by decision: no FK, so nothing rejects a dangling student_id and no cascade out of students reaches this table. The harness still empties it, via the application_id reference - TRUNCATE CASCADE ignores the RESTRICT rule - so Group 4 should list it in DATA_TABLES.';
    COMMENT ON COLUMN id_records.replaced_from_record_id IS 'R_old for a replacement issue; NULL exactly when issue_type = new. Chain walks need id_records_replaced_from_idx.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  // DROP TABLE takes its indexes and constraints with it. Naming them anyway keeps the
  // rollback readable against the constraint inventory in the Phase 5 plan, and makes the
  // statement idempotent if a later phase detaches one.
  await knex.raw(`
    DROP INDEX IF EXISTS id_records_replaced_from_idx;
    DROP INDEX IF EXISTS id_records_student_idx;
    DROP INDEX IF EXISTS id_records_one_live_per_student;
    DROP TABLE IF EXISTS id_records;
  `);
}
