import { randomUUID } from 'node:crypto';

import type {
  StatusHistoryEntry,
  StatusHistoryRepository,
  StatusHistoryWrite,
} from '../../src/modules/review/history.js';

/**
 * In-memory stand-in for `application_status_history`.
 *
 * The point of this fake is that a unit test can assert on the *record*, not only on the new
 * status: "approving a freshly submitted application writes two history rows, and the second
 * one carries the remark" is requirement 7 and 8 stated as something a machine can check
 * without PostgreSQL.
 *
 * Rows are append-only here too, and timestamps advance by a millisecond per append so the
 * order the real database sorts by matches the order they were written in.
 */
const BASE_TIME = Date.UTC(2026, 5, 1);

export class FakeStatusHistoryRepository implements StatusHistoryRepository {
  readonly entries: StatusHistoryEntry[] = [];

  /** Test hook: the transition a test needs without driving the API to reach it. */
  append(write: StatusHistoryWrite): StatusHistoryEntry {
    const entry: StatusHistoryEntry = {
      id: randomUUID(),
      applicationId: write.applicationId,
      fromStatus: write.fromStatus,
      toStatus: write.toStatus,
      changedBy: write.changedBy,
      changedByRole: write.changedByRole,
      reason: write.reason,
      occurredAt: new Date(BASE_TIME + this.entries.length),
    };
    this.entries.push(entry);
    return entry;
  }

  /** Everything recorded for one application, oldest first. */
  forApplication(applicationId: string): readonly StatusHistoryEntry[] {
    return this.entries.filter((entry) => entry.applicationId === applicationId);
  }

  async listFor(applicationId: string): Promise<readonly StatusHistoryEntry[]> {
    return this.forApplication(applicationId);
  }

  /**
   * The one door in this table, and the reason it exists: a purge.
   *
   * `append` is the only other writer here, and the entries are `readonly` for the same reason the
   * trigger exists — but the real transaction does delete an application's decisions when it purges
   * the row, on the strength of a ticket no other statement can hold. The fake drops them on the same
   * call, so a test that asserts what a purge leaves behind sees the same emptiness PostgreSQL does.
   * What the fake cannot model is the refusal: that rule is a trigger, and the integration suite
   * proves it.
   */
  removeFor(applicationId: string): void {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      if (this.entries[index]?.applicationId === applicationId) void this.entries.splice(index, 1);
    }
  }
}
