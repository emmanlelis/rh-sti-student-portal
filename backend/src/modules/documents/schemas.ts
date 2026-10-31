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
