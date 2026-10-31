import type { DocumentType } from '@rh-sti/shared';

import type {
  DocumentRow,
  DocumentsRepository,
  NewDocumentInput,
} from '../../src/modules/documents/repository.js';

/**
 * In-memory stand-in for `student_documents`.
 *
 * The behaviour worth faking is versioning: supersede the current row, insert the
 * replacement at `version + 1`, and keep exactly one current row per
 * (application, type). That last rule is the partial unique index in the migration, so
 * {@link loseInsertRace} reproduces the concurrent-upload loss with the same PostgreSQL
 * 23505 error shape the real repository surfaces.
 */
export class FakeDocumentsRepository implements DocumentsRepository {
  readonly rows: DocumentRow[] = [];

  /** Test hook: pretend another upload committed between the lock and the insert. */
  loseInsertRace = false;

  private currentOf(applicationId: string, documentType: DocumentType): DocumentRow | undefined {
    return this.rows.find(
      (row) =>
        row.applicationId === applicationId && row.documentType === documentType && row.isCurrent,
    );
  }

  async findById(documentId: string): Promise<DocumentRow | null> {
    return this.rows.find((row) => row.id === documentId) ?? null;
  }

  async findCurrent(
    applicationId: string,
    documentType: DocumentType,
  ): Promise<DocumentRow | null> {
    return this.currentOf(applicationId, documentType) ?? null;
  }

  async listCurrent(applicationId: string): Promise<readonly DocumentRow[]> {
    return this.rows
      .filter((row) => row.applicationId === applicationId && row.isCurrent)
      .sort((a, b) => (a.documentType < b.documentType ? -1 : 1));
  }

  async replaceCurrent(input: NewDocumentInput): Promise<{
    readonly document: DocumentRow;
    readonly superseded: DocumentRow | null;
  }> {
    const previous = this.currentOf(input.applicationId, input.documentType);

    if (this.loseInsertRace) {
      throw uniqueViolation('student_documents_one_current_per_application');
    }

    const superseded = previous ?? null;
    if (superseded) {
      const index = this.rows.findIndex((row) => row.id === superseded.id);
      this.rows[index] = { ...this.rows[index]!, isCurrent: false, replacedAt: new Date() };
    }

    const document: DocumentRow = {
      id: input.documentId,
      studentId: input.studentId,
      applicationId: input.applicationId,
      documentType: input.documentType,
      storageKey: input.storageKey,
      mimeType: input.image.mimeType,
      sizeBytes: input.image.sizeBytes,
      sha256: input.image.sha256,
      widthPx: input.image.width,
      heightPx: input.image.height,
      reviewStatus: 'pending',
      version: (superseded?.version ?? 0) + 1,
      isCurrent: true,
      replacedAt: null,
      createdBy: input.uploadedBy,
      createdAt: new Date(),
    };

    this.rows.push(document);
    return { document, superseded };
  }
}

function uniqueViolation(constraint: string): Error {
  // `code` and `message` are exactly what `isUniqueViolation` reads from the real driver.
  return Object.assign(
    new Error(`duplicate key value violates unique constraint "${constraint}"`),
    {
      code: '23505',
      constraint,
    },
  );
}
