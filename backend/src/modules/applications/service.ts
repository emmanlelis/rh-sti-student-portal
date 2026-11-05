import {
  canTransition,
  computeApplicationReadiness,
  isEditable,
  type ApplicationReadiness,
  type ApplicationStatus,
  type ApplicationType,
  type MissingItemCode,
  type ReviewStatus,
  type UserRole,
} from '@rh-sti/shared';

import { AppError, ERROR_CODES, NotFoundError, conflict, forbidden } from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import type { DocumentMetadata } from '../documents/service.js';
import type { StatusHistoryRepository } from '../review/history.js';
import type { StudentRow } from '../students/repository.js';
import type { ApplicationsRepository, ApplicationRow } from './repository.js';
import type {
  ApplicationListQuery,
  CreateApplicationBody,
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
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
  readonly schoolEmail: string | null;
};

export type ApplicationView = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly status: ApplicationStatus;
  readonly type: ApplicationType;
  readonly submittedAt: Date | null;
  readonly createdAt: Date;
  /** Whether the student may still change it - the same rule the upload routes enforce. */
  readonly isEditable: boolean;
  readonly information: ApplicationInformation;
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
};

/** The current photo and signature, keyed the way the form and the review screen both read them. */
export type ApplicationDocuments = {
  readonly photo: DocumentMetadata | null;
  readonly signature: DocumentMetadata | null;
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
};

export type ApplicationsService = {
  createOrContinueDraft(actor: Actor, body: CreateApplicationBody): Promise<ApplicationView>;
  updateInformation(
    actor: Actor,
    applicationId: string,
    patch: UpdateApplicationBody,
  ): Promise<ApplicationView>;
  submit(actor: Actor, applicationId: string): Promise<ApplicationView>;
  detail(actor: Actor, applicationId: string): Promise<ApplicationDetailView>;
  list(actor: Actor, query: ApplicationListQuery): Promise<ApplicationListResult>;
};

const MISSING_ITEM_MESSAGES: Record<MissingItemCode, string> = {
  student_information: 'Complete the course, year level, address, contact number and email.',
  photograph: 'Upload your ID photograph.',
  signature: 'Upload or draw your signature.',
};

const MISSING_ITEM_FIELDS: Record<MissingItemCode, string> = {
  student_information: 'information',
  photograph: 'photo',
  signature: 'signature',
};

function fullNameOf(student: StudentRow): string {
  return [student.firstName, student.middleName, student.lastName]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join(' ');
}

export type ApplicationsServiceDependencies = {
  readonly repository: ApplicationsRepository;
  readonly documents: CurrentDocuments;
  readonly students: StudentLookup;
  readonly history: StatusHistoryRepository;
};

export function createApplicationsService(
  deps: ApplicationsServiceDependencies,
): ApplicationsService {
  const { repository, documents, students, history } = deps;

  async function ownedRowOrThrow(actor: Actor, applicationId: string): Promise<ApplicationRow> {
    const row = await repository.findById(applicationId);
    if (!row) throw new NotFoundError('Application');

    if (actor.role === 'admin') return row;
    if (actor.studentId !== row.studentId) {
      throw forbidden('You may only access your own application.');
    }
    return row;
  }

  async function viewFor(row: ApplicationRow): Promise<ApplicationView> {
    const [student, current] = await Promise.all([
      students.findById(row.studentId),
      documents.currentDocuments(row.id),
    ]);

    const photo = current.find((document) => document.documentType === 'photo') ?? null;
    const signature = current.find((document) => document.documentType === 'signature') ?? null;

    const information: ApplicationInformation = {
      fullName: row.fullName,
      studentNumber: student?.studentNumber ?? '',
      course: row.course,
      yearLevel: row.yearLevel,
      address: row.address,
      contactNumber: row.contactNumber,
      schoolEmail: row.schoolEmail,
    };

    return {
      id: row.id,
      applicationNumber: row.applicationNumber,
      status: row.status,
      type: row.type,
      submittedAt: row.submittedAt,
      createdAt: row.createdAt,
      isEditable: isEditable(row.status),
      information,
      documents: { photo, signature },
      review: {
        photo: row.photoReviewStatus,
        signature: row.signatureReviewStatus,
        info: row.infoReviewStatus,
        reason: row.decisionReason,
      },
      readiness: computeApplicationReadiness({
        hasStudentNumber: information.studentNumber.length > 0,
        hasFullName: information.fullName.length > 0,
        hasCourseAndYear: Boolean(information.course && information.yearLevel),
        hasAddress: Boolean(information.address),
        hasContactNumber: Boolean(information.contactNumber),
        hasSchoolEmail: Boolean(information.schoolEmail),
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

  return {
    async createOrContinueDraft(actor, body) {
      const studentId = requireStudent(actor);

      // Idempotent on purpose: a student who reloads the form gets the draft they were
      // working on instead of a pile of empty applications.
      const existing = await repository.findEditableByStudent(studentId);
      if (existing) {
        const hasValues = Object.values(body).some((value) => value !== undefined);
        if (!hasValues) return viewFor(existing);

        const patched = await repository.updateInformation(existing.id, body);
        if (!patched) {
          throw conflict('This application was just submitted. Reload to see its status.');
        }
        return viewFor(patched);
      }

      const student = await students.findById(studentId);
      if (!student) throw new NotFoundError('Student record');

      const created = await repository.create({
        studentId,
        fullName: fullNameOf(student),
        ...body,
      });

      return viewFor(created);
    },

    async updateInformation(actor, applicationId, patch) {
      const row = await ownedRowOrThrow(actor, applicationId);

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
      const row = await ownedRowOrThrow(actor, applicationId);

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

      const submitted = await repository.markSubmitted(row.id, {
        userId: actor.userId,
        role: actor.role,
      });
      if (!submitted) {
        // Someone else moved it between the check and the update. The guarded statement is
        // what makes that a clean 409 rather than a second submission timestamp.
        throw conflict('This application was just submitted. Reload to see its status.');
      }

      return viewFor(submitted);
    },

    async detail(actor, applicationId) {
      const row = await ownedRowOrThrow(actor, applicationId);
      const entries = await history.listFor(row.id);

      return {
        ...(await viewFor(row)),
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
  };
}
