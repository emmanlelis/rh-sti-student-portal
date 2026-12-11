import type { Knex } from 'knex';
import {
  isEditable,
  type ApplicationStatus,
  type DocumentType,
  type ReviewStatus,
} from '@rh-sti/shared';

import type { ValidatedUpload } from './image-validation.js';

/**
 * Data access for uploaded photographs and signatures.
 *
 * Rows carry metadata and the provider-relative `storage_key` only - the bytes live behind
 * the StorageProvider (requirement 20: metadata in PostgreSQL, not the image). Replacement
 * is versioned here rather than by overwriting, because requirement 5 allows a student to
 * swap a photo before approval while the reviewer's history must still show what was
 * rejected.
 *
 * {@link DocumentsRepository.replaceCurrent} is the one write, and it is a transaction that
 * acquires in the order the phase plan fixed - `students` -> `id_applications` ->
 * `student_documents` - which is the same order the draft writer and Stage A use. The order is what
 * makes the editability question answerable at all: an upload used to be refused or allowed by a
 * status read outside this transaction, so a student whose application was approved while their
 * file was in flight could hand the reviewer a document nobody had judged. Here the status is read
 * from the locked application row, and nothing is written to `student_documents` until that read
 * says the window is still open.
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
  readonly image: ValidatedUpload;
  readonly uploadedBy: string;
  /**
   * Whose window this write is inside.
   *
   * `false` is the student exercising requirement 5 - swap the photo while the application is still
   * open, and never after somebody has judged it. `true` is the card desk fixing the picture on a
   * card it is about to print, an application that is by definition already past that window. The
   * difference is decided here, from the locked status, rather than by a caller that read the
   * status a transaction ago: an office write is the one upload that is supposed to land on a closed
   * application, and it is still not supposed to land on one that has gone missing.
   */
  readonly byOffice: boolean;
};

/**
 * The way an upload can end without writing a document, as a fact rather than an exception.
 *
 * Both refusals answer a question the service already asked once from an unlocked read; what they
 * mean is that the answer changed before the lock was held, so the service gives the same reply it
 * would have given then and deletes the file it had already written.
 */
export type ReplaceOutcome =
  | {
      readonly kind: 'replaced';
      readonly document: DocumentRow;
      readonly superseded: DocumentRow | null;
    }
  | { readonly kind: 'application_not_found' }
  /** The application left the editable statuses while this request was in flight. */
  | { readonly kind: 'not_editable' };

export interface DocumentsRepository {
  findById(documentId: string): Promise<DocumentRow | null>;
  findCurrent(applicationId: string, documentType: DocumentType): Promise<DocumentRow | null>;
  /** The rows a reviewer sees: the current photo and the current signature, if they exist. */
  listCurrent(applicationId: string): Promise<readonly DocumentRow[]>;
  /**
   * Supersede the current row (if any) and insert the replacement as the new current row, in one
   * transaction that has already said yes to two questions under locks: the student's roster row
   * and the application's status.
   *
   * The previous document row is locked third, so two simultaneous uploads of the same type
   * serialise instead of both believing they are version 2. What the ordering buys is the
   * editability answer: a status read before this transaction is a photograph of a row somebody
   * else may be moving, and a reviewer must never be handed a file that arrived after the
   * judgement it is meant to answer.
   */
  replaceCurrent(input: NewDocumentInput): Promise<ReplaceOutcome>;
}

/** The two facts `replaceCurrent` reads from the locked application row before it writes anything. */
type ApplicationGuardRow = {
  id: string;
  student_id: string;
  status: string;
};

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
        // Tier 1: the student. Taken for the mutex rather than for the row - `students` is the lock
        // every writer of this phase acquires first, including the draft creation that decides
        // whether this student already has an editable application and the Stage A that refuses to
        // open a request while one exists. Sharing that first lock is what keeps an upload from
        // cycling against either of them.
        await trx('students').where({ id: input.studentId }).forUpdate().select('id').first();

        // Tier 2: the application, and the status this transaction is about to act on. `student_id`
        // is read along with it because the insert below carries it: the column is written once, at
        // the application's own creation, and no route updates it, which is why the service's
        // ownership check in front of this transaction is an answer that cannot have changed.
        const application = await trx('id_applications')
          .where({ id: input.applicationId })
          // Read behind the lock with the same filter the service's pre-read used, so a request an
          // operator deleted while this upload was in flight lands on `application_not_found`
          // instead of writing a photograph under a row no list shows. The office branch below skips
          // the status test, not this one.
          .whereNull('deleted_at')
          .forUpdate()
          .first<ApplicationGuardRow>();

        if (!application) return { kind: 'application_not_found' } satisfies ReplaceOutcome;

        if (!input.byOffice && !isEditable(application.status as ApplicationStatus)) {
          // The window this upload thought it was inside has closed. Nothing has been written to
          // `student_documents`, so the file the service put first is the only thing that has to
          // come back off again, and the answer is the same sentence the pre-check would have given.
          // An office write skips this branch by design - the card desk prints from an application
          // that was approved, which is exactly the status this branch refuses - but not the lookup
          // above it, so a made-up application id still brings back no row at all.
          return { kind: 'not_editable' } satisfies ReplaceOutcome;
        }

        // Tier 3: the row being superseded.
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
            // The application's own student, read from the locked row rather than from the request:
            // the row this insert writes has to agree with the row it hangs off.
            student_id: application.student_id,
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
          kind: 'replaced',
          document: toDocument(inserted),
          superseded: previous ? toDocument(previous) : null,
        };
      });
    },
  };
}
