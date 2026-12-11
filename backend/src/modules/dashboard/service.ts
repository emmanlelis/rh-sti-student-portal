import {
  APPLICATION_STATUSES,
  GRADES,
  ID_RECORD_STATUSES,
  STUDENT_ACCOUNT_STATUSES,
  TRACKS,
  type ApplicationStatus,
  type Grade,
  type IdRecordStatus,
  type StudentAccountStatus,
  type Track,
} from '@rh-sti/shared';

import { forbidden } from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import type { IdRecordsService } from '../id-records/service.js';
import type { ReviewService } from '../review/service.js';
import type { StudentsService } from '../students/service.js';
import type { DashboardRepository, StatusCount, ValueCount } from './repository.js';

/**
 * The administrator's dashboard: one read that adds the system up, and one that counts what is waiting.
 *
 * The two are deliberately built differently. Statistics is a grouped read over four tables, because
 * a tile describes an inventory and nothing else in the system owns that question. Badges is five
 * re-reads of questions the workflow screens already answer, because a badge is a promise about the
 * list it sits beside, and only the screen's own read can keep it.
 *
 * Three rules shape the statistics answer.
 *
 * 1. **Every status is present, even at zero.** The grouped reads only return the statuses that
 *    have rows, but the screen renders a fixed set of tiles, so the service zero-fills each
 *    breakdown from the shared vocabulary rather than making the client guess which keys are
 *    missing. A vocabulary that grows therefore grows the response in the same commit.
 * 2. **A status total is the sum of its groups.** Each row belongs to exactly one status, so a
 *    second count could only disagree with the first - and on a dashboard the disagreement is the
 *    whole failure mode. The roster count is the honest exception: the programme buckets describe
 *    students who have filed paperwork, while the office also wants to know how many students the
 *    school has, which is a different and larger question.
 * 3. **A programme bucket is a student, not a request.** The read keeps each student's newest live
 *    application, so a replacement that re-states the track moves that student instead of adding a
 *    second one. A value the school's two lists do not carry - a null, or wording from before Grade
 *    became a bare `11` - lands in `unrecorded`, where the panel can name it rather than draw it.
 *
 * The role is re-checked here as well as on the route, the same discipline the card surface keeps:
 * this answer describes every student in the school, and the write path's middleware list is not
 * the only thing that should refuse a student who asks for it.
 */

export type StatusBreakdown<TStatus extends string> = {
  readonly total: number;
  readonly byStatus: Record<TStatus, number>;
};

/**
 * What one programme question answers, over students rather than requests.
 *
 * `unrecorded` is not a third grade: it is the students the pie cannot place, because the school's
 * lists are two long and the column is older than they are. The panel draws the buckets it knows and
 * says how many it left out, rather than inventing a slice nobody enrolled in.
 */
export type ProgrammeBreakdown<TValue extends string> = {
  readonly byValue: Record<TValue, number>;
  readonly unrecorded: number;
};

export type DashboardStatistics = {
  readonly accounts: StatusBreakdown<StudentAccountStatus>;
  readonly applications: StatusBreakdown<ApplicationStatus>;
  readonly idRecords: StatusBreakdown<IdRecordStatus>;
  readonly programme: {
    readonly grades: ProgrammeBreakdown<Grade>;
    readonly tracks: ProgrammeBreakdown<Track>;
  };
  readonly students: { readonly total: number };
};

export type DashboardService = {
  statistics(actor: Actor): Promise<DashboardStatistics>;
  badges(actor: Actor): Promise<BadgeCounts>;
};

/**
 * The five numbers the administrator's menu wears, keyed by the work rather than the table.
 *
 * `accounts` is the roster waiting for a verification decision, `applications` the requests waiting
 * for the office's verdict, `printing` the approved requests with no card cut yet, `tagging` the
 * printed cards nobody has bound an RFID credential to, and `release` the cards sitting on the shelf
 * for their owner. They are named after the questions a person asks ("what is waiting in Print ID?")
 * rather than after the columns that answer them, because a badge that reads `pending_print` invites
 * somebody to work out which status is meant.
 */
export type BadgeCounts = {
  readonly accounts: number;
  readonly applications: number;
  readonly printing: number;
  readonly tagging: number;
  readonly release: number;
};

