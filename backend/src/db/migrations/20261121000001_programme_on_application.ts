import type { Knex } from 'knex';

/**
 * The programme an application states is a grade, a track and a cluster.
 *
 * A card prints what the student filed, and a senior high student is not filed under a "course" and a
 * "year level": they are in one of two grades, under one of two tracks, inside one of that track's
 * clusters. So the two text columns become three. `grade` and `track` take over from `year_level` and
 * `course` by rename rather than by replacement, because a row that already carries a programme is a
 * card somebody was issued and must stay readable; `cluster` is new and starts empty everywhere.
 *
 * No CHECK constraint mirrors the lists, deliberately. They belong to the school, which can add a
 * track or rename a cluster in a memorandum, and a column that refuses the new name would refuse the
 * history written under the old one too. The vocabulary is enforced where an answer is *given* -
 * `POST/PATCH /applications` accepts only the values the form offers - and the column keeps whatever
 * it was told, which is the same arrangement as `students.course`.
 *
 * `students` is untouched. Its `course`, `year_level` and `grade_level` are the registrar's own
 * columns, imported and grouped on by the office, and the application's three choices are a student's
 * answer about themselves - a different fact with a different shape, kept in the one place that
 * answers "what did this card say?".
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications RENAME COLUMN course TO track;
    ALTER TABLE id_applications RENAME COLUMN year_level TO grade;
    ALTER TABLE id_applications ADD COLUMN cluster text;
  `);

  await knex.raw(`
    COMMENT ON COLUMN id_applications.grade IS
      'Grade 11 or Grade 12 as the student chose it. Was year_level; a row filed before the rename keeps whatever was typed there.';
    COMMENT ON COLUMN id_applications.track IS
      'Academic Track or TechPro Track. Was course; the cluster is only meaningful under one of them.';
    COMMENT ON COLUMN id_applications.cluster IS
      'The cluster the track offers that the student belongs to. NULL on every row filed before it was asked for.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_applications DROP COLUMN IF EXISTS cluster;
    ALTER TABLE id_applications RENAME COLUMN track TO course;
    ALTER TABLE id_applications RENAME COLUMN grade TO year_level;
  `);
}
