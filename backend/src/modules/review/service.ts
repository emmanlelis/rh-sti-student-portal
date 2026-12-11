import {
  REVIEW_ITEM_KEYS,
  decisionPath,
  isReviewQueueStatus,
  rejectedItems,
  type ApplicationStatus,
  type ReviewItemKey,
  type ReviewStatus,
} from '@rh-sti/shared';

import { ERROR_CODES, NotFoundError, conflict, unprocessable } from '../../http/errors.js';
import { logger } from '../../config/logger.js';
import type { Actor } from '../../http/request-context.js';
import type { ApplicationDetailView, ApplicationsService } from '../applications/service.js';
import type { ApplicationsRepository } from '../applications/repository.js';
import { toProfilePhotoView, type ProfilePhotoView } from '../students/service.js';
import type { ReviewDecisionBody, ReviewQueueQuery } from './schemas.js';
import type { QueueItem, ReviewRepository } from './repository.js';

/**
 * The administrator's decisions on a submitted application (requirements section 6).
 *
 * Three rules are enforced here and nowhere else:
 *
 * 1. A decision is only ever made about the application in the URL, from the status it is
 *    actually in. The state machine in `@rh-sti/shared` decides whether that is possible,
 *    so a client cannot talk an application into a status it has not earned.
 * 2. An approval means every part of the application was approved. Leaving the photograph
 *    "pending" while calling the application approved would put two answers in the table at
 *    once, and the printing phase would have to guess which one to believe.
 * 3. A decision that another administrator already made is refused, not applied twice.
 */

export type ReviewQueueResult = {
  readonly items: readonly ReviewQueueItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/** The queue row as the API returns it - the same facts, renamed for the wire. */
export type ReviewQueueItem = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  readonly studentId: string;
  readonly studentNumber: string;
  readonly accountStatus: string | null;
  /** `student` from the portal, `office` from the counter. The screen tags the second one. */
  readonly source: string;
  readonly fullName: string;
  readonly grade: string | null;
  readonly track: string | null;
  /**
   * The student's own picture, so a queue row can show a face without a read per row.
   *
   * A view and never a storage key - the same `ProfilePhotoView` the roster list and the student's own
   * record answer with, built by the same function, because three screens naming one picture should not
   * each decide what the address of its bytes is.
   */
  readonly profilePhoto: ProfilePhotoView | null;
  readonly type: string;
  readonly status: ApplicationStatus;
  readonly submittedAt: Date | null;
  readonly updatedAt: Date;
  readonly review: {
    readonly photo: ReviewStatus;
    readonly signature: ReviewStatus;
    readonly info: ReviewStatus;
    readonly reason: string | null;
  };
};

export type ReviewService = {
  queue(query: ReviewQueueQuery): Promise<ReviewQueueResult>;
  decide(
    actor: Actor,
    applicationId: string,
    body: ReviewDecisionBody,
  ): Promise<{ application: ApplicationDetailView }>;
};

export type ReviewServiceDependencies = {
  readonly queue: ReviewRepository;
  readonly applications: ApplicationsRepository;
  readonly applicationsService: ApplicationsService;
};

/** An approval with a rejected item is a contradiction, and the message says what to do. */
function rejectedItemComplaint(items: Partial<Record<ReviewItemKey, ReviewStatus>>): string | null {
  const rejected = rejectedItems(items);
  return rejected.length > 0
    ? `Approving an application approves ${rejected.join(', ')}. Request corrections instead.`
    : null;
}

function verdictsFor(
  decision: ReviewDecisionBody['decision'],
  supplied: Partial<Record<ReviewItemKey, ReviewStatus>>,
): Partial<Record<ReviewItemKey, ReviewStatus>> {
  // Only an approval writes all three at once. A rejection or a send-back records exactly the
  // verdicts the administrator typed and leaves the rest alone, because "the photo is fine
  // but this application is rejected" is a real thing that happens.
  if (decision !== 'approve') return supplied;
  return Object.fromEntries(
    REVIEW_ITEM_KEYS.map((key) => [key, supplied[key] ?? ('approved' as ReviewStatus)]),
  );
}

