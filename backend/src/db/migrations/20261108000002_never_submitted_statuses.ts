import type { Knex } from 'knex';

/**
 * Phase 5B Group 2: an application that was never submitted keeps no submission timestamp.
 *
 * `20261031000003_applications.ts` wrote `id_applications_submitted_needs_timestamp` as
 *
 *     (status = 'draft' AND submitted_at IS NULL) OR (status <> 'draft' AND submitted_at IS NOT NULL)
 *
 * which says two things at once: a draft has no submission time, and anything that is not a draft
 * has one. The second half was true while `draft` was the only status that could be reached from a
 * draft without going through `submitted`. It stopped being true in Group 2, when the replacement
 * decision became the first production writer of two such transitions:
 *
 * - a student who withdraws a replacement request leaves its application `cancelled`, and the
 *   brief forbids fabricating a `submitted_at` for something that was never submitted;
 * - an administrator who refuses a replacement request leaves it `rejected`, from the same draft,
 *   because a replacement is routinely still a draft when the office decides - the student was
 *   asked to correct the printed information, not to queue for a fresh verdict.
 *
 * Both refusals were measured against `rh_sti_id_test`, not reasoned about: `23514` on
 * `id_applications_submitted_needs_timestamp`, for `cancelled` in Group 1
 * (`cancelled-status-integration.test.ts`) and for `rejected` here. The alternative to widening was
 * writing a submission time the student never gave, which is the one thing the rule exists to
 * prevent, so the CHECK is what was wrong.
 *
 * The widening is deliberately narrow: the original two clauses are kept exactly as they were and
 * one is added, so the only behaviour that changes is that `cancelled` and `rejected` - the two
 * statuses a draft may reach directly - are also accepted with no submission time. They are
 * accepted *either* way, because an application can be cancelled or refused after it was submitted,
 * and its timestamp must survive that. A `draft` row that carries a timestamp is still refused, and
 * every other status still requires one, so an application that reached `under_review`, `approved`
 * or `released` without ever being submitted is still impossible - which is requirement 5's actual
 * point.
 *
 * What is deliberately NOT here:
 *
 * - no change to `replacement_requests_previous_status_valid`. It lists what an *original*
 *   application can be restored to; neither exempted status belongs on it.
 * - no change to `id_applications_require_documents`. Its rule is that a status other than `draft`
 *   needs a current photo and signature, and a replacement application always has both: Stage A
 *   copied them, and the copy half of that is what makes the trigger satisfiable. A withdrawn or
 *   refused application that had lost them would still be refused, which is right.
 * - no data rewrite, no backfill, no `UPDATE id_applications SET submitted_at`. Rows that were
 *   written honestly keep their timestamps; the migration changes only what the table will accept
 *   from now on.
 * - no edit to the Phase 2 or Group 1 files. `20261031000003_applications.ts` and
 *   `20261108000001_cancelled_status.ts` are records of what ran, and
 *   `application-schema-contract.test.ts` reads the Phase 2 text as the Phase 2 state.
 *
 * `down()` puts the original expression back, and PostgreSQL validates it against every row on the
 * way in. So a rollback after any never-submitted application has been cancelled or rejected fails
 * with `23514` rather than inventing a submission time to make the constraint satisfiable. That is
 * the correct outcome for a migration whose reverse would have to falsify data to succeed.
 */

const ORIGINAL_CHECK =
  "(status = 'draft' AND submitted_at IS NULL) OR (status <> 'draft' AND submitted_at IS NOT NULL)";

/** The statuses a draft may reach without going through `submitted`, and so may have no timestamp. */
const NEVER_SUBMITTED_STATUSES = "'cancelled', 'rejected'";

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications DROP CONSTRAINT id_applications_submitted_needs_timestamp;
    ALTER TABLE id_applications ADD CONSTRAINT id_applications_submitted_needs_timestamp CHECK (
      (status = 'draft' AND submitted_at IS NULL)
      OR (status IN (${NEVER_SUBMITTED_STATUSES}) AND submitted_at IS NULL)
      OR (status <> 'draft' AND submitted_at IS NOT NULL)
    );

    COMMENT ON COLUMN id_applications.submitted_at IS
      'When the student submitted it. NULL while a draft, and NULL for a cancelled or rejected application that never left draft; every other status requires it.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications DROP CONSTRAINT id_applications_submitted_needs_timestamp;
    ALTER TABLE id_applications ADD CONSTRAINT id_applications_submitted_needs_timestamp
      CHECK (${ORIGINAL_CHECK});

    COMMENT ON COLUMN id_applications.submitted_at IS NULL;
  `);
}
