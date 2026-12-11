import { randomUUID } from 'node:crypto';

import {
  isEditable,
  type ApplicationStatus,
  type DocumentType,
  type ReviewStatus,
} from '@rh-sti/shared';

import { logger } from '../../config/logger.js';
import {
  AppError,
  ERROR_CODES,
  NotFoundError,
  conflict,
  forbidden,
  unprocessable,
} from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import { documentStorageKey } from '../../services/storage/index.js';
import {
  StorageObjectMissingError,
  type StorageProvider,
} from '../../services/storage/provider.js';
import { isUniqueViolation } from '../users/repository.js';
import { validateAffidavit, validateImage, type ValidatedUpload } from './image-validation.js';
import type { DocumentRow, DocumentsRepository, ReplaceOutcome } from './repository.js';

/**
 * Submitting a photograph or a signature, and reading it back through an authorised
 * endpoint.
 *
 * Three rules shape this file. First, the bytes are never the client's to name: the stored
 * key is generated from the row's uuid and the MIME type comes from the header the bytes
 * actually carry. Second, an upload is only ever half-done on the way out - the file is
 * written first, and if the database then refuses, the file is deleted, so no object is
 * left on disk that no row describes. Third, the two questions a student may only have an
 * answer to while their application is still open - is this yours, is it still editable -
 * are asked twice: once here, unlocked, so a request that should have been refused is
 * refused without a transaction, and once inside the repository's transaction, where the
 * locked rows have the last word and nothing has been written yet. The first asking decides
 * which message the student reads; the second decides whether the row exists.
 *
 * There are two ways in, and they answer to different rules: {@link DocumentsService.upload}
 * is the student inside requirement 5's window, and {@link DocumentsService.uploadByOffice} is
 * the card desk, which works on an application precisely because it has left that window. What
 * the desk gives up is the window, not the checks: the same bytes, the same storage, the same
 * locked row, and a student id it has to prove matches the application rather than itself. Both
 * end in the same private {@link writeDocument}, so neither can acquire the other's exception by
 * accident.
 */

/** The slice of the applications module this service needs, declared here so no cycle exists. */
export type ApplicationLookup = {
  findById(applicationId: string): Promise<{
    readonly id: string;
    readonly studentId: string;
    readonly status: ApplicationStatus;
  } | null>;
};

export type UploadRequest = {
  readonly actor: Actor;
  readonly applicationId: string;
  readonly documentType: DocumentType;
  readonly bytes: Buffer;
};

/** The same upload, seen from the card desk: the operator names the student whose card is being made. */
export type OfficeUploadRequest = UploadRequest & {
  readonly studentId: string;
};

export type DocumentMetadata = {
  readonly id: string;
  readonly applicationId: string;
  readonly documentType: DocumentType;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly sha256: string;
  readonly version: number;
  readonly isCurrent: boolean;
  readonly reviewStatus: ReviewStatus;
  readonly createdAt: Date;
  /**
   * Authenticated API path, not a public URL: it requires a bearer token and passes the
   * same ownership check as this metadata call. The client never receives a filesystem
   * path or a storage key.
   */
  readonly contentPath: string;
};

export type DocumentContent = {
  readonly body: Buffer;
  readonly mimeType: string;
  /** Synthesised for Content-Disposition; the uploaded filename is deliberately not kept. */
  readonly fileName: string;
  readonly sha256: string;
};

export type DocumentsService = {
  upload(request: UploadRequest): Promise<DocumentMetadata>;
  /** The card desk's version of the same write: an administrator, a closed application, a named student. */
  uploadByOffice(request: OfficeUploadRequest): Promise<DocumentMetadata>;
  metadata(actor: Actor, documentId: string): Promise<DocumentMetadata>;
  content(actor: Actor, documentId: string): Promise<DocumentContent>;
  /** Every current document of an application - photo, signature and, on a replacement, the affidavit. */
  currentDocuments(applicationId: string): Promise<readonly DocumentMetadata[]>;
};

/**
 * The name a downloaded file is given, from the MIME the bytes were sniffed as.
 *
 * The uploaded filename is deliberately not kept anywhere, so this is the only place a download gets
 * a suffix - and it has to be right, because a browser that saves `affidavit-v1.jpg` over a PDF will
 * open it in a photo viewer and find nothing.
 */
function extensionOf(mimeType: string): 'jpg' | 'png' | 'pdf' {
  if (mimeType === 'application/pdf') return 'pdf';
  return mimeType === 'image/png' ? 'png' : 'jpg';
}

const TYPE_LABELS: Record<DocumentType, string> = {
  photo: 'The photograph',
  signature: 'The signature',
  other: 'The file',
  affidavit: 'The affidavit of loss',
};

