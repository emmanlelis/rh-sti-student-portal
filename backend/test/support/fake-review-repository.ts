import type { ApplicationStatus, StudentAccountStatus } from '@rh-sti/shared';

import type { ApplicationRow } from '../../src/modules/applications/repository.js';
import type {
  QueueFilter,
  QueueItem,
  QueueResult,
  ReviewRepository,
} from '../../src/modules/review/repository.js';
import type { StudentsRepository } from '../../src/modules/students/repository.js';
import type { FakeApplicationsRepository } from './fake-applications-repository.js';

/**
 * In-memory stand-in for the review queue query.
 *
 * It reads the applications fake rather than keeping its own copy, because a queue that
 * drifts from the rows would let a test pass that shows a decided application still waiting
 * for a decision - the exact confusion the real JOIN exists to avoid.
 *
 * The ordering is the part worth reproducing: oldest submission first, which is what makes
 * the queue fair, and what the `id_applications_submitted_idx` partial index exists to serve.
 */
const QUEUE_STATUSES: readonly ApplicationStatus[] = ['submitted', 'under_review'];

export class FakeReviewRepository implements ReviewRepository {
  constructor(
    private readonly applications: FakeApplicationsRepository,
    private readonly students: StudentsRepository,
  ) {}

  /** Every queue row this fake would currently answer with, in queue order. */
  async all(): Promise<readonly QueueItem[]> {
    const rows = this.applications
      .liveRows()
      .filter((row) => QUEUE_STATUSES.includes(row.status))
      .sort(
        (a, b) =>
          (a.submittedAt?.getTime() ?? 0) - (b.submittedAt?.getTime() ?? 0) ||
          a.updatedAt.getTime() - b.updatedAt.getTime(),
      );

    return Promise.all(rows.map((row) => this.toItem(row)));
  }

  async queue(filter: QueueFilter): Promise<QueueResult> {
    const wanted = await this.all();
    const filtered = wanted.filter(
      (item) =>
        (!filter.status || item.status === filter.status) &&
        (!filter.studentId || item.studentId === filter.studentId) &&
        (!filter.source || item.source === filter.source),
    );

    return {
      items: filtered.slice(filter.offset, filter.offset + filter.limit),
      total: filtered.length,
    };
  }

  private async toItem(row: ApplicationRow): Promise<QueueItem> {
    const student = await this.students.findById(row.studentId);
    const account = await this.students.accountByStudentId(row.studentId);

    return {
      applicationId: row.id,
      applicationNumber: row.applicationNumber,
      studentId: row.studentId,
      studentNumber: student?.studentNumber ?? '',
      accountStatus: (account?.status as StudentAccountStatus | null) ?? null,
      fullName: row.fullName,
      grade: row.grade,
      track: row.track,
      profilePhoto: student?.profilePhoto ?? null,
      type: row.type,
      status: row.status,
      source: row.source,
      submittedAt: row.submittedAt,
      updatedAt: row.updatedAt,
      photoReviewStatus: row.photoReviewStatus,
      signatureReviewStatus: row.signatureReviewStatus,
      infoReviewStatus: row.infoReviewStatus,
      decisionReason: row.decisionReason,
    };
  }
}
