import type { Knex } from 'knex';

/**
 * Some applications are typed in at the counter by the office, and the row has to say so.
 *
 * The school's ruling is that a walk-in - a student who came straight to the office instead of
 * signing up online - gets an ID the same way anybody else does: an administrator fills in the same
 * form for them (information, emergency contact, photo, signature), submits it, and the request joins
 * every other request in the ID applications section and follows the same path from there. No student
 * account is created. That last sentence is the whole reason this column exists.
 *
 * Two gates in this system ask for a verified student account: an application leaving draft
 * (`markSubmitted`) and a card being cut (`findIssueCandidate` / `createFirstIssue`). Both are correct
 * for the portal, where the account is how the school knows the person behind the request. For a
 * walk-in there is no account to read - the office was standing in front of the student - so each gate
 * honours this stamp instead. `source` is therefore not a label for the reviewer's benefit; it is the
 * fact the gates branch on, and it belongs to the row rather than to whoever is calling, so that the
 * same application is judged the same way from the queue, the desk and the audit trail.
 *
 * **`NOT NULL DEFAULT 'student'`.** Every row this table has ever held was filed by a student through
 * the portal, including the eight submitted applications on the school server and every draft in
 * progress. The default states that history instead of rewriting it: no existing row changes meaning,
 * no back-fill has to guess, and a rollback of a later feature cannot leave an application whose
 * filing party is unknown. Insert paths that forget the column get `student`, which is the answer that
 * was true before the question was asked - and, unlike a nullable column, it is never a value a reader
 * has to decide how to treat.
 *
 * **A CHECK constraint, unlike the programme columns beside it.** Grade, track, cluster and section
 * are refused nothing, because the school renames them by memorandum and a CHECK would refuse the
 * history written under the old name. `source` is the opposite kind of fact: it names which of two
 * pieces of code wrote the row, and a third value would not be a new answer the school thought of - it
 * would be a bug, one that reaches the two gates above. The database is the right place to refuse it.
 *
 * **What is deliberately NOT here:**
 *
 * - No column on `students`. The roster row a walk-in reuses or creates is the same kind of row as
 *   every other, and the office's part in putting it there is recorded on the application that needed
 *   it - the one record that answers "how did this request arrive?".
 * - No new status. An office-filed application is `draft` then `submitted` like any other; the queue,
 *   the reviewer and the card do not branch on anything but the stamp.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications ADD COLUMN source text NOT NULL DEFAULT 'student';
    ALTER TABLE id_applications ADD CONSTRAINT id_applications_source_valid CHECK (source IN ('student', 'office'));

    COMMENT ON COLUMN id_applications.source IS
      'Who filed the request: ''student'' through the portal, ''office'' typed in at the counter by an administrator. The verified-account gates on submit and on issue honour ''office'' instead of asking for an account that does not exist. DEFAULT ''student'' - every row filed before the question was asked came through the portal.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications DROP CONSTRAINT IF EXISTS id_applications_source_valid;
    ALTER TABLE id_applications DROP COLUMN IF EXISTS source;
  `);
}
