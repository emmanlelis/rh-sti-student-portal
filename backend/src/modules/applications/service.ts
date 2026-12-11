import {
  canTransition,
  computeApplicationReadiness,
  isEditable,
  type ApplicationReadiness,
  type ApplicationSource,
  type ApplicationStatus,
  type ApplicationType,
  type EmergencyContact,
  type MissingItemCode,
  type ReviewStatus,
  type StudentAccountStatus,
  type UserRole,
} from '@rh-sti/shared';

import { logger } from '../../config/logger.js';
import { AppError, ERROR_CODES, NotFoundError, conflict, forbidden } from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import type { StorageProvider } from '../../services/storage/provider.js';
import type { DocumentMetadata } from '../documents/service.js';
import type { StatusHistoryRepository } from '../review/history.js';
import type { NewStudentInput, RosterClaimResult, StudentRow } from '../students/repository.js';
import type { ApplicationRow, ApplicationsRepository, DeletedRequestRow } from './repository.js';
import type {
  ApplicationListQuery,
  CreateApplicationBody,
  OfficeApplicationBody,
  UpdateApplicationBody,
} from './schemas.js';

/**
 * The application lifecycle a student can drive themselves: start a draft, fill in what
 * the roster is missing, attach a photo and a signature, and submit.
 *
 * Two things are decided here and nowhere else. The snapshot (name and student number come
 * from the verified `students` row, never from the form) is what printing will render, and
 * the readiness gate (requirement 5: missing photo, signature or information must be
 * identified before the application may proceed) runs through the shared
 * `computeApplicationReadiness`, so the API and the form cannot disagree about what is
 * still outstanding.
 */

export type ApplicationInformation = {
  readonly fullName: string;
  readonly studentNumber: string;
  readonly grade: string | null;
  readonly section: string | null;
  readonly track: string | null;
  readonly cluster: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
};

export type ApplicationView = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly status: ApplicationStatus;
  readonly type: ApplicationType;
  /**
   * Whose request this is, on the wire so the office screen can act on it.
   *
   * The student routes never needed it - their scope already answers whose applications they see -
   * but the counter form has to reach the document routes, which are keyed by student, and the
   * reviewer's detail screen has long shown the number without naming the row it came from.
   */
  readonly studentId: string;
  /**
   * Who filed it: the student through the portal, or an administrator at the counter.
   *
   * The two verified-account gates read this and stand down for `office`, and submit reads it to
   * decide where the request lands - the counter's own is approved as it is sent, so it goes to the
   * print desk instead of the queue. The review queue tags the rows that do arrive so the office
   * knows which requests have no account behind them.
   */
  readonly source: ApplicationSource;
  readonly submittedAt: Date | null;
  readonly createdAt: Date;
  /** Whether the student may still change it - the same rule the upload routes enforce. */
  readonly isEditable: boolean;
  readonly information: ApplicationInformation;
  /**
   * Who to call about this student, as their account answers right now.
   *
   * Deliberately outside `information`, which is the snapshot the card was cut from: the contact is
   * not copied onto the application, so this is the account's live value and not what was true when
   * the student pressed Submit. A reviewer comparing the two is comparing a decision to a phone
   * number, and only the second of them is meant to be current. Null for an account that has never
   * supplied one.
   */
  readonly emergencyContact: EmergencyContact;
  readonly documents: ApplicationDocuments;
  readonly readiness: ApplicationReadiness;
  readonly review: ReviewSummary;
};

/**
 * What an administrator has said about this application (requirements sections 5 and 7).
 *
 * `reason` is the latest remark, surfaced separately from the timeline because it is the one
 * thing a student who was sent back has to act on; the timeline gives it in context.
 */
export type ReviewSummary = {
  readonly photo: ReviewStatus;
  readonly signature: ReviewStatus;
  readonly info: ReviewStatus;
  readonly reason: string | null;
};

/**
 * One recorded transition, as the API returns it.
 *
 * The administrator's user id is deliberately absent, here and on the review queue: a student
 * is entitled to know that an administrator decided and what they said, and an operator id
 * adds nothing to that while putting a second identifier on the wire. The id is not hidden
 * from the system - it is `application_status_history.changed_by`, which is where requirement
 * 17's audit record lives and which no read surface of this phase puts on the wire.
 */
