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
import { validateImage } from './image-validation.js';
import type { DocumentRow, DocumentsRepository } from './repository.js';

/**
 * Submitting a photograph or a signature, and reading it back through an authorised
 * endpoint.
 *
 * Two rules shape this file. First, the bytes are never the client's to name: the stored
 * key is generated from the row's uuid and the MIME type comes from the header the bytes
 * actually carry. Second, an upload is only ever half-done on the way out - the file is
 * written first, and if the database then refuses, the file is deleted, so no object is
 * left on disk that no row describes.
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
  metadata(actor: Actor, documentId: string): Promise<DocumentMetadata>;
  content(actor: Actor, documentId: string): Promise<DocumentContent>;
  /** The current photo and signature for an application, for the readiness gate and detail view. */
  currentDocuments(applicationId: string): Promise<readonly DocumentMetadata[]>;
};

const TYPE_LABELS: Record<DocumentType, string> = {
  photo: 'The photograph',
  signature: 'The signature',
  other: 'The file',
};

export type DocumentsServiceDependencies = {
  readonly repository: DocumentsRepository;
  readonly applications: ApplicationLookup;
  readonly storage: StorageProvider;
};

export function createDocumentsService(deps: DocumentsServiceDependencies): DocumentsService {
  const { repository, applications, storage } = deps;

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

  return {
    async currentDocuments(applicationId) {
      const rows = await repository.listCurrent(applicationId);
      return rows.map(toMetadata);
    },

    async upload({ actor, applicationId, documentType, bytes }) {
      if (actor.role !== 'student' || !actor.studentId) {
        // Capturing a photo at a counter is an administrator action, but it arrives with
        // the record-management screens; until then nobody uploads for someone else.
        throw forbidden('Only the student may upload their own photo and signature.');
      }

      const application = await applications.findById(applicationId);
      if (!application) throw new NotFoundError('Application');
      if (application.studentId !== actor.studentId) {
        throw forbidden('You may only upload to your own application.');
      }
      if (!isEditable(application.status)) {
        throw conflict(
          'This application is no longer editable. Ask an administrator to send it back if something needs changing.',
        );
      }

      const label = TYPE_LABELS[documentType];
      const image = validateImage(bytes, label);

      const documentId = randomUUID();
      const storageKey = documentStorageKey(documentId, image.extension);

      // File first, row second: a row that points at nothing is worse than a file that
      // nothing points at, because the first is read by a reviewer and the second is only
      // found by the sweep. Anything that fails after this line removes the file again.
      await storage.put(storageKey, bytes);

      try {
        const { document } = await repository.replaceCurrent({
          studentId: actor.studentId,
          applicationId,
          documentType,
          documentId,
          storageKey,
          image,
          uploadedBy: actor.userId,
        });

        logger.info(
          {
            action: 'document.upload',
            documentId: document.id,
            applicationId,
            studentId: actor.studentId,
            documentType,
            version: document.version,
            sizeBytes: document.sizeBytes,
            mimeType: document.mimeType,
          },
          'Document uploaded.',
        );

        return toMetadata(document);
      } catch (error) {
        await storage.delete(storageKey).catch((cleanupError: unknown) => {
          // The row never landed, so this file is unreachable through the API. Logged with
          // its key so an operator can remove it; the sweep finds it otherwise.
          logger.error(
            { storageKey, err: cleanupError },
            'Could not delete an orphaned upload after the row failed.',
          );
        });

        if (isUniqueViolation(error, 'student_documents_one_current_per_application')) {
          throw conflict(
            `${label} was replaced by another upload just now. Reload the form and try again.`,
          );
        }
        throw error;
      }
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

      const extension = row.mimeType === 'image/png' ? 'png' : 'jpg';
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