/**
 * The sentence for a window that has closed, written once because it is said twice: from the
 * unlocked check in front of the transaction, and from the locked re-read inside it. A student who
 * is refused should not be able to tell which asking caught them, and a client that switches on
 * `code` gets the same generic CONFLICT either way.
 */
const NOT_EDITABLE_MESSAGE =
  'This application is no longer editable. Ask an administrator to send it back if something needs changing.';

export type DocumentsServiceDependencies = {
  readonly repository: DocumentsRepository;
  readonly applications: ApplicationLookup;
  readonly storage: StorageProvider;
};

export function createDocumentsService(deps: DocumentsServiceDependencies): DocumentsService {
  const { repository, applications, storage } = deps;

  /**
   * The compensating delete, run by every path that failed after the file was written.
   *
   * It swallows its own failure and logs the key, because the row never landed and the object is
   * therefore unreachable through the API: the orphan sweep is the backstop, and a student whose
   * upload was refused must not be shown a server error caused by the cleanup that was meant to
   * spare them one.
   */
  async function removeStoredFile(storageKey: string): Promise<void> {
    await storage.delete(storageKey).catch((cleanupError: unknown) => {
      logger.error(
        { storageKey, err: cleanupError },
        'Could not delete an orphaned upload after the row failed.',
      );
    });
  }

  /**
   * Requirement 17: a student sees their own files and nothing else. An administrator sees
   * every file, because the review queue is the whole point.
   */
  function assertCanAccess(actor: Actor, row: DocumentRow): void {
    if (actor.role === 'admin') return;
    if (actor.studentId !== row.studentId) {
      throw forbidden('You may only access your own uploaded files.');
    }
  }

  function toMetadata(row: DocumentRow): DocumentMetadata {
    return {
      id: row.id,
      applicationId: row.applicationId,
      documentType: row.documentType,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      widthPx: row.widthPx,
      heightPx: row.heightPx,
      sha256: row.sha256,
      version: row.version,
      isCurrent: row.isCurrent,
      reviewStatus: row.reviewStatus,
      createdAt: row.createdAt,
      contentPath: `/api/v1/documents/${row.id}/content`,
    };
  }

  async function rowOrThrow(documentId: string): Promise<DocumentRow> {
    const row = await repository.findById(documentId);
    if (!row) throw new NotFoundError('Document');
    return row;
  }

  /**
   * The write the two entry points share: validate the bytes, put them, then let the transaction have
   * the last word.
   *
   * Nothing in here asks who is calling, on purpose. The role, the ownership and the window are
   * decided by the two methods below and nowhere else, which is what keeps a card-desk upload from
   * quietly inheriting a student's editability rule - or a student from inheriting the desk's
   * exception to it.
   */
  async function writeDocument(input: {
    readonly studentId: string;
    readonly applicationId: string;
    readonly documentType: DocumentType;
    readonly bytes: Buffer;
    readonly uploadedBy: string;
    readonly byOffice: boolean;
  }): Promise<DocumentMetadata> {
    const label = TYPE_LABELS[input.documentType];
    // An affidavit is a page, and the page is allowed to arrive as the PDF a scanner or a word
    // processor wrote. Nothing else in this table is: a photograph or a signature that will be drawn
    // on a card is inspected as an image, and the same ceiling applies to both doors.
    const image: ValidatedUpload =
      input.documentType === 'affidavit'
        ? validateAffidavit(input.bytes, label)
        : validateImage(input.bytes, label);

    const documentId = randomUUID();
    const storageKey = documentStorageKey(documentId, image.extension);

    // File first, row second: a row that points at nothing is worse than a file that
    // nothing points at, because the first is read by a reviewer and the second is only
    // found by the sweep. Anything that fails after this line removes the file again.
    await storage.put(storageKey, input.bytes);

    let outcome: ReplaceOutcome;
    try {
      outcome = await repository.replaceCurrent({
        studentId: input.studentId,
        applicationId: input.applicationId,
        documentType: input.documentType,
        documentId,
        storageKey,
        image,
        uploadedBy: input.uploadedBy,
        byOffice: input.byOffice,
      });
    } catch (error) {
      await removeStoredFile(storageKey);

      if (isUniqueViolation(error, 'student_documents_one_current_per_application')) {
        throw conflict(
          `${label} was replaced by another upload just now. Reload the form and try again.`,
        );
      }
      throw error;
    }

    if (outcome.kind !== 'replaced') {
      // The locked rows refused what the unlocked reads above allowed, which is the race this
      // path used to lose: the status check below once ran outside the transaction, so an
      // application approved while a file was in flight could end up carrying a document no
      // reviewer had judged. The transaction wrote nothing, so the only thing left to undo is
      // the byte that got here first.
      await removeStoredFile(storageKey);

      throw outcome.kind === 'application_not_found'
        ? new NotFoundError('Application')
        : conflict(NOT_EDITABLE_MESSAGE);
    }

    const { document } = outcome;

    logger.info(
      {
        // The two entry points share the write but not the story the log tells: a photo the desk
        // swapped at a counter is not a photo a student uploaded from the form, and the audit reader
        // has to be able to tell them apart without guessing from the actor's role.
        action: input.byOffice ? 'document.upload_by_office' : 'document.upload',
        documentId: document.id,
        applicationId: input.applicationId,
        studentId: input.studentId,
        documentType: input.documentType,
        version: document.version,
        sizeBytes: document.sizeBytes,
        mimeType: document.mimeType,
      },
      'Document uploaded.',
    );

    return toMetadata(document);
  }

  return {
    async currentDocuments(applicationId) {
      const rows = await repository.listCurrent(applicationId);
      return rows.map(toMetadata);
    },

    async upload({ actor, applicationId, documentType, bytes }) {
      if (actor.role !== 'student' || !actor.studentId) {
        // An administrator who needs a student's picture changed does it through `uploadByOffice`,
        // which is a different answer to a different question: the desk is not inside the student's
        // editability window and does not need to be.
        throw forbidden('Only the student may upload their own photo and signature.');
      }

      const application = await applications.findById(applicationId);
      if (!application) throw new NotFoundError('Application');
      if (application.studentId !== actor.studentId) {
        throw forbidden('You may only upload to your own application.');
      }
      if (!isEditable(application.status)) {
        throw conflict(NOT_EDITABLE_MESSAGE);
      }

      return writeDocument({
        studentId: actor.studentId,
        applicationId,
        documentType,
        bytes,
        uploadedBy: actor.userId,
        byOffice: false,
      });
    },

    /**
     * The card desk replacing the photograph or the signature that is about to be printed.
     *
     * Three things differ from {@link upload}, and each of them is the point. The actor is an
     * administrator, so there is no own-application check to make - the operator is never the
     * student named in the path. The window is not the student's: an application reaches the print
     * queue *after* approval, which is exactly the status the student path refuses, so the refusal
     * is skipped here and the transaction is told why. And the student named by the request is
     * checked against the application rather than against the actor, because a mismatch is not a
     * rights problem but a wrong pair of ids on the screen - a picture attached to the wrong
     * record is the one outcome this screen cannot take back by reprinting.
     */
    async uploadByOffice({ actor, studentId, applicationId, documentType, bytes }) {
      if (actor.role !== 'admin') {
        throw forbidden('Only the office can replace another student’s photo or signature.');
      }

      const application = await applications.findById(applicationId);
      if (!application) throw new NotFoundError('Application');
      if (application.studentId !== studentId) {
        throw unprocessable('That application does not belong to the selected student.', [
          {
            path: 'applicationId',
            message: 'Choose the application that belongs to the student whose card is being made.',
          },
        ]);
      }

      return writeDocument({
        // The student the application row names, not the one the request named: the row written
        // below has to agree with the application it hangs off, and the lookup above already
        // proved the two are the same person.
        studentId: application.studentId,
        applicationId,
        documentType,
        bytes,
        uploadedBy: actor.userId,
        byOffice: true,
      });
    },

    async metadata(actor, documentId) {
      const row = await rowOrThrow(documentId);
      assertCanAccess(actor, row);
      return toMetadata(row);
    },

    async content(actor, documentId) {
      const row = await rowOrThrow(documentId);
      assertCanAccess(actor, row);

      let body: Buffer;
      try {
        body = await storage.get(row.storageKey);
      } catch (error) {
        if (error instanceof StorageObjectMissingError) {
          // A row with no bytes is a storage-volume problem, never a client problem, so it
          // is 500 and it is logged: the student cannot fix it by trying again.
          logger.error({ documentId, err: error }, 'Stored document bytes are missing.');
          throw new AppError({
            status: 500,
            code: ERROR_CODES.internal,
            message: 'Stored document could not be read.',
          });
        }
        throw error;
      }

      const extension = extensionOf(row.mimeType);
      return {
        body,
        mimeType: row.mimeType,
        fileName: `${row.documentType}-v${row.version}.${extension}`,
        sha256: row.sha256,
      };
    },
  };
}

/** Exposed for the route, which turns a missing `file` part into the same 422 shape. */
export function noFileSuppliedError(): AppError {
  return unprocessable('No file was uploaded.', [
    { path: 'file', message: 'Choose an image file to upload.' },
  ]);
}
