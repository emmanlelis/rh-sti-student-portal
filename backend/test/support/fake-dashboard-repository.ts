import type { ApplicationRow } from '../../src/modules/applications/repository.js';
import type {
  DashboardCounts,
  DashboardRepository,
  StatusCount,
  ValueCount,
} from '../../src/modules/dashboard/repository.js';
import type { FakeApplicationsRepository } from './fake-applications-repository.js';
import type { FakeAuthRepository } from './fake-auth-repository.js';
import type { FakeIdRecordsRepository } from './fake-id-records-repository.js';

/**
 * In-memory stand-in for the dashboard's grouped reads.
 *
 * It answers from the same arrays the other fakes write, rather than holding counts of its own:
 * a registration through the auth fake, a decision through the applications fake and a card
 * through the id-records fake are then visible here without any test having to remember to
 * update a second copy. That is the same bargain the review fake keeps - the aggregation is
 * real, only the SQL is absent.
 */

function countBy(values: readonly string[]): StatusCount[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([status, count]) => ({ status, count }));
}

/** The same total order the SQL slice is taken on: newest first, the id breaking a shared instant. */
function isNewer(candidate: ApplicationRow, held: ApplicationRow): boolean {
  const at = candidate.createdAt.getTime();
  const here = held.createdAt.getTime();
  return at > here || (at === here && candidate.id > held.id);
}

/**
 * `distinct on (student_id)` over the live requests: one row per student, the one they filed last.
 *
 * A replacement re-states the programme, and the point of the rule is that the student then moves
 * between buckets rather than appearing in both - which is what a test of "one per student" needs
 * the fake to be able to say.
 */
function newestPerStudent(rows: readonly ApplicationRow[]): Map<string, ApplicationRow> {
  const newest = new Map<string, ApplicationRow>();
  for (const row of rows) {
    const held = newest.get(row.studentId);
    if (!held || isNewer(row, held)) newest.set(row.studentId, row);
  }
  return newest;
}

function groupBy(rows: readonly ApplicationRow[], column: 'grade' | 'track'): ValueCount[] {
  const counts = new Map<string | null, number>();
  for (const row of rows) {
    const value = row[column];
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].map(([value, count]) => ({ value, count }));
}

export class FakeDashboardRepository implements DashboardRepository {
  constructor(
    private readonly auth: FakeAuthRepository,
    private readonly applications: FakeApplicationsRepository,
    private readonly idRecords: FakeIdRecordsRepository,
  ) {}

  async counts(): Promise<DashboardCounts> {
    // The roster filter the SQL keeps: a withdrawn row is still in the array, and a hard delete
    // has already spliced its row out, so only the soft withdrawal needs excluding here.
    const live = this.auth.students.filter(
      (student) => !this.auth.withdrawnStudents.has(student.id),
    );
    const onRoster = new Set(live.map((student) => student.id));

    // The join the SQL makes: paperwork belonging to a student the roster no longer carries is
    // nobody's bucket, and a student with no paperwork is missing rather than counted.
    const perStudent = [...newestPerStudent(this.applications.liveRows()).values()].filter((row) =>
      onRoster.has(row.studentId),
    );

    return {
      accounts: countBy(this.auth.accounts.map((account) => account.status)),
      applications: countBy(this.applications.liveRows().map((row) => row.status)),
      idRecords: countBy(this.idRecords.cards.map((card) => card.cardStatus)),
      studentsByGrade: groupBy(perStudent, 'grade'),
      studentsByTrack: groupBy(perStudent, 'track'),
      studentsTotal: live.length,
    };
  }
}
