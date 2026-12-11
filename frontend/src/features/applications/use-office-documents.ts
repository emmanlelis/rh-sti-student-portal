import { useMutation, useQueryClient } from '@tanstack/react-query';

import { DOCUMENT_UPLOAD_FIELD, type UploadableDocumentType } from '@rh-sti/shared';

import { apiPostForm } from '../../lib/api';
import { applicationKeys } from './use-application';
import type { WireDocumentMetadata } from './types';

/**
 * The card desk's version of the same upload a student makes about themselves.
 *
 * One request, one multipart shape, one set of byte rules - `POST /students/:studentId/documents`
 * validates the image exactly as `POST /applications/:applicationId/documents` does and writes it
 * to the same private storage with the same versioned row. What differs is who asks and when: the
 * student acts inside their own editable window, and the office acts on a card it is about to
 * print, after that window has closed. The route is administrator-only, the service re-checks that
 * the named student owns the named application, and the bytes are still the server's judgement
 * rather than the browser's.
 *
 * Nothing about the student's roster row is written here. The card's picture and the record's
 * picture are the same file - one `student_documents` row, marked current - and the profile fields
 * the registrar keeps stay exactly as they were.
 */

type DocumentResponse = { readonly document: WireDocumentMetadata };

export type OfficeUploadVariables = {
  readonly kind: UploadableDocumentType;
  readonly file: File;
  /** Fractions from 0 to 1, as the bytes leave the browser. */
  readonly onProgress?: (fraction: number) => void;
};

export function useUploadOfficeDocument(
  studentId: string | undefined,
  applicationId: string | undefined,
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ kind, file, onProgress }: OfficeUploadVariables) => {
      if (!studentId || !applicationId) {
        throw new Error('There is no selected student to upload for.');
      }

      const form = new FormData();
      form.set(DOCUMENT_UPLOAD_FIELD, file, file.name);
      form.set('type', kind);
      form.set('applicationId', applicationId);

      const result = await apiPostForm<DocumentResponse>(
        `/api/v1/students/${studentId}/documents`,
        form,
        onProgress,
      );
      return result.document;
    },
    onSuccess: (document) => {
      // The response is the new version's metadata, but the detail read is what carries the pair
      // (photo and signature) and the readiness the screen gates on, so the screen re-reads rather
      // than pasting one document into a cached application. The superseded row keeps its own
      // content path, so the image cache is not stale - it is simply no longer asked about.
      void queryClient.invalidateQueries({
        queryKey: applicationKeys.detail(document.applicationId),
      });
    },
  });
}
