import type { Knex } from 'knex';

/**
 * The section a student belongs to, as the student states it.
 *
 * The application has carried a grade, a track and a cluster since the school asked for the three
 * questions the senior high programme is actually made of. A section was missing, and the card the
 * office prints names the class a student is called by, so the field arrives on the application and
 * travels to the face beside the grade.
 *
 * **Typed, not chosen.** Grade, track and cluster are answered off lists the school owns
 * (`shared/src/programmes.ts`); a section is not. Sections are named class by class - `Sto. Domingo`,
 * `Rizal 1`, whatever a given adviser calls the room - and a list the office maintains would be
 * refused by the first memorandum and out of date by the first rename. So the column holds text, the
 * API caps it at the same ceiling the form counts against, and nothing checks its contents.
 *
 * **No CHECK constraint**, for the same reason the programme migration beside it has none. A column
 * that refuses a name the school has not yet thought of refuses the history written under the old one
 * too, and the value is copied onto a card rather than queried, grouped on or joined to anything.
 *
 * **NULL everywhere it starts**, including on every application already filed. The column is added
 * without a default and without a back-fill: no existing row can be given a section by inference, and
 * an invented one prints on plastic. A student with a draft corrects it on the form; a submitted
 * application keeps its NULL until the office sends it back for the missing answer.
 *
 * **The card still prints.** `missingCardFields` deliberately does not ask for the section, exactly as
 * it does not ask for the cluster: a card cut before the question existed has nothing to print on that
 * line, and refusing to reprint a damaged card over a field added afterwards is a worse outcome than
 * a blank line the desk can see in the preview before it feeds the printer.
 *
 * **`students` is untouched.** The roster's `course`, `year_level` and `grade_level` are the
 * registrar's imported columns, and the school has already ruled that an application does not write to
 * them. This is the application's own fourth answer, in the one place that answers "what did this card
 * say?".
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications ADD COLUMN section text;
  `);

  await knex.raw(`
    COMMENT ON COLUMN id_applications.section IS
      'The class within the grade, typed by the student. Uncapped by design - sections are named class by class - but length-limited at the API and in the form by APPLICATION_TEXT_LIMITS.section. NULL on every application filed before the question was asked.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications DROP COLUMN IF EXISTS section;
  `);
}