/**
 * The three modules that already own the five queues, asked only for the read each screen calls.
 *
 * This is the whole reason a badge can be trusted: the number is the `total` of the list the section
 * shows, not a second query written beside it. The alternative - grouped `COUNT`s over `student_accounts`,
 * `id_applications` and `id_records` - is cheaper and wrong, because the screens do not count statuses.
 * Waiting to print asks for an uncut approved request or an unprinted card of its own, and excludes a
 * student who already holds a live card; the tagging shelf excludes a card whose owner wears a
 * credential. Those are predicates, and a copy of a predicate is a second thing to get right.
 */
export type DashboardQueuePorts = {
  readonly students: Pick<StudentsService, 'list'>;
  readonly review: Pick<ReviewService, 'queue'>;
  readonly idRecords: Pick<IdRecordsService, 'queue' | 'waitingToPrint'>;
};

export type DashboardServiceDependencies = {
  readonly repository: DashboardRepository;
  readonly queues: DashboardQueuePorts;
};

/**
 * The groups become an exhaustive record. The cast is the schema's promise: each status column
 * carries a CHECK listing exactly the shared vocabulary, so a group key outside it is a row the
 * database refused to store, not a case this function has to handle.
 */
function breakdown<TStatus extends string>(
  vocabulary: readonly TStatus[],
  rows: readonly StatusCount[],
): StatusBreakdown<TStatus> {
  const byStatus = Object.fromEntries(vocabulary.map((status) => [status, 0])) as Record<
    TStatus,
    number
  >;
  for (const row of rows) byStatus[row.status as TStatus] = row.count;
  return { total: rows.reduce((sum, row) => sum + row.count, 0), byStatus };
}

/**
 * The same zero-fill, with a place for what the vocabulary does not name.
 *
 * `breakdown` may assume a group key outside its list is a row the CHECK refused to store. This one
 * cannot: the programme columns predate the two lists, carry nulls where the desk never asked, and
 * hold `Grade 11`-style wording from before 2026-11-22. Those students are counted, and counted as
 * unrecorded, rather than dropped from the answer as though the office had never heard of them.
 */
function programme<TValue extends string>(
  vocabulary: readonly TValue[],
  rows: readonly ValueCount[],
): ProgrammeBreakdown<TValue> {
  const byValue = Object.fromEntries(vocabulary.map((value) => [value, 0])) as Record<
    TValue,
    number
  >;
  let unrecorded = 0;
  for (const row of rows) {
    if (row.value !== null && (vocabulary as readonly string[]).includes(row.value)) {
      byValue[row.value as TValue] = row.count;
    } else {
      unrecorded += row.count;
    }
  }
  return { byValue, unrecorded };
}

export function createDashboardService(deps: DashboardServiceDependencies): DashboardService {
  const { repository, queues } = deps;

  return {
    async statistics(actor) {
      if (actor.role !== 'admin') {
        throw forbidden("The dashboard is the office's view of the whole system.");
      }

      const counts = await repository.counts();

      return {
        accounts: breakdown(STUDENT_ACCOUNT_STATUSES, counts.accounts),
        applications: breakdown(APPLICATION_STATUSES, counts.applications),
        idRecords: breakdown(ID_RECORD_STATUSES, counts.idRecords),
        programme: {
          grades: programme(GRADES, counts.studentsByGrade),
          tracks: programme(TRACKS, counts.studentsByTrack),
        },
        students: { total: counts.studentsTotal },
      };
    },

    /**
     * Ask each of the five queues for its first page of one row, and keep only the total.
     *
     * One row is not a mistake: `total` is counted on the filtered base by every one of these reads,
     * so the cheapest honest way to take it is to ask for the smallest page the same read accepts. What
     * the office gets for it is a badge that cannot lie about the list behind it.
     *
     * Nothing here is filtered by what the administrator is currently looking at on that screen -
     * a search box in the list narrows the list, not the work.
     */
    async badges(actor) {
      if (actor.role !== 'admin') {
        throw forbidden('Only the office is told how much work is waiting in it.');
      }

      const [accounts, applications, printing, tagging, release] = await Promise.all([
        queues.students.list({ accountStatus: 'pending', page: 1, perPage: 1 }),
        queues.review.queue({ page: 1, perPage: 1 }),
        queues.idRecords.waitingToPrint({ page: 1, perPage: 1 }),
        queues.idRecords.queue({ status: 'printed', rfid: 'untagged', page: 1, perPage: 1 }),
        queues.idRecords.queue({ status: 'ready_for_release', page: 1, perPage: 1 }),
      ]);

      return {
        accounts: accounts.total,
        applications: applications.total,
        printing: printing.total,
        tagging: tagging.total,
        release: release.total,
      };
    },
  };
}
