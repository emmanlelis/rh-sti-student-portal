import type { Knex } from 'knex';

/**
 * Phase 5A Group 2: the replacement ledger.
 *
 * `replacement_requests` is the record of a card being replaced: one row per request, opened
 * at Stage A and resolved once, with the application it produced linked rather than
 * described. It is a ledger, not a workflow copy - `status` is the ledger's own lifecycle
 * (`open | issued | withdrawn | rejected`) and the application it suspends keeps its own
 * twelve-state workflow. Nothing here duplicates `id_applications.status`.
 *
 * The decisions this migration encodes, each taken in the 5A review rounds:
 *
 * - **No `request_number` (D-5).** The number a student reads off the paperwork is
 *   `id_applications.application_number`, reached by joining `resulting_application_id`. A
 *   second identifier would need a generator, and inventing a format is not this project's
 *   call - the two mechanisms in the committed schema are a school-supplied value
 *   (`students.student_number`) and a sequence-composed one (`application_number`, with its
 *   documented `RESTART IDENTITY` trap and 1,000,000 ceiling). Neither is worth adding here.
 * - **`resulting_application_id` is NOT NULL, with a named non-deferred UNIQUE (D-12).**
 *   "The transaction cannot commit a ledger row without its resulting application" is only a
 *   database guarantee if the column refuses NULL; as a nullable column it is service
 *   discipline. It costs nothing against the approved Stage A sequence, which inserts `A_new`
 *   before the ledger row and supplies the value in that same insert - never a temporary NULL
 *   followed by an UPDATE. A reordered writer fails immediately with `23502` or `23503`,
 *   which works only because neither constraint is DEFERRABLE; the deferred variant stays
 *   withdrawn because it moves the failure to COMMIT and removes no wait edge. The UNIQUE is
 *   one-to-one: one request, one resulting application.
 * - **Actor and role snapshots, frozen at the time of the action.** Creation records
 *   `requested_by` + `requested_by_role`; resolution records `reviewed_by` +
 *   `reviewed_by_role` + `reviewed_at`. The role is copied from the principal that acted and
 *   never re-derived from `users.role`, because a promotion or departure must not rewrite
 *   history. `reviewed_by_role` accepts `system` as well: an automated job can resolve a
 *   request, and this repository had no non-human actor vocabulary before it. `requested_by_role`
 *   stays human-only - no job opens a request. Both actor columns are nullable with
 *   `ON DELETE SET NULL`, the shape `application_status_history.changed_by` already uses.
 * - **Two open guards that are complementary, not redundant.** One open request per student,
 *   one open request per card. The second is not implied by the first, because `student_id` is
 *   denormalized here: `id_records.student_id` carries no FK by decision, so no database rule
 *   can compare the two, and a row pairing student A with student B's card would slip past the
 *   per-student index alone. The per-record index closes that.
 * - **`previous_application_status` is the only source restoration reads.** Its five values
 *   are exactly the statuses that can reach `replacement_requested` in `shared/src/transitions.ts`
 *   - `approved | for_printing | rfid_assigned | ready_for_release | released`. Consequences:
 *   a restore can never hand back an *editable* application, can never violate
 *   `from_status <> to_status`, and never hits the history table's `reason_when_negative` rule.
 *
 * Deliberate omissions, so nobody reads them as oversights:
 * - no `requested_by ⇒ requested_by_role = 'student'` CHECK. A counter clerk may file a
 *   request for a student; that is a 5B product path, and the constraint would refuse it.
 * - no `notes_when_rejected` column. The same rejection already writes an application history
 *   row whose own CHECK enforces a reason. Stating a rule in two tables invites disagreement.
 * - no `deleted_at`. A request is closed by `status`, not soft-deleted.
 * - no index on `requested_by` / `reviewed_by`. Every committed actor column is unindexed.
 * - no CHECK tying `student_id` to `id_records.student_id` - the card table has no FK to
 *   students, so there is nothing for such a rule to reference.
 *
 * Schema-only, like Group 1. Stage A's transaction, the decision route and the restore
 * behaviour arrive in 5B; the vocabulary this table encodes is revised in `shared` by Group 3.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE replacement_requests (
      id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- Whose card this is. Denormalized on purpose, and RESTRICT: a student with an open
      -- request is not deletable, and this FK is also what makes the Corollary A-1 student
      -- lock apply to every writer here.
      student_id        uuid NOT NULL REFERENCES students (id) ON DELETE RESTRICT,

      -- R_old. Immutable after Stage A.
      id_record_id      uuid NOT NULL REFERENCES id_records (id) ON DELETE RESTRICT,

      requested_by      uuid REFERENCES users (id) ON DELETE SET NULL,
      requested_by_role text NOT NULL,

      reason_type       text NOT NULL,
      reason_detail     text,

      status            text NOT NULL DEFAULT 'open',

      reviewed_by       uuid REFERENCES users (id) ON DELETE SET NULL,
      reviewed_by_role  text,
      reviewed_at       timestamptz,
      review_notes      text,

      previous_application_status text NOT NULL,

      -- The conventions in database/ERD.md give every mutable table these two, and the
      -- approved set_updated_at trigger below writes NEW.updated_at - a table without the
      -- column makes every UPDATE fail with 42703. Found by running the trigger, not by
      -- reading the plan.
      created_at        timestamptz NOT NULL DEFAULT now(),
      updated_at        timestamptz NOT NULL DEFAULT now(),

      -- The authoritative link to the application the request produced, and the only route to
      -- the number the paperwork shows. NOT NULL so no ledger row can exist without it.
      resulting_application_id uuid NOT NULL REFERENCES id_applications (id) ON DELETE RESTRICT,

      CONSTRAINT replacement_requests_resulting_application_unique
        UNIQUE (resulting_application_id),

      CONSTRAINT replacement_requests_status_valid CHECK (
        status IN ('open', 'issued', 'withdrawn', 'rejected')
      ),

      CONSTRAINT replacement_requests_role_valid CHECK (requested_by_role IN ('student', 'admin')),

      -- system is legitimate on this side only: a job may resolve, never open.
      CONSTRAINT replacement_requests_reviewer_role_valid CHECK (
        reviewed_by_role IS NULL OR reviewed_by_role IN ('student', 'admin', 'system')
      ),

      CONSTRAINT replacement_requests_previous_status_valid CHECK (
        previous_application_status IN
          ('approved', 'for_printing', 'rfid_assigned', 'ready_for_release', 'released')
      ),

      CONSTRAINT replacement_requests_reason_valid CHECK (
        reason_type IN ('lost', 'damaged', 'incorrect_info', 'other')
      ),

      -- 'other' is not an answer on its own.
      CONSTRAINT replacement_requests_reason_detail_when_other CHECK (
        reason_type <> 'other' OR length(btrim(coalesce(reason_detail, ''))) > 0
      ),

      -- Open means nobody has resolved it; anything else means somebody (or something) did.
      -- reviewed_by itself may stay NULL, because a machine has no user row.
      CONSTRAINT replacement_requests_resolution_coherent CHECK (
        (status = 'open' AND reviewed_at IS NULL AND reviewed_by IS NULL
                          AND reviewed_by_role IS NULL)
        OR
        (status <> 'open' AND reviewed_at IS NOT NULL AND reviewed_by_role IS NOT NULL)
      ),

      -- A refusal is an institutional decision. A job may issue and may expire a request; only
      -- an administrator can say no to a student.
      CONSTRAINT replacement_requests_rejected_by_admin CHECK (
        status <> 'rejected' OR reviewed_by_role = 'admin'
      )
    );

    -- One open request per student.
    CREATE UNIQUE INDEX replacement_requests_one_open_per_student
      ON replacement_requests (student_id) WHERE status = 'open';

    -- One open request per card, which is not the same guard - see the header.
    CREATE UNIQUE INDEX replacement_requests_one_open_per_id_record
      ON replacement_requests (id_record_id) WHERE status = 'open';

    -- Full FK-support indexes. A partial index cannot answer an unrestricted scan on these
    -- columns, and the delete-time and queue-time reads are unrestricted.
    CREATE INDEX replacement_requests_student_idx   ON replacement_requests (student_id);
    CREATE INDEX replacement_requests_id_record_idx ON replacement_requests (id_record_id);

    -- set_updated_at() belongs to 20261031000002_identity.ts; this migration only attaches it.
    CREATE TRIGGER replacement_requests_set_updated_at
      BEFORE UPDATE ON replacement_requests
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    COMMENT ON TABLE replacement_requests IS 'Replacement ledger. status is the ledger lifecycle; the application it suspends keeps its own 12-state workflow.';
    COMMENT ON COLUMN replacement_requests.student_id IS 'Whose card this is. Denormalized: id_records.student_id is not an FK, so no database rule can compare the two. Service-level validation and an integration test are the control.';
    COMMENT ON COLUMN replacement_requests.id_record_id IS 'R_old. Immutable after Stage A. The FK to id_records is deliberate and asymmetric with id_records.student_id, which has no FK by decision.';
    COMMENT ON COLUMN replacement_requests.requested_by IS 'Nullable with SET NULL, as application_status_history.changed_by: an actor who leaves must not take the record of their action with them. No index, matching every committed actor column.';
    COMMENT ON COLUMN replacement_requests.requested_by_role IS 'Capacity held when the request was made. Human vocabulary only: an automated job does not open requests.';
    COMMENT ON COLUMN replacement_requests.reviewed_by IS 'NULL is legitimate when a machine resolved the request; reviewed_by_role carries the responsibility, ACTOR_ROLES permits system.';
    COMMENT ON COLUMN replacement_requests.previous_application_status IS 'A_old status captured before suspension. The only source used by restoration.';
    COMMENT ON COLUMN replacement_requests.resulting_application_id IS 'Authoritative link; id_applications.application_number is the public reference, reached by join, never copied here. NOT NULL and non-deferred, so a writer that creates the application after the ledger row fails instead of committing an orphan.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  // The trigger goes with the table; set_updated_at() itself belongs to the identity
  // migration and outlives this one.
  await knex.raw(
    'DROP TRIGGER IF EXISTS replacement_requests_set_updated_at ON replacement_requests',
  );
  await knex.raw(`
    DROP INDEX IF EXISTS replacement_requests_id_record_idx;
    DROP INDEX IF EXISTS replacement_requests_student_idx;
    DROP INDEX IF EXISTS replacement_requests_one_open_per_id_record;
    DROP INDEX IF EXISTS replacement_requests_one_open_per_student;
    DROP TABLE IF EXISTS replacement_requests;
  `);
}