export type ApplicationHistoryEntry = {
  readonly id: string;
  readonly fromStatus: ApplicationStatus;
  readonly toStatus: ApplicationStatus;
  readonly changedByRole: UserRole;
  readonly reason: string | null;
  readonly occurredAt: Date;
};

/** The detail response: the application, plus the timeline that produced its status. */
export type ApplicationDetailView = ApplicationView & {
  readonly history: readonly ApplicationHistoryEntry[];
  /**
   * The account behind the applicant, as it reads now.
   *
   * Detail-only, and deliberately not on `information`: the name on the application is the snapshot
   * the card is cut from, while the reviewer's check mark is about the person standing behind it
   * today - the same live/not-copied rule the emergency contact follows.
   */
  readonly accountStatus: StudentAccountStatus | null;
};

/**
 * The current photo and signature, keyed the way the form and the review screen both read them.
 *
 * `affidavit` is the third because it is the third thing a student may file on an application, and
 * the only one that arrives on a replacement: the office decides that request from the same screen
 * it decides the application from, so a sworn statement nobody can open is a sworn statement nobody
 * read. It is `null` on every application that never asked for one.
 */
export type ApplicationDocuments = {
  readonly photo: DocumentMetadata | null;
  readonly signature: DocumentMetadata | null;
  readonly affidavit: DocumentMetadata | null;
};

