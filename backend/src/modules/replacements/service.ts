import { randomUUID } from 'node:crypto';

import {
  canTransition,
  type ApplicationStatus,
  type DocumentType,
  type IdRecordStatus,
} from '@rh-sti/shared';

import { logger } from '../../config/logger.js';
import { AppError, ERROR_CODES, NotFoundError, conflict, forbidden } from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import { documentStorageKey } from '../../services/storage/index.js';
import {
  StorageObjectMissingError,
  type StorageKey,
  type StorageProvider,
} from '../../services/storage/provider.js';
import type { ApplicationDetailView, ApplicationsService } from '../applications/service.js';
import { studentNotEligibleError } from '../id-records/service.js';
import { isUniqueViolation } from '../users/repository.js';
import {
  REPLACEMENT_ELIGIBLE_CARD_STATUSES,
  type CopyableDocument,
  type DecisionOutcome,
  type IssuanceOutcome,
  type NewDocumentCopy,
  type ReplacementCardRow,
  type ReplacementDecision,
  type ReplacementRequestRow,
  type ReplacementsRepository,
  type StageAOutcome,
} from './repository.js';
import type { OpenReplacementRequestBody } from './schemas.js';

/**
 * Stage A: a student asking for a replacement card.
 *
 * One request creates three things and suspends a fourth - `A_new`, its copied documents, the
 * ledger row, and `A_old` moved to `replacement_requested` - and they either all commit or none
 * of them does. Everything that decides *whether* the request may exist is in this file; the
 * repository decides what the rows actually said once the locks were held.
 *
 * Four rules are worth naming, because each one is a decision that could have gone the other
 * way:
 *
 * 1. The idempotent fast path runs before the editable-application guard. A student whose
 *    replacement draft is sitting in front of them is not in conflict with themselves, and a
 *    409 on a page reload would read as "your request was refused" when it was accepted.
 * 2. Ownership is read through the card's application, not through `id_records.student_id`.
 *    That column has no foreign key by decision, so it is a copy of a fact rather than the fact;
 *    when the two disagree the row is corrupt and the answer is 500, not whichever one the
 *    caller happened to ask about.
 * 3. Only a `released` card may be replaced, and a deactivated one is not made eligible by
 *    inference - see `REPLACEMENT_ELIGIBLE_CARD_STATUSES`.
 * 4. The files are copied, not re-uploaded. The bytes an administrator already approved are the
 *    student's own photograph and signature; asking for them again would be a new document rule,
 *    and pointing `A_new` at the original storage key would make two rows whose lifetimes are
 *    supposed to be independent share one file. The copies are `pending` and version 1: a
 *    replacement is judged again.
 */

