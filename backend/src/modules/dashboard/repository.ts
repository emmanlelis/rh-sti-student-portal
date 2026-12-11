import type { Knex } from 'knex';

/**
 * Data access for the administrator's dashboard.
 *
 * Only reads live here, and only counts: grouped reads over tables the other modules already own.
 * Nothing is written, no row is locked, and no column mapper is repeated - the dashboard describes
 * the system's inventory, so a grouped count is the whole query and the service is what turns the
 * groups into the exhaustive vocabularies the client renders.
 *
 * The four reads run inside one repeatable-read transaction so they describe the same instant.
 * Under the default read-committed level each statement would take its own snapshot, and a
 * registration committing between two of them could leave the tiles disagreeing about how many
 * students exist - a contradiction on a screen whose only job is to add up.
 */

export type StatusCount = { readonly status: string; readonly count: number };
/**
 * A grouped count over a column the school's vocabulary does not close.
 *
 * Null is one of the values, not a gap in the read: a request filed before the programme boxes
 * existed, or one the desk left blank, holds a null the panel has to be able to count and say.
 */
export type ValueCount = { readonly value: string | null; readonly count: number };

export type DashboardCounts = {
  readonly accounts: readonly StatusCount[];
  readonly applications: readonly StatusCount[];
  readonly idRecords: readonly StatusCount[];
  /**
   * One entry per student with live paperwork, grouped by what their newest request records.
   *
   * A student whose every request left the grade blank is here under null, and a student with no
   * request at all is missing rather than counted, which is what `studentsTotal` is for.
   */
  readonly studentsByGrade: readonly ValueCount[];
  readonly studentsByTrack: readonly ValueCount[];
  /** Live roster rows, including the students who never filed a request. */
  readonly studentsTotal: number;
};

export type DashboardRepository = {
  counts(): Promise<DashboardCounts>;
};

type StatusCountDbRow = { status: string; count: string | number };
type ValueCountDbRow = { value: string | null; count: string | number };

function toStatusCounts(rows: readonly StatusCountDbRow[]): StatusCount[] {
  return rows.map((row) => ({ status: row.status, count: Number(row.count) }));
}

function toValueCounts(rows: readonly ValueCountDbRow[]): ValueCount[] {
  return rows.map((row) => ({ value: row.value, count: Number(row.count) }));
}

/**
 * The programme grouped over students rather than over requests.
 *
 * The inner read keeps one request per student: `distinct on (student_id)`, newest first. That is
 * what stops a replacement re-stating the programme from making a second Grade 11 - the newer row
 * moves the student between buckets instead of adding to both. `created_at` is not unique, so the id
 * breaks the tie and the order the slice is taken on is total.
 */
function programmeCounts(trx: Knex.Transaction, column: 'grade' | 'track') {
  const newestPerStudent = trx('id_applications as a')
    .select('a.student_id', `a.${column}`)
    .distinctOn('a.student_id')
    .join('students as s', 's.id', 'a.student_id')
    // Both filters are the ones the workflow lists keep: a request in Recently Deleted is nobody's
    // workload, and a withdrawn roster row is not a student the office counts.
    .whereNull('a.deleted_at')
    .whereNull('s.deleted_at')
    .orderBy('a.student_id', 'asc')
    .orderBy('a.created_at', 'desc')
    .orderBy('a.id', 'desc');

  const grouped = `n.${column}`;

  return trx
    .with('newest_per_student', newestPerStudent)
    .select(trx.raw('?? as value', [grouped]))
    .count('* as count')
    .from('newest_per_student as n')
    .groupBy(grouped) as unknown as Promise<ValueCountDbRow[]>;
}

export function createDashboardRepository(db: Knex): DashboardRepository {
  return {
    async counts() {
      return db.transaction(
        async (trx) => {
          const [accounts, applications, idRecords, grades, tracks, roster] = await Promise.all([
            trx('student_accounts')
              .select('status')
              .count('id as count')
              .groupBy('status') as Promise<StatusCountDbRow[]>,
            // Live requests only, for the same reason the roster count below is: a tile is a number of
            // things the screen can then show, and a request in Recently Deleted appears on no
            // workflow list. Its own folder counts it.
            trx('id_applications')
              .whereNull('deleted_at')
              .select('status')
              .count('id as count')
              .groupBy('status') as Promise<StatusCountDbRow[]>,
            trx('id_records').select('status').count('id as count').groupBy('status') as Promise<
              StatusCountDbRow[]
            >,
            programmeCounts(trx, 'grade'),
            programmeCounts(trx, 'track'),
            trx('students').whereNull('deleted_at').count('id as count').first<{
              count: string | number;
            }>(),
          ]);

          return {
            accounts: toStatusCounts(accounts),
            applications: toStatusCounts(applications),
            idRecords: toStatusCounts(idRecords),
            studentsByGrade: toValueCounts(grades),
            studentsByTrack: toValueCounts(tracks),
            studentsTotal: Number(roster?.count ?? 0),
          };
        },
        { isolationLevel: 'repeatable read' },
      );
    },
  };
}
