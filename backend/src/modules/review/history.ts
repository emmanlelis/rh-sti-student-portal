import type { Knex } from 'knex';
import type { ApplicationStatus, UserRole } from '@rh-sti/shared';

/**
 * Reading and writing `application_status_history`.
 *
 * Both the student's submit and the administrator's decision record transitions, so the
 * row shape and the insert live in one place instead of being written twice by two modules
 * that would then disagree about what a history entry means.
 *
 * The table is append-only at the database level (see the Phase 3 migration), which is what
 * makes this an adequate answer to requirement 17's "audit logging for sensitive
 * administrative actions": there is no code path, and no SQL statement, that can rewrite a
 * decision after the fact.
 */

export const STATUS_HISTORY_TABLE = 'application_status_history';

/** One recorded transition, as the API returns it. */
export type StatusHistoryEntry = {
  readonly id: string;
  readonly applicationId: string;
  readonly fromStatus: ApplicationStatus;
  readonly toStatus: ApplicationStatus;
  readonly changedBy: string | null;
  readonly changedByRole: UserRole;
  readonly reason: string | null;
  readonly occurredAt: Date;
};

/** What a caller supplies to record one. `reason` is checked by the database, not here. */
export type StatusHistoryWrite = {
  readonly applicationId: string;
  readonly fromStatus: ApplicationStatus;
  readonly toStatus: ApplicationStatus;
  readonly changedBy: string | null;
  readonly changedByRole: UserRole;
  readonly reason: string | null;
};

export type StatusHistoryRepository = {
  /** Oldest first - the order a timeline is rendered in. */
  listFor(applicationId: string): Promise<readonly StatusHistoryEntry[]>;
};

type HistoryDbRow = {
  id: string;
  application_id: string;
  from_status: string;
  to_status: string;
  changed_by: string | null;
  changed_by_role: string;
  reason: string | null;
  occurred_at: Date;
};

function toEntry(row: HistoryDbRow): StatusHistoryEntry {
  return {
    id: row.id,
    applicationId: row.application_id,
    fromStatus: row.from_status as ApplicationStatus,
    toStatus: row.to_status as ApplicationStatus,
    changedBy: row.changed_by,
    changedByRole: row.changed_by_role as UserRole,
    reason: row.reason,
    occurredAt: row.occurred_at,
  };
}

/**
 * Appends entries in the order given, on the caller's connection.
 *
 * A caller that must not half-record a transition passes the transaction it already holds,
 * which is the whole point: the status change and its history row commit together or neither
 * does.
 *
 * `now()` is frozen inside a transaction, so two rows written by one decision - a submitted
 * application passes through `under_review` on its way to a verdict - would otherwise share
 * a timestamp, and `ORDER BY occurred_at` would return them in arbitrary order. The position
 * adds one millisecond per step: the decision still reads as one instant of work, and the
 * steps within it stay in the order they were taken. A millisecond rather than a microsecond
 * because that is the finest difference a JavaScript client can see, and the timeline is
 * rendered by one.
 *
 * Two details here are things only a live server tells you. `make_interval` has no
 * microseconds parameter - its fractional unit is `secs double precision` - and a bound
 * parameter arrives as `unknown`, which resolves against no signature at all. Hence the
 * explicit cast, and the seconds unit.
 */
export async function appendStatusHistory(
  client: Knex | Knex.Transaction,
  entries: readonly StatusHistoryWrite[],
): Promise<readonly StatusHistoryEntry[]> {
  const written: StatusHistoryEntry[] = [];

  for (const [index, entry] of entries.entries()) {
    const row = await client(STATUS_HISTORY_TABLE)
      .insert({
        application_id: entry.applicationId,
        from_status: entry.fromStatus,
        to_status: entry.toStatus,
        changed_by: entry.changedBy,
        changed_by_role: entry.changedByRole,
        reason: entry.reason,
        occurred_at: client.raw('now() + make_interval(secs => ?::double precision)', [
          index / 1_000,
        ]),
      })
      .returning('*')
      .then((result) => (Array.isArray(result) ? result[0] : result) as HistoryDbRow);

    written.push(toEntry(row));
  }

  return written;
}

export function createStatusHistoryRepository(db: Knex): StatusHistoryRepository {
  return {
    async listFor(applicationId) {
      const rows = await db(STATUS_HISTORY_TABLE)
        .where({ application_id: applicationId })
        .orderBy('occurred_at', 'asc')
        .select('*');

      return (rows as HistoryDbRow[]).map(toEntry);
    },
  };
}