export type ReplacementRequestView = {
  readonly id: string;
  readonly studentId: string;
  readonly idRecordId: string;
  readonly resultingApplicationId: string;
  readonly reasonType: string;
  readonly reasonDetail: string | null;
  readonly status: string;
  /** The status `A_old` is restored to if this request is withdrawn or refused. */
  readonly previousApplicationStatus: string;
  readonly reviewedBy: string | null;
  readonly reviewedByRole: string | null;
  readonly reviewedAt: Date | null;
  readonly reviewNotes: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

export type OpenReplacementResult = {
  readonly request: ReplacementRequestView;
  readonly application: ApplicationDetailView;
};

/**
 * A resolution answers with three things, because it changes three things: the ledger, the
 * replacement application it ends, and the original application it puts back.
 */
export type ResolveReplacementResult = {
  readonly request: ReplacementRequestView;
  readonly application: ApplicationDetailView;
  readonly restoredApplication: ApplicationDetailView;
};

/** The card issuance produced, as the API describes it. */
export type ReplacementCardView = {
  readonly id: string;
  readonly idNumber: string;
  readonly studentId: string;
  readonly applicationId: string;
  readonly issueType: string;
  /** The card this one supersedes, which is how the chain is read back without a recursive query. */
  readonly replacedFromRecordId: string | null;
  readonly status: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/**
 * An issuance answers with three things, because it changes three rows and creates a fourth: the
 * ledger, the original application it closes, the card it retires, and the card that replaces it.
 *
 * The replacement application is not in the answer. Its status is what an administrator approved a
 * moment ago and issuance leaves it exactly where the review put it - the new card is
 * `pending_print`, and the printing phase moves the application on from there.
 */
export type IssueReplacementResult = {
  readonly request: ReplacementRequestView;
  readonly record: ReplacementCardView;
  readonly replacedApplication: ApplicationDetailView;
};

export type ReplacementService = {
  open(actor: Actor, body: OpenReplacementRequestBody): Promise<OpenReplacementResult>;
  reject(actor: Actor, requestId: string, reason: string): Promise<ResolveReplacementResult>;
  withdraw(actor: Actor, requestId: string): Promise<ResolveReplacementResult>;
  issue(actor: Actor, requestId: string): Promise<IssueReplacementResult>;
};

export type ReplacementServiceDependencies = {
  readonly repository: ReplacementsRepository;
  readonly storage: StorageProvider;
  readonly applicationsService: ApplicationsService;
};

/** The same mapping `documents/service.ts` uses to name a download; one rule, two callers. */
function extensionFor(mimeType: string): string {
  return mimeType === 'image/png' ? 'png' : 'jpg';
}

function toView(row: ReplacementRequestRow): ReplacementRequestView {
  return {
    id: row.id,
    studentId: row.studentId,
    idRecordId: row.idRecordId,
    resultingApplicationId: row.resultingApplicationId,
    reasonType: row.reasonType,
    reasonDetail: row.reasonDetail,
    status: row.status,
    previousApplicationStatus: row.previousApplicationStatus,
    reviewedBy: row.reviewedBy,
    reviewedByRole: row.reviewedByRole,
    reviewedAt: row.reviewedAt,
    reviewNotes: row.reviewNotes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The card, as the issuance answer and its idempotent repeat describe it. */
function toCardView(row: ReplacementCardRow): ReplacementCardView {
  return {
    id: row.id,
    idNumber: row.idNumber,
    studentId: row.studentId,
    applicationId: row.applicationId,
    issueType: row.issueType,
    replacedFromRecordId: row.replacedFromRecordId,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * A row the schema says cannot exist has turned up. The student cannot fix that by trying
 * differently, so it is logged with both ids and answered as a server error.
 *
 * `clientMessage` names the operation that failed, because the alarm is the same but the reader is
 * not: somebody whose card could not be issued is told something different from somebody whose
 * request could not be opened, and neither is asking again their problem.
 */
function integrityAlarm(
  facts: Record<string, unknown>,
  message: string,
  clientMessage = 'This replacement request could not be opened. Please tell the office.',
): AppError {
  logger.error({ action: 'replacement.integrity_alarm', ...facts }, message);
  return new AppError({
    status: 500,
    code: ERROR_CODES.internal,
    message: clientMessage,
  });
}

/**
 * `id_records.student_id` carries no foreign key by decision, so nothing in the schema stops it
 * from naming a different student than the application the card came from. Whichever half is
 * wrong, the row is corrupt and the student cannot fix it by asking again.
 */
function pairingBrokenError(cardStudentId: string, applicationStudentId: string): AppError {
  return integrityAlarm(
    { cardStudentId, applicationStudentId },
    'A card names a different student than the application that produced it.',
  );
}

/**
 * The refusals, each built in exactly one place.
 *
 * Stage A looks at every one of these twice: once from unlocked reads, before a single byte is
 * copied, and once inside the transaction, after the locks. Both have to say the same thing in
 * the same words, or the answer a student gets depends on how lucky the timing was.
 */

function notOwnerError(): AppError {
  return forbidden('You may only replace your own card.');
}

function ineligibleCardError(cardStatus: IdRecordStatus): AppError {
  return conflict(
    `A card that is "${cardStatus}" has not been released to you, so there is nothing to replace.`,
    ERROR_CODES.replacementNotEligible,
  );
}

function neverApprovedError(applicationStatus: ApplicationStatus): AppError {
  return conflict(
    `The application behind this card is "${applicationStatus}", which was never approved, so it cannot be replaced.`,
    ERROR_CODES.replacementNotEligible,
  );
}

function editableSlotError(): AppError {
  return conflict(
    'Finish or submit the application you already have open before requesting a replacement.',
    ERROR_CODES.editableApplicationExists,
  );
}

/** Everything `openStageA` can report except a creation and a concurrent winner's request. */
type StageARefusal = Exclude<
  StageAOutcome,
  { readonly kind: 'created' } | { readonly kind: 'already_open' }
>;

/**
 * What the student is told when the transaction refused to create anything.
 *
 * A deterministic precondition that is not met gets its own code, so the UI can branch on it;
 * only a genuinely lost race gets the generic `CONFLICT`, and that path is the 23505 handler in
 * `open()`, not anything here.
 */
function refusalError(outcome: StageARefusal): AppError {
  switch (outcome.kind) {
    case 'card_not_found':
      return new NotFoundError('ID record');
    case 'card_status':
      return ineligibleCardError(outcome.cardStatus);
    case 'application_status':
      return neverApprovedError(outcome.applicationStatus);
    case 'not_owner':
      return notOwnerError();
    case 'editable_slot_taken':
      return editableSlotError();
    case 'application_not_found':
      // `application_id` is a NOT NULL foreign key, so PostgreSQL cannot produce this row
      // without its application. The branch exists so no outcome is silently unhandled.
      return integrityAlarm(
        { idRecordId: outcome.kind },
        'An id_records row points at an application that is not there.',
      );
    case 'pairing_broken':
      return pairingBrokenError(outcome.cardStudentId, outcome.applicationStudentId);
    case 'student_deleted':
    case 'student_not_verified':
      // The same error object a first issue builds, from the same two facts. A replacement is a
      // second card for the same student, so "this student cannot be given a card" means exactly
      // what it means on `POST /id-records`, and the office should not have to learn a second
      // vocabulary for the same desk.
      return studentNotEligibleError(outcome);
  }
}

/**
 * The resolution refusals, built in one place for the same reason Stage A's are: the unlocked
 * pre-check and the locked transaction have to say the same thing in the same words.
 *
 * `REPLACEMENT_ALREADY_RESOLVED` is not a lost race in the sense the house convention reserves the
 * generic `CONFLICT` for. Nothing here is a guarded statement that matched zero rows or a backstop
 * index that fired: the transaction read the ledger, found it closed, and can say in one word how.
 * That answer is stable - it does not change if the caller asks again in a minute - so it earns a
 * specific code, and the client that already withdrew its request gets 200 rather than a retry loop.
 */
function alreadyResolvedError(status: string): AppError {
  return conflict(
    `This replacement request is already ${status}, so it cannot be resolved again.`,
    ERROR_CODES.replacementAlreadyResolved,
  );
}

function notResolvableError(
  decision: ReplacementDecision,
  applicationStatus: ApplicationStatus,
): AppError {
  return conflict(
    decision === 'withdrawn'
      ? `The replacement application is "${applicationStatus}", which the office already has, so it is no longer yours to withdraw.`
      : `The replacement application is "${applicationStatus}", which cannot be rejected from there.`,
    ERROR_CODES.replacementNotResolvable,
  );
}

function decisionRefusal(
  outcome: Exclude<DecisionOutcome, { readonly kind: 'resolved' | 'already_resolved' }>,
): AppError {
  switch (outcome.kind) {
    case 'request_not_found':
      // The row existed a moment ago and does not now. Either way there is nothing to resolve, and
      // the answer a client can act on is the one that says it is gone.
      return new NotFoundError('Replacement request');
    case 'not_owner':
      // Decided from the locked row, and phrased without the verb: the same guard answers a student
      // who reached for somebody else's withdrawal.
      return forbidden('This replacement request belongs to another student.');
    case 'new_application_not_decidable':
      return notResolvableError(outcome.decision, outcome.applicationStatus);
    case 'application_missing':
      return integrityAlarm(
        { applicationId: outcome.applicationId },
        'A replacement ledger points at an application that is not there.',
      );
    case 'ledger_disagreed':
      return integrityAlarm(
        { field: outcome.field },
        'The replacement ledger and the rows it names disagree.',
      );
    case 'old_application_not_suspended':
      return integrityAlarm(
        { applicationStatus: outcome.applicationStatus },
        'A replacement request is open while the application it suspended is not suspended.',
      );
    case 'restore_unreachable':
      return integrityAlarm(
        { previousApplicationStatus: outcome.previousApplicationStatus },
        'A replacement ledger captured a status the suspended application cannot be restored to.',
      );
  }
}

/**
 * The issuance refusals, built in one place like the other two sets.
 *
 * Only three of them are a caller's to act on, and all three are deterministic preconditions: the
 * student whose account is not verified, the card that was never released, and the application
 * nobody has approved. A lost
 * race is not one of them - an issuance that arrives at a ledger somebody else already issued
 * answers 200 with the card that exists, and one that arrives at a ledger somebody else closed
 * answers with the code that says so.
 */
function cardNotReleasedError(cardStatus: IdRecordStatus): AppError {
  return conflict(
    `The card this request replaces has status "${cardStatus}", which is not a released card, so there is nothing to issue against.`,
    ERROR_CODES.replacementNotIssuable,
  );
}

function notApprovedError(applicationStatus: ApplicationStatus): AppError {
  return conflict(
    `The replacement application is "${applicationStatus}", which is not approved, so no card may be issued for it.`,
    ERROR_CODES.replacementNotIssuable,
  );
}

/** Everything `issueRefusal` answers with 500, phrased as the row that contradicted the ledger. */
const ISSUANCE_ALARM = 'This replacement card could not be issued. Please tell the office.';

type IssuanceRefusal = Exclude<IssuanceOutcome, { readonly kind: 'issued' | 'already_resolved' }>;

function issueRefusal(outcome: IssuanceRefusal, requestId: string): AppError {
  switch (outcome.kind) {
    case 'request_not_found':
      return new NotFoundError('Replacement request');
    case 'card_status':
      return cardNotReleasedError(outcome.cardStatus);
    case 'new_application_not_approvable':
      return notApprovedError(outcome.applicationStatus);
    case 'student_deleted':
    case 'student_not_verified':
      // Read under the `student_accounts` lock, and phrased by the first issue's own builder: the
      // office that has to verify a student is the same office for both routes.
      return studentNotEligibleError(outcome);
    case 'card_not_found':
      // `replacement_requests.id_record_id` is a NOT NULL foreign key, so the ledger cannot hold a
      // card that is not there. The branch exists so no outcome is silently unhandled.
      return integrityAlarm(
        { requestId },
        'A replacement ledger points at a card that is not there.',
        ISSUANCE_ALARM,
      );
    case 'application_missing':
      return integrityAlarm(
        { applicationId: outcome.applicationId },
        'A replacement ledger points at an application that is not there.',
        ISSUANCE_ALARM,
      );
    case 'ledger_disagreed':
      return integrityAlarm(
        { field: outcome.field },
        'The replacement ledger and the rows it names disagree.',
        ISSUANCE_ALARM,
      );
    case 'old_application_not_suspended':
      return integrityAlarm(
        { applicationStatus: outcome.applicationStatus },
        'A replacement request is open while the application it suspended is not suspended.',
        ISSUANCE_ALARM,
      );
    case 'new_application_not_replacement':
      return integrityAlarm(
        { applicationId: outcome.applicationId, applicationType: outcome.applicationType },
        'A replacement ledger issued a card against an application that is not a replacement.',
        ISSUANCE_ALARM,
      );
    case 'issue_unreachable':
      return integrityAlarm(
        {},
        'The shared state machine no longer allows a suspended application to become replaced.',
        ISSUANCE_ALARM,
      );
  }
}

export function createReplacementService(deps: ReplacementServiceDependencies): ReplacementService {
  const { repository, storage, applicationsService } = deps;

  async function respond(
    actor: Actor,
    request: ReplacementRequestRow,
  ): Promise<OpenReplacementResult> {
    // The application is re-read through the student-facing view, so the response carries the
    // status, the readiness gate and the copied documents exactly as the student's own
    // application page will render them a moment later.
    const application = await applicationsService.detail(actor, request.resultingApplicationId);
    return { request: toView(request), application };
  }

  /**
   * The three objects a resolution changed, each read through the view its reader uses.
   *
   * Both applications are re-read rather than described from the ledger: the student's status page
   * and the administrator's screen render `ApplicationDetailView`, so the response is the same
   * object they will fetch a moment later, including the timeline row that was just appended.
   */
  async function respondToDecision(
    actor: Actor,
    request: ReplacementRequestRow,
    oldApplicationId: string,
  ): Promise<ResolveReplacementResult> {
    return {
      request: toView(request),
      application: await applicationsService.detail(actor, request.resultingApplicationId),
      restoredApplication: await applicationsService.detail(actor, oldApplicationId),
    };
  }

  /**
   * The three objects an issuance produced or changed, each read the way its reader reads it.
   *
   * `record` is supplied by the transaction that created it and re-read on the idempotent path,
   * where the caller did not create anything and the card that exists is the answer. The original
   * application comes back through the same detail view the status page renders, so the row the
   * office just closed and the row the student will see are the same read.
   */
  async function respondToIssuance(
    actor: Actor,
    request: ReplacementRequestRow,
    oldApplicationId: string,
    record?: ReplacementCardRow,
  ): Promise<IssueReplacementResult> {
    const card =
      record ?? (await repository.findRecordByApplicationId(request.resultingApplicationId));
    if (!card) {
      // `id_records_application_unique` and the transaction that wrote both rows make this
      // unreachable; the branch is here so an issued request never answers with a missing card.
      throw integrityAlarm(
        { requestId: request.id, applicationId: request.resultingApplicationId },
        'A replacement request is issued but no card was produced for its application.',
        ISSUANCE_ALARM,
      );
    }

    return {
      request: toView(request),
      record: toCardView(card),
      replacedApplication: await applicationsService.detail(actor, oldApplicationId),
    };
  }

  /** A student actor needs a student record; `resolveStudentScope` supplies it and this says so. */
  function studentIdOf(actor: Actor, decision: ReplacementDecision): string | null {
    if (decision === 'rejected') {
      // Re-asserted rather than trusted, for the same reason `open()` re-asserts the student: the
      // route middleware is one line in one file, and a service reachable from a forgotten route
      // must still refuse.
      if (actor.role !== 'admin') {
        throw forbidden('Only an administrator may reject a replacement request.');
      }
      return null;
    }

    if (actor.role !== 'student' || !actor.studentId) {
      throw forbidden('Only the student who opened a replacement request may withdraw it.');
    }
    return actor.studentId;
  }

  /**
   * Stage B's other half: an administrator refusing a request, or the student ending it.
   *
   * One function, because the two are the same transaction with three words changed - who may ask,
   * which status the replacement application lands in, and what the ledger is called afterwards.
   * Keeping them apart would mean two lock sequences to review instead of one.
   */
  async function resolve(
    actor: Actor,
    requestId: string,
    decision: ReplacementDecision,
    reason: string | null,
  ): Promise<ResolveReplacementResult> {
    const actorStudentId = studentIdOf(actor, decision);

    // Unlocked, and used only to name the rows the transaction must lock - which it cannot ask the
    // ledger for, because the ledger is tier 3, behind both applications.
    const target = await repository.findDecisionTarget(requestId);
    if (!target) throw new NotFoundError('Replacement request');

    // Ownership answered from the pre-read so an intruder is refused before a single row is locked.
    // The transaction answers it again from the locked row, which is the one that decides.
    if (actorStudentId !== null && actorStudentId !== target.studentId) {
      throw forbidden('This replacement request belongs to another student.');
    }

    if (target.ledgerStatus !== 'open') {
      // The idempotent half: asking twice gets the answer that is already on the record, and asking
      // something *else* is refused rather than quietly obeyed. A request an automated job issued is
      // covered by the same rule - `issued` is neither of these decisions, so it is already resolved.
      const existing = await repository.findRequestById(requestId);
      if (!existing) throw new NotFoundError('Replacement request');
      if (existing.status !== decision) throw alreadyResolvedError(existing.status);

      logger.info(
        {
          action: 'replacement.request_already_resolved',
          requestId,
          decision,
          studentId: target.studentId,
        },
        'Replacement request already resolved the same way; nothing written.',
      );
      return respondToDecision(actor, existing, target.oldApplicationId);
    }

    const outcome = await repository.decideReplacement({
      requestId,
      studentId: target.studentId,
      actorStudentId,
      idRecordId: target.idRecordId,
      oldApplicationId: target.oldApplicationId,
      newApplicationId: target.newApplicationId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      decision,
      reason,
    });

    if (outcome.kind === 'already_resolved') {
      // Another decision landed between the pre-read and the lock. If it was the same one, this
      // caller's answer is the request that now exists; if it was not, the record does not change
      // twice, and `A_old` is restored exactly once because only one transaction ever got as far
      // as writing.
      if (outcome.request.status !== decision) throw alreadyResolvedError(outcome.request.status);
      return respondToDecision(actor, outcome.request, target.oldApplicationId);
    }

    if (outcome.kind !== 'resolved') throw decisionRefusal(outcome);

    logger.info(
      {
        action: 'replacement.request_resolved',
        requestId,
        decision,
        studentId: target.studentId,
        oldApplicationId: target.oldApplicationId,
        newApplicationId: outcome.request.resultingApplicationId,
        restoredTo: outcome.request.previousApplicationStatus,
        actorRole: actor.role,
      },
      'Replacement request resolved.',
    );

    return respondToDecision(actor, outcome.request, target.oldApplicationId);
  }

  /**
   * Reads each current file and writes it under a key of its own.
   *
   * Files first, rows second - the same order as an upload, for the same reason: a row that
   * points at nothing is fetched by a reviewer, while a file that points at nothing is only
   * found by the sweep. Every failure path after this point deletes what was written.
   */
  async function copyDocuments(sources: readonly CopyableDocument[]): Promise<{
    readonly copies: readonly NewDocumentCopy[];
    readonly writtenKeys: readonly StorageKey[];
  }> {
    const copies: NewDocumentCopy[] = [];
    const writtenKeys: StorageKey[] = [];

    try {
      for (const source of sources) {
        let body: Buffer;
        try {
          body = await storage.get(source.storageKey);
        } catch (error) {
          if (error instanceof StorageObjectMissingError) {
            logger.error(
              {
                action: 'replacement.document_copy_failed',
                storageKey: source.storageKey,
                err: error,
              },
              'An approved document has no bytes behind it.',
            );
            throw new AppError({
              status: 500,
              code: ERROR_CODES.internal,
              message: 'Stored document could not be read.',
            });
          }
          throw error;
        }

        const documentId = randomUUID();
        const storageKey = documentStorageKey(documentId, extensionFor(source.mimeType));
        await storage.put(storageKey, body);
        writtenKeys.push(storageKey);

        copies.push({
          documentId,
          storageKey,
          documentType: source.documentType,
          mimeType: source.mimeType,
          sizeBytes: source.sizeBytes,
          sha256: source.sha256,
          widthPx: source.widthPx,
          heightPx: source.heightPx,
        });
      }
    } catch (error) {
      await discard(writtenKeys);
      throw error;
    }

    return { copies, writtenKeys };
  }

  async function discard(copies: readonly StorageKey[]): Promise<void> {
    await Promise.all(
      copies.map(async (key) => {
        try {
          await storage.delete(key);
        } catch (cleanupError) {
          logger.error({ storageKey: key, err: cleanupError }, 'Could not delete an unused copy.');
        }
      }),
    );
  }

  return {
    async reject(actor, requestId, reason) {
      return resolve(actor, requestId, 'rejected', reason);
    },

    async withdraw(actor, requestId) {
      // No note: the ledger's `review_notes` is what the *decider* says, and a student ending their
      // own request has nothing to record that the application's own history does not already show.
      return resolve(actor, requestId, 'withdrawn', null);
    },

    /**
     * Stage C: the office issuing the card a request asked for.
     *
     * Four rows move and one is created - the superseded card closes, the new card exists, the
     * original application ends as `replaced`, the ledger becomes `issued` - and either all of it
     * commits or none of it does. There is no note to give and no student to authorise: an
     * issuance is the office's action on any student's request, which is why this path has no
     * ownership check to re-assert beyond the role below.
     */
    async issue(actor, requestId) {
      // Re-asserted rather than trusted, for the reason `studentIdOf` gives: the route middleware
      // is one line in one file, and a service reachable from a forgotten route must still refuse.
      if (actor.role !== 'admin') {
        throw forbidden('Only an administrator may issue a replacement card.');
      }

      // The pre-read a resolution uses, for the same reason and with the same standing: it names
      // the rows the transaction must lock. Whether the request is still open is re-answered from
      // the locked ledger, because between this read and the lock a withdrawal can land.
      const target = await repository.findDecisionTarget(requestId);
      if (!target) throw new NotFoundError('Replacement request');

      if (target.ledgerStatus !== 'open') {
        // Asking twice gets the card that exists, and asking after a refusal or a withdrawal gets
        // the answer that says the request is closed - never a second card.
        const existing = await repository.findRequestById(requestId);
        if (!existing) throw new NotFoundError('Replacement request');
        if (existing.status !== 'issued') throw alreadyResolvedError(existing.status);

        logger.info(
          {
            action: 'replacement.request_already_issued',
            requestId,
            studentId: target.studentId,
          },
          'Replacement request already issued; nothing written.',
        );
        return respondToIssuance(actor, existing, target.oldApplicationId);
      }

      const outcome = await repository.issueReplacement({
        requestId,
        studentId: target.studentId,
        idRecordId: target.idRecordId,
        oldApplicationId: target.oldApplicationId,
        newApplicationId: target.newApplicationId,
        actorUserId: actor.userId,
        actorRole: actor.role,
      });

      if (outcome.kind === 'already_resolved') {
        // Another decision landed between the pre-read and the lock. If it was an issuance, this
        // caller's answer is the request and the card that now exist; if it was a refusal or a
        // withdrawal, nothing is issued on top of it.
        if (outcome.request.status !== 'issued') {
          throw alreadyResolvedError(outcome.request.status);
        }
        return respondToIssuance(actor, outcome.request, target.oldApplicationId);
      }

      if (outcome.kind !== 'issued') throw issueRefusal(outcome, requestId);

      logger.info(
        {
          action: 'replacement.request_issued',
          requestId,
          studentId: target.studentId,
          oldApplicationId: target.oldApplicationId,
          newApplicationId: outcome.request.resultingApplicationId,
          recordId: outcome.record.id,
          replacedRecordId: outcome.record.replacedFromRecordId,
          actorRole: actor.role,
        },
        'Replacement card issued.',
      );

      return respondToIssuance(actor, outcome.request, target.oldApplicationId, outcome.record);
    },

    async open(actor, body) {
      if (actor.role !== 'student' || !actor.studentId) {
        throw forbidden('Only the student may request a replacement for their own card.');
      }
      const studentId = actor.studentId;

      // Rule 1: the fast path first, and it takes no locks. Someone pressing "save" twice on a
      // slow page gets the request they already made.
      const alreadyOpen = await repository.findOpenByStudent(studentId);
      if (alreadyOpen) {
        logger.info(
          {
            action: 'replacement.request_already_open',
            requestId: alreadyOpen.id,
            studentId,
            idRecordId: alreadyOpen.idRecordId,
          },
          'Replacement request already open; nothing created.',
        );
        return respond(actor, alreadyOpen);
      }

      // Unlocked reads: they decide what to copy and give the student a precise 409 before any
      // bytes are written. Each one is evaluated again inside the transaction, where it counts.
      const candidate = await repository.findStageACandidate(body.idRecordId);
      if (!candidate) throw new NotFoundError('ID record');

      // Ownership first, from the half that has a foreign key behind it: a card whose
      // denormalized `student_id` names the wrong person must not reach an integrity alarm on
      // somebody else's behalf. The transaction makes the same two checks in the same order.
      if (candidate.applicationStudentId !== studentId) {
        throw notOwnerError();
      }

      if (candidate.cardStudentId !== candidate.applicationStudentId) {
        throw pairingBrokenError(candidate.cardStudentId, candidate.applicationStudentId);
      }

      // The student's own half of eligibility, in the same place in the order the transaction puts
      // it: after the row-integrity questions, before the card's. An account disabled last week gets
      // this refusal from an unlocked read rather than after the storage copies are staged, which is
      // the only thing the pre-read buys. It is not the answer that decides - `openStageA` takes the
      // `student_accounts` row lock and re-reads both facts, so a verification or a revocation that
      // lands between these two statements is settled in one direction or the other there.
      if (candidate.studentDeletedAt !== null) {
        throw studentNotEligibleError({ kind: 'student_deleted', studentId });
      }

      if (candidate.accountStatus !== 'verified') {
        throw studentNotEligibleError({
          kind: 'student_not_verified',
          studentId,
          accountStatus: candidate.accountStatus,
        });
      }

      if (!REPLACEMENT_ELIGIBLE_CARD_STATUSES.includes(candidate.cardStatus)) {
        throw ineligibleCardError(candidate.cardStatus);
      }

      if (!canTransition(candidate.applicationStatus, 'replacement_requested')) {
        throw neverApprovedError(candidate.applicationStatus);
      }

      if (await repository.findEditableApplicationId(studentId)) {
        throw editableSlotError();
      }

      const sources = await repository.copyableDocuments(candidate.applicationId);
      const needed: readonly DocumentType[] = ['photo', 'signature'];
      const missing = needed.filter(
        (type) => !sources.some((document) => document.documentType === type),
      );
      if (missing.length > 0) {
        // The Phase 2 trigger means an approved application cannot be without either file, so
        // arriving here says the documents were removed underneath it.
        throw integrityAlarm(
          { applicationId: candidate.applicationId, missing },
          'An approved application is missing a current photo or signature.',
        );
      }

      const { copies, writtenKeys } = await copyDocuments(sources);

      let outcome: StageAOutcome;
      try {
        outcome = await repository.openStageA({
          actorUserId: actor.userId,
          actorRole: actor.role,
          studentId,
          idRecordId: candidate.idRecordId,
          reasonType: body.reasonType,
          reasonDetail: body.reasonDetail ?? null,
          documents: copies,
        });
      } catch (error) {
        // The transaction rolled back, so whatever files were written describe nothing.
        await discard(writtenKeys);

        if (
          isUniqueViolation(error, 'replacement_requests_one_open_per_student') ||
          isUniqueViolation(error, 'replacement_requests_one_open_per_id_record')
        ) {
          // Not the retry case - the fast path and the in-transaction lookup both cover that -
          // but two genuinely simultaneous requests, which is what the partial unique indexes
          // exist for. One of them committed; this one is a lost race and gets the generic code,
          // because the caller's next read will show the request that won.
          throw conflict('A replacement request was just opened. Reload to see it.');
        }
        throw error;
      }

      // Only a creation keeps the bytes. A refusal or a concurrent request means this call
      // committed nothing, so its copies describe no row and would otherwise sit in the bucket
      // until the orphan sweep found them.
      if (outcome.kind !== 'created') {
        await discard(writtenKeys);
      }

      switch (outcome.kind) {
        case 'already_open': {
          // A second tab won the race between the fast path and this transaction. Its request is
          // the answer, and its files are the ones the row points at.
          logger.info(
            {
              action: 'replacement.request_already_open',
              requestId: outcome.request.id,
              studentId,
            },
            'Replacement request opened by a concurrent call.',
          );
          return respond(actor, outcome.request);
        }
        case 'created': {
          logger.info(
            {
              action: 'replacement.request_opened',
              requestId: outcome.request.id,
              studentId,
              idRecordId: candidate.idRecordId,
              oldApplicationId: candidate.applicationId,
              newApplicationId: outcome.request.resultingApplicationId,
              previousApplicationStatus: outcome.request.previousApplicationStatus,
              reasonType: outcome.request.reasonType,
              documentsCopied: copies.length,
            },
            'Replacement request opened.',
          );
          return respond(actor, outcome.request);
        }
        default:
          throw refusalError(outcome);
      }
    },
  };
}
