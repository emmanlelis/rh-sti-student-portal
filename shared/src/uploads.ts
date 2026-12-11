import type { DocumentType } from './statuses.js';

/**
 * Upload contract for student photographs and signatures (requirements section 5).
 *
 * These numbers are the contract three layers have to agree on: the multer limit that
 * stops a request before it is buffered, the validation that inspects the bytes, and the
 * `size_bytes` CHECK constraint in the database. They live here so a migration can
 * restate them and `test/application-schema-contract.test.ts` can fail the build when
 * the two copies disagree, exactly as it does for the status vocabularies.
 */

/** 5 MiB: generous for a phone-camera ID photo, small enough to buffer safely. */
export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

/**
 * Decompression-bomb guard. A 5 MiB PNG can declare enormous dimensions and expand to
 * gigabytes in any viewer that decodes it, so the ceiling is on pixels, not bytes.
 */
export const MAX_IMAGE_PIXELS = 20_000_000;

/** JPG and PNG only (requirement 5.1). Anything else - including SVG, which is text - is rejected. */
export const ALLOWED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png'] as const;
export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

/** A sworn statement is a page, so the page itself is accepted beside the scan of it. */
export const AFFIDAVIT_MIME_TYPES = ['application/pdf', ...ALLOWED_IMAGE_MIME_TYPES] as const;
export type AffidavitMimeType = (typeof AFFIDAVIT_MIME_TYPES)[number];

/**
 * Everything `student_documents.mime_type` may hold, in the order its CHECK lists it.
 *
 * The images come first because they are what the Phase 2 table was built for; the PDF is the one
 * widening, and the contract test reads this array against the live CHECK so the two cannot drift.
 */
export const DOCUMENT_MIME_TYPES = [...ALLOWED_IMAGE_MIME_TYPES, 'application/pdf'] as const;
export type DocumentMimeType = (typeof DOCUMENT_MIME_TYPES)[number];

/**
 * Types a student may upload from the application form. `other` is deliberately absent:
 * supporting documents have their own rules (which page, who approves them) that arrive
 * with the record-management phase, and an open-ended upload type is the usual way a
 * private storage directory turns into a file host. An affidavit is not open-ended - one
 * named paper, for one named reason - so it is here.
 */
export const UPLOADABLE_DOCUMENT_TYPES = [
  'photo',
  'signature',
  'affidavit',
] as const satisfies readonly DocumentType[];
export type UploadableDocumentType = (typeof UPLOADABLE_DOCUMENT_TYPES)[number];

/** The multipart field name the form must use. One name, so a typo fails loudly. */
export const DOCUMENT_UPLOAD_FIELD = 'file';

export function isUploadableDocumentType(value: string): value is UploadableDocumentType {
  return (UPLOADABLE_DOCUMENT_TYPES as readonly string[]).includes(value);
}

/** Message text for the size limit, so the API, the DB comment and the form say the same thing. */
export const MAX_DOCUMENT_BYTES_DESCRIPTION = `${Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024))} MB`;
