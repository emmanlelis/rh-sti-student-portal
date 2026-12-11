import { UPLOADABLE_DOCUMENT_TYPES } from '@rh-sti/shared';
import { z } from 'zod';

/**
 * The multipart upload accepts exactly one file under the field name
 * `DOCUMENT_UPLOAD_FIELD`, and the type it belongs to travels as a text field in the same
 * request. `type` is validated like any other input: an application cannot be given a
 * "photo" by someone who sends `type=signature`.
 */
export const uploadDocumentBodySchema = z.object({
  type: z.enum(UPLOADABLE_DOCUMENT_TYPES, {
    message: `Choose ${UPLOADABLE_DOCUMENT_TYPES.join(' or ')}.`,
  }),
});
export type UploadDocumentBody = z.infer<typeof uploadDocumentBodySchema>;

export const documentIdParamSchema = z.object({ documentId: z.string().uuid() });
export type DocumentIdParams = z.infer<typeof documentIdParamSchema>;

/**
 * The card desk's upload, which names the application in the body instead of the path.
 *
 * A student has one editable application at a time, so `/applications/:applicationId/documents`
 * can leave the choice to the URL. An administrator printing a card works from a file that has
 * already been approved, and a student can own several of those - so the screen says which one it
 * is showing, and the write is checked against the student named in the path. That pairing is the
 * point of the extra field: it is what makes "the wrong picture on the wrong card" a refused
 * request rather than a committed row.
 */
export const officeUploadBodySchema = uploadDocumentBodySchema.extend({
  applicationId: z.string().uuid('The application id is not valid.'),
});
export type OfficeUploadBody = z.infer<typeof officeUploadBodySchema>;