function toItem(row: QueueItem): ReviewQueueItem {
  return {
    applicationId: row.applicationId,
    applicationNumber: row.applicationNumber,
    studentId: row.studentId,
    studentNumber: row.studentNumber,
    accountStatus: row.accountStatus,
    source: row.source,
    fullName: row.fullName,
    grade: row.grade,
    track: row.track,
    profilePhoto: toProfilePhotoView({ id: row.studentId, profilePhoto: row.profilePhoto }),
    type: row.type,
    status: row.status,
    submittedAt: row.submittedAt,
    updatedAt: row.updatedAt,
    review: {
      photo: row.photoReviewStatus,
      signature: row.signatureReviewStatus,
      info: row.infoReviewStatus,
      reason: row.decisionReason,
    },
  };
}

export function createReviewService(deps: ReviewServiceDependencies): ReviewService {
  const { queue, applications, applicationsService } = deps;

  return {
    async queue(query) {
      if (query.status && !isReviewQueueStatus(query.status)) {
        // A queue filtered to `draft` or `released` is empty by definition, and an empty
        // screen would read as "no work". This is a client bug, so it is answered as one.
        throw unprocessable(`"${query.status}" is not a status the review queue holds.`, [
          { path: 'status', message: 'Filter by submitted or under_review.' },
        ]);
      }

      const offset = (query.page - 1) * query.perPage;
      const result = await queue.queue({
        ...(query.status ? { status: query.status } : {}),
        ...(query.source ? { source: query.source } : {}),
        ...(query.studentId ? { studentId: query.studentId } : {}),
        limit: query.perPage,
        offset,
      });

      return {
        items: result.items.map(toItem),
        page: query.page,
        perPage: query.perPage,
        total: result.total,
        totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(result.total / query.perPage)) : 1,
      };
    },

    async decide(actor, applicationId, body) {
      const row = await applications.findById(applicationId);
      if (!row) throw new NotFoundError('Application');

      const path = decisionPath(body.decision, row.status);
      if (!path) {
        // The application is not in the queue: it is a draft, it was already decided, or it
        // has moved on to printing. Saying which, and which status, is what tells the
        // reviewer to reload rather than retry.
        throw conflict(
          `An application that is "${row.status}" cannot be ${pastTense(body.decision)}.`,
          ERROR_CODES.applicationNotEditable,
        );
      }

      const supplied = body.items ?? {};
      if (body.decision === 'approve') {
        const complaint = rejectedItemComplaint(supplied);
        if (complaint) throw unprocessable(complaint);
      }

      const recorded = await applications.recordDecision({
        applicationId: row.id,
        fromStatus: row.status,
        path,
        decidedBy: { userId: actor.userId, role: actor.role },
        reason: body.reason ?? null,
        items: verdictsFor(body.decision, supplied),
      });

      if (!recorded) {
        // Read as `submitted`, decided as `submitted`, and meanwhile a colleague pressed a
        // button. Their decision stands; this one is refused instead of overwriting theirs.
        throw conflict(
          'This application was decided by someone else while you were reviewing it.',
          ERROR_CODES.conflict,
        );
      }

      logger.info(
        {
          action: 'application.decision',
          applicationId: row.id,
          applicationNumber: row.applicationNumber,
          decision: body.decision,
          fromStatus: row.status,
          toStatus: recorded.status,
          administratorId: actor.userId,
        },
        'Application decision recorded.',
      );

      // Re-read through the student-facing view so the response carries the new status, the
      // verdicts and the full timeline - the same object the student will now see.
      return { application: await applicationsService.detail(actor, recorded.id) };
    },
  };
}

/** For the message a reviewer reads, not for anything the code decides. */
function pastTense(decision: ReviewDecisionBody['decision']): string {
  return decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'sent back';
}
