import type { Knex } from 'knex';
import type { DocumentType, ReviewStatus } from '@rh-sti/shared';

import type { ValidatedImage } from './image-validation.js';

/**
 * Data access for uploaded photographs and signatures.
 *
 * Rows carry metadata and the provider-relative `storage_key` only - the bytes live behind
 * the StorageProvider (requirement 20: metadata in PostgreSQL, not the image). Replacement
 * is versioned here rather than by overwriting, because requirement 5 allows a student to
 * swap a photo before approval while the reviewer's history must still show what was
 * rejected.
 */

export type DocumentRow = {
  readonly id: string;
  readonly studentId: string;
  readonly applicationId: string;
  readonly documentType: DocumentType;
  readonly storageKey: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly reviewStatus: ReviewStatus;
  readonly version: number;
  readonly isCurrent: boolean;
  readonly replacedAt: Date | null;
  readonly createdBy: string | null;
  readonly createdAt: Date;
};

export type NewDocumentInput = {
  readonly studentId: string;
  readonly applicationId: string;
  readonly documentType: DocumentType;
  readonly documentId: string;
  readonly storageKey: string;
  readonly image: ValidatedImage;
  readonly uploadedBy: string;
};

export interface DocumentsRepository {
  findById(documentId: string): Promise<DocumentRow | null>;
  findCurrent(applicationId: string, documentType: DocumentType): Promise<DocumentRow | null>;
  /** The rows a reviewer sees: the current photo and the current signature, if they exist. */
  listCurrent(applicationId: string): Promise<readonly DocumentRow[]>;
  /**
   * Supersede the current row (if any) and insert the replacement as the new current row,
   * in one transaction. The previous row is locked first so two simultaneous uploads of
   * the same type serialise instead of both believing they are version 2.
   */
  replaceCurrent(input: NewDocumentInput): Promise<{
    readonly document: DocumentRow;
    readonly superseded: DocumentRow | null;
  }>;
}

type DocumentDbRow = {
  id: string;
  student_id: string;
  application_id: string;
  document_type: string;
  storage_key: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  width_px: number;
  height_px: number;
  review_status: string;
  version: number;
  is_current: boolean;
  replaced_at: Date | null;
  created_by: string | null;
  created_at: Date;
};

function toDocument(row: DocumentDbRow): DocumentRow {
  return {
    id: row.id,
    studentId: row.student_id,
    applicationId: row.application_id,
    documentType: row.document_type as DocumentType,
    storageKey: row.storage_key,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    widthPx: row.width_px,
    heightPx: row.height_px,
    reviewStatus: row.review_status as ReviewStatus,
    version: row.version,
    isCurrent: row.is_current,
    replacedAt: row.replaced_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export function createDocumentsRepository(db: Knex): DocumentsRepository {
  const documents = () => db('student_documents');

  return {
    async findById(documentId) {
      const row = await documents().where({ id: documentId }).first<DocumentDbRow>();
      return row ? toDocument(row) : null;
    },

    async findCurrent(applicationId, documentType) {
      const row = await documents()
        .where({ application_id: applicationId, document_type: documentType, is_current: true })
        .first<DocumentDbRow>();
      return row ? toDocument(row) : null;
    },

    async listCurrent(applicationId) {
      const rows = await documents()
        .where({ application_id: applicationId, is_current: true })
        .orderBy('document_type')
        .select('*');
      return (rows as DocumentDbRow[]).map(toDocument);
    },

    async replaceCurrent(input) {
      return db.transaction(async (trx) => {
        const previous = await trx('student_documents')
          .where({
            application_id: input.applicationId,
            document_type: input.documentType,
            is_current: true,
          })
          .forUpdate()
          .first<DocumentDbRow>();

        if (previous) {
          await trx('student_documents')
            .update({ is_current: false, replaced_at: trx.fn.now() })
            .where({ id: previous.id });
        }

        const inserted = await trx('student_documents')
          .insert({
            id: input.documentId,
            student_id: input.studentId,
            application_id: input.applicationId,
            document_type: input.documentType,
            storage_key: input.storageKey,
            mime_type: input.image.mimeType,
            size_bytes: input.image.sizeBytes,
            sha256: input.image.sha256,
            width_px: input.image.width,
            height_px: input.image.height,
            review_status: 'pending',
            version: (previous?.version ?? 0) + 1,
            is_current: true,
            created_by: input.uploadedBy,
          })
          .returning('*')
          .then((result) => (Array.isArray(result) ? result[0] : result) as DocumentDbRow);

        return {
          document: toDocument(inserted),
          superseded: previous ? toDocument(previous) : null,
        };
      });
    },
  };
}