export type ApplicationListResult = {
  readonly items: readonly ApplicationView[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/** What the applications module needs from the documents module. */
export type CurrentDocuments = {
  currentDocuments(applicationId: string): Promise<readonly DocumentMetadata[]>;
};

/** What the applications module needs from the students module. */
export type StudentLookup = {
  findById(studentId: string): Promise<StudentRow | null>;
  /**
   * The counter's claim on the roster: reuse the row this number already has, or create it.
   *
   * The same reuse-or-create registration performs, with the same reason - a student who walks in
   * today and signs up next month should find one record, not two. Null-ish outcomes are answers,
   * not exceptions: `withdrawn` means the number belongs to a record the office took off the roster.
   */
  ensureForOffice(input: NewStudentInput): Promise<RosterClaimResult>;
};

export type ApplicationsService = {
  createOrContinueDraft(actor: Actor, body: CreateApplicationBody): Promise<ApplicationView>;
  /**
   * The first move of a walk-in request: claim the roster row and open a draft stamped `office`.
   *
   * Deliberately not a generalised create. The information, the photo and the signature arrive
   * afterwards through the routes that already exist (`PATCH /applications/:id`, the document
   * uploads, the emergency-contact patch), which is what lets the office's request follow the same
   * path as a portal one instead of paralleling it.
   */
  fileForWalkIn(actor: Actor, body: OfficeApplicationBody): Promise<ApplicationView>;
  updateInformation(
    actor: Actor,
    applicationId: string,
    patch: UpdateApplicationBody,
  ): Promise<ApplicationView>;
  submit(actor: Actor, applicationId: string): Promise<ApplicationView>;
  detail(actor: Actor, applicationId: string): Promise<ApplicationDetailView>;
  list(actor: Actor, query: ApplicationListQuery): Promise<ApplicationListResult>;

  /**
   * The office's three ways of getting rid of a request, and the folder that holds the first one.
   *
   * `remove` and `restore` move one column; `purge` removes rows. They are separated by a screen and
   * by a confirm dialog in the interface, and the API keeps them that far apart: nothing can reach
   * `purge` without the request having been deleted first, which is what makes the destruction
   * deliberate rather than a double click.
   */
  remove(actor: Actor, applicationId: string): Promise<DeletionView>;
  restore(actor: Actor, applicationId: string): Promise<DeletionView>;
  listDeleted(actor: Actor, query: DeletedListQuery): Promise<DeletedListResult>;
  purge(actor: Actor, applicationId: string): Promise<PurgeView>;
};

/** What a delete or a restore answers: which request, and where it is now. */
export type DeletionView = {
  readonly applicationId: string;
  readonly state: 'deleted' | 'restored';
};

/** One row of Recently Deleted, on the wire. */
export type DeletedRequestView = DeletedRequestRow;

export type DeletedListQuery = {
  readonly page: number;
  readonly perPage: number;
};

export type DeletedListResult = {
  readonly items: readonly DeletedRequestView[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

export type PurgeView = {
  readonly purged: true;
  readonly applicationNumber: string;
  /** Whether the erase also removed an issued card, which the confirmation sentence says. */
  readonly cardErased: boolean;
};

const MISSING_ITEM_MESSAGES: Record<MissingItemCode, string> = {
  student_information: 'Grade, section, track, cluster, address and contact number.',
  photograph: 'Upload your ID photograph.',
  signature: 'Add your signature on the pad.',
};

const MISSING_ITEM_FIELDS: Record<MissingItemCode, string> = {
  student_information: 'information',
  photograph: 'photo',
  signature: 'signature',
};

/**
 * The refusal a student gets when their account is not one an administrator has accepted yet.
 *
 * One code for both verdicts, because the client's reaction is identical - the Submit button is not
 * for you yet - and the sentences differ, because what the student does next is not the same: one
 * waits, the other has been told no. `VERIFICATION_PENDING` has been in the vocabulary since Phase 1
 * with nothing throwing it; this is the rule it was named for.
 */
function refuseUnverified(accountStatus: StudentAccountStatus | null): void {
  if (accountStatus === 'verified') return;

  throw new AppError({
    status: 403,
    code: ERROR_CODES.verificationPending,
    message:
      accountStatus === 'rejected'
        ? 'Your account was not accepted, so you cannot submit an application.'
        : 'An administrator still needs to verify your account before you can submit.',
  });
}

function isNotEmptyPatch(body: CreateApplicationBody): boolean {
  return Object.values(body).some((value) => value !== undefined);
}

export type ApplicationsServiceDependencies = {
  readonly repository: ApplicationsRepository;
  readonly documents: CurrentDocuments;
  readonly students: StudentLookup;
  readonly history: StatusHistoryRepository;
  /** Only the purge path touches this, and only to remove bytes whose rows are already gone. */
  readonly storage: StorageProvider;
};

export function createApplicationsService(
  deps: ApplicationsServiceDependencies,
): ApplicationsService {
  const { repository, documents, students, history, storage } = deps;

  async function ownedRowOrThrow(actor: Actor, applicationId: string): Promise<ApplicationRow> {
    const row = await repository.findById(applicationId);
    if (!row) throw new NotFoundError('Application');

    if (actor.role === 'admin') return row;
    if (actor.studentId !== row.studentId) {
      throw forbidden('You may only access your own application.');
    }
    return row;
  }

  /**
   * The one fact both verified-account gates are built from.
   *
   * Each half carries weight on its own, and neither is enough alone. The stamp is not: a student
   * who later registers with the number the office typed in finds that draft in their own scope,
   * and a request its applicant is speaking for has to answer for its account. The role is not
   * either: an administrator who reviews paperwork, deletes it or prints from it is not filing it.
   */
  function filedAtCounter(row: ApplicationRow, actor: Actor): boolean {
    return row.source === 'office' && actor.role === 'admin';
  }

  /**
   * The row, when this actor may write it.
   *
   * Narrower than {@link ownedRowOrThrow} on purpose. Reading is wide because an administrator
   * reviews every request; writing is not, because the office's door opens onto the paperwork it
   * took at the counter and nothing else. A student reaches their own row through the ownership
   * check the read already applied.
   */
  async function writableRowOrThrow(actor: Actor, applicationId: string): Promise<ApplicationRow> {
    const row = await ownedRowOrThrow(actor, applicationId);
    if (actor.role === 'student' || filedAtCounter(row, actor)) return row;

    throw forbidden(
      'That application belongs to the student. Only one filed at the counter can be edited here.',
    );
  }

  async function viewFor(row: ApplicationRow): Promise<ApplicationView> {
    const [student, current] = await Promise.all([
      students.findById(row.studentId),
      documents.currentDocuments(row.id),
    ]);

    const photo = current.find((document) => document.documentType === 'photo') ?? null;
    const signature = current.find((document) => document.documentType === 'signature') ?? null;
    const affidavit = current.find((document) => document.documentType === 'affidavit') ?? null;

    const information: ApplicationInformation = {
      fullName: row.fullName,
      studentNumber: student?.studentNumber ?? '',
      grade: row.grade,
      section: row.section,
      track: row.track,
      cluster: row.cluster,
      address: row.address,
      contactNumber: row.contactNumber,
    };

    return {
      id: row.id,
      applicationNumber: row.applicationNumber,
      status: row.status,
      type: row.type,
      studentId: row.studentId,
      source: row.source,
      submittedAt: row.submittedAt,
      createdAt: row.createdAt,
      isEditable: isEditable(row.status),
      information,
      emergencyContact: student?.emergencyContact ?? null,
      documents: { photo, signature, affidavit },
      review: {
        photo: row.photoReviewStatus,
        signature: row.signatureReviewStatus,
        info: row.infoReviewStatus,
        reason: row.decisionReason,
      },
      readiness: computeApplicationReadiness({
        hasStudentNumber: information.studentNumber.length > 0,
        hasFullName: information.fullName.length > 0,
        hasProgramme: Boolean(
          information.grade && information.section && information.track && information.cluster,
        ),
        hasAddress: Boolean(information.address),
        hasContactNumber: Boolean(information.contactNumber),
        hasPhotograph: photo !== null,
        hasSignature: signature !== null,
      }),
    };
  }

  function requireStudent(actor: Actor): string {
    if (actor.role !== 'student' || !actor.studentId) {
      throw forbidden('Only a student can start their own application.');
    }
    return actor.studentId;
  }

  /**
   * The office, or nothing.
   *
   * Two writes in this module concern somebody else's paperwork: putting a request in Recently
   * Deleted and filing one at the counter. The route's `requireRole('admin')` is what normally
   * guarantees the answer, and this check sits behind it anyway because the consequence of the two
   * paths disagreeing is a student deleting - or an outsider forging - paperwork the workflow
   * downstream treats as an administrator's decision.
   */
  function requireAdmin(actor: Actor, action: string): Actor {
    if (actor.role !== 'admin') {
      throw forbidden(`Only an administrator can ${action}.`);
    }
    return actor;
  }

  return {
    async createOrContinueDraft(actor, body) {
      const studentId = requireStudent(actor);

      // Idempotent on purpose, and now atomic on purpose too: a student who reloads the form gets
      // the draft they were working on instead of a pile of empty applications, and two tabs that
      // post at the same moment get one draft between them rather than two. Both halves are the
      // repository's transaction - the lock on the student row, the guard re-read behind it, and
      // whichever of the two writes follows - because no part of that decision can be made from an
      // unlocked read and still hold.
      const outcome = await repository.createOrContinueDraft({
        studentId,
        source: 'student',
        // The reopen: a form that sent nothing to correct has its draft read back, not written to.
        patch: isNotEmptyPatch(body) ? body : null,
      });

      switch (outcome.kind) {
        case 'created':
        case 'continued':
          return viewFor(outcome.application);
        case 'editable_lost':
          // The draft this request meant to continue stopped being a draft while it waited - a
          // submission or a decision, which move a status from the application row alone.
          throw conflict('This application was just submitted. Reload to see its status.');
        case 'student_not_found':
          throw new NotFoundError('Student record');
      }
    },

    /**
     * The counter's first move: claim the roster row, then open a draft stamped as the office's own.
     *
     * The draft is the student route's transaction with a different stamp, which is exactly why the
     * rest of the journey needs no new code - the information, the photo and the signature all
     * arrive through the routes that already serve a student sitting at home.
     *
     * The patch is null because none of these four boxes is application information. The name and
     * the number reach the request through the snapshot the draft takes from the roster row, and the
     * programme, address and contact come on the `PATCH /applications/:id` that follows.
     */
    async fileForWalkIn(actor, body) {
      requireAdmin(actor, 'file an application at the counter');

      const claim: NewStudentInput = {
        studentNumber: body.studentNumber,
        firstName: body.firstName,
        middleName: body.middleName ?? null,
        lastName: body.lastName,
      };
      const result = await students.ensureForOffice(claim);
      if (result.kind === 'withdrawn') {
        // Not a race and not a typo to correct in place: the number is spoken for by a record the
        // office deliberately took off the roster, and re-filing paperwork over it is a decision
        // somebody has to make about that student, not about this request.
        throw conflict(
          `Student number ${body.studentNumber} belongs to a record that was removed from the roster. Restore or re-register that student first.`,
          ERROR_CODES.studentNumberInUse,
        );
      }

      const outcome = await repository.createOrContinueDraft({
        studentId: result.student.id,
        source: 'office',
        patch: null,
      });

      switch (outcome.kind) {
        case 'created':
        case 'continued':
          // The reopened draft is the office's own - the same administrator at the same counter,
          // asking for the request they already started. Read `writableRowOrThrow` for why a
          // portal draft is not that row.
          if (outcome.application.source === 'office' || outcome.kind === 'created') {
            return viewFor(outcome.application);
          }
          // The invariant that one student holds at most one editable request is not keyed on who
          // filed it, so the office is pointed at the draft it found rather than given a second one
          // to leave dangling. Nothing was written to answer this.
          throw conflict(
            `${body.studentNumber} already has an unfinished application in the student portal. Open that request instead of filing a new one.`,
          );
        case 'editable_lost':
          throw conflict(
            'This student has an application that was just submitted. Reload to see its status.',
          );
        case 'student_not_found':
          // Unreachable on the path that just wrote the roster row, and named anyway because the
          // alternative is a switch that silently loses an answer.
          throw new NotFoundError('Student record');
      }
    },

    async updateInformation(actor, applicationId, patch) {
      const row = await writableRowOrThrow(actor, applicationId);

      if (!isEditable(row.status)) {
        throw new AppError({
          status: 409,
          code: ERROR_CODES.applicationNotEditable,
          message: 'This application can no longer be changed.',
        });
      }

      const updated = await repository.updateInformation(row.id, patch);
      if (!updated) throw conflict('This application can no longer be changed.');
      return viewFor(updated);
    },

    async submit(actor, applicationId) {
      const row = await writableRowOrThrow(actor, applicationId);

      // Asked before anything about the application, because it is the one refusal editing cannot
      // fix: pointing a student at a missing photograph, when the photograph would not be enough to
      // get the form accepted either, sends them to the wrong desk.
      //
      // The counter's own request skips it, because the question has no answer to wait for - there
      // is no account behind a walk-in, and the owner's ruling is that the office's word is what
      // stands in for it. `markSubmitted` re-asks the same conditional question under a lock.
      //
      // That locked write decides a second thing from the same pair of facts, on the advisor's ruling
      // of 2026-11-26: a request the office typed for itself is approved as it is sent, so nobody
      // waits for a verdict in the review queue and the print desk is the next screen that sees it.
      // Nothing here has to say so - the view is built from the row the transaction wrote.
      if (!filedAtCounter(row, actor)) {
        refuseUnverified(await repository.accountStatusOf(row.studentId));
      }

      if (!canTransition(row.status, 'submitted')) {
        throw new AppError({
          status: 409,
          code: ERROR_CODES.applicationNotEditable,
          message:
            row.status === 'submitted'
              ? 'This application has already been submitted.'
              : 'This application can no longer be submitted.',
        });
      }

      const view = await viewFor(row);
      if (!view.readiness.canSubmit) {
        // Its own code, because the form has to do something specific with it: jump to the
        // missing tab rather than show a generic "check your input" banner.
        throw new AppError({
          status: 422,
          code: ERROR_CODES.documentRequired,
          message: 'The application is not complete yet.',
          details: view.readiness.missing.map((code) => ({
            path: MISSING_ITEM_FIELDS[code],
            message: MISSING_ITEM_MESSAGES[code],
          })),
        });
      }

      const outcome = await repository.markSubmitted(row.id, {
        userId: actor.userId,
        role: actor.role,
      });
      if (outcome.kind === 'account_not_verified') {
        // The verdict moved underneath the read above - an administrator decided while this
        // request was in flight. The transaction is what refuses here; the read only ordered
        // the messages.
        refuseUnverified(outcome.accountStatus);
      }
      if (outcome.kind !== 'submitted') {
        // Someone else moved it between the check and the update. The guarded statement is
        // what makes that a clean 409 rather than a second submission timestamp.
        throw conflict('This application was just submitted. Reload to see its status.');
      }

      return viewFor(outcome.application);
    },

    async detail(actor, applicationId) {
      const row = await ownedRowOrThrow(actor, applicationId);
      const [entries, accountStatus] = await Promise.all([
        history.listFor(row.id),
        repository.accountStatusOf(row.studentId),
      ]);

      return {
        ...(await viewFor(row)),
        accountStatus,
        // The administrator's user id is dropped here; see ApplicationHistoryEntry.
        history: entries.map((entry) => ({
          id: entry.id,
          fromStatus: entry.fromStatus,
          toStatus: entry.toStatus,
          changedByRole: entry.changedByRole,
          reason: entry.reason,
          occurredAt: entry.occurredAt,
        })),
      };
    },

    async list(actor, query) {
      const studentId = actor.role === 'admin' ? query.studentId : requireStudent(actor);
      const offset = (query.page - 1) * query.perPage;

      const { items, total } = await repository.list({
        ...(studentId ? { studentId } : {}),
        limit: query.perPage,
        offset,
      });

      return {
        items: await Promise.all(items.map(viewFor)),
        page: query.page,
        perPage: query.perPage,
        total,
        totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
      };
    },

    async remove(actor, applicationId) {
      const admin = requireAdmin(actor, 'delete a request');
      const outcome = await repository.markDeletion(applicationId, admin.userId);

      switch (outcome) {
        case 'deleted':
          return { applicationId, state: 'deleted' };
        case 'already_deleted':
          throw conflict('This request is already in Recently Deleted.');
        case 'missing':
          throw new NotFoundError('Application');
        case 'restored':
        case 'not_deleted':
          // Unreachable from `markDeletion`, and written out because the compiler is the only
          // reviewer of a switch on an outcome enum: a new answer from the repository has to be
          // explained here rather than fall through to a success the row did not earn.
          throw conflict('This request is not in Recently Deleted.');
      }
    },

    async restore(actor, applicationId) {
      // Nothing is attributed: the mark and its operator clear together, so a restore is the one
      // action in this folder that leaves no name on the row.
      requireAdmin(actor, 'restore a deleted request');
      const outcome = await repository.markRestoration(applicationId);

      switch (outcome) {
        case 'restored':
          return { applicationId, state: 'restored' };
        case 'not_deleted':
          throw conflict('This request is not deleted, so there is nothing to restore.');
        case 'missing':
          throw new NotFoundError('Application');
        case 'deleted':
        case 'already_deleted':
          throw conflict('This request is already in Recently Deleted.');
      }
    },

    async listDeleted(actor, query) {
      requireAdmin(actor, 'open Recently Deleted');
      const offset = (query.page - 1) * query.perPage;
      const { items, total } = await repository.listDeleted({ limit: query.perPage, offset });

      return {
        items,
        page: query.page,
        perPage: query.perPage,
        total,
        totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
      };
    },

    async purge(actor, applicationId) {
      requireAdmin(actor, 'purge a request');
      const outcome = await repository.purge(applicationId);

      switch (outcome.kind) {
        case 'purged':
          // After the commit, because a file is not a row: the bytes have no transaction to roll
          // back into. A key that cannot be removed is logged and left for the orphan sweep, which
          // reads `student_documents` - and the rows these keys belong to are already gone, so the
          // sweep will not find them either. What must not happen is the reverse: a refused purge
          // whose photograph the student can no longer see.
          for (const key of outcome.storageKeys) {
            await storage.delete(key).catch((cleanupError: unknown) => {
              logger.error(
                { storageKey: key, err: cleanupError },
                'Purged a request but could not remove one of its stored files.',
              );
            });
          }
          return {
            purged: true,
            applicationNumber: outcome.applicationNumber,
            cardErased: outcome.cardErased,
          };
        case 'missing':
          throw new NotFoundError('Application');
        case 'not_deleted':
          throw conflict(
            'Delete this request first. Purging is only offered for a request in Recently Deleted.',
          );
        case 'has_successor':
          throw new AppError({
            status: 409,
            code: ERROR_CODES.requestHasSuccessor,
            message:
              'The card from this request was itself replaced, so the earlier card stays on file. Delete the request that carries the newer card first.',
          });
        case 'has_open_replacement':
          throw new AppError({
            status: 409,
            code: ERROR_CODES.requestHasOpenReplacement,
            message:
              'A replacement request on this one is still open, so it stays on file while the request is being worked. Reject or withdraw the replacement first.',
          });
      }
    },
  };
}
