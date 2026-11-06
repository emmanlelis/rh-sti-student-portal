import { useMutation, useQueryClient } from '@tanstack/react-query';

import { DOCUMENT_UPLOAD_FIELD, type UploadableDocumentType } from '@rh-sti/shared';

import { apiPatch, apiPost, apiPostForm } from '../../lib/api';
import { applicationKeys } from './use-application';
import type { InformationValues } from './application-form-model';
import type { WireApplication, WireDocumentMetadata } from './types';

/**
 * The four requests a student's form can make, and what each one does to the caches.
 *
 * None of them is a new endpoint. `POST /applications` is the idempotent get-or-continue that
 * keeps a reloaded form on the same draft, `PATCH` carries only edited fields, the document
 * route is the multipart upload Phase 2 built, and `submit` is the transaction that writes the
 * status and its history row together.
 *
 * What is decided here is the cache discipline, and it is the same for all four: the response
 * is the application exactly as the server now holds it, so it is worth showing immediately -
 * but it arrives without a timeline, because these endpoints are not the detail endpoint. The
 * detail query is therefore invalidated rather than overwritten, which is what makes a new
 * status-history entry appear instead of a page that looks one step behind.
 */

type ApplicationResponse = { readonly application: WireApplication };
type DocumentResponse = { readonly document: WireDocumentMetadata };

function refreshApplication(
  queryClient: ReturnType<typeof useQueryClient>,
  applicationId: string,
  options: { readonly queueChanged: boolean },
): void {
  void queryClient.invalidateQueries({ queryKey: applicationKeys.detail(applicationId) });
  void queryClient.invalidateQueries({ queryKey: ['my-applications'] });

  // A submission leaves the student's page and enters somebody else's worklist. An
  // information edit changes the course the queue row prints, but does not move the row.
  if (options.queueChanged) {
    void queryClient.invalidateQueries({ queryKey: ['review-queue'] });
  }
}

/**
 * Open a draft, or continue the one that is already open.
 *
 * Nothing is sent: the fields belong to the form, and a draft created here is empty on
 * purpose. This runs only when the student presses a button, so looking at the page never
 * leaves a record behind.
 */
export function useStartDraft() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      // The empty object is the body, not a placeholder: `POST /applications` validates a JSON
      // object whose every key is optional, so a request that carries no body at all is refused
      // as a malformed one rather than read as "no information yet".
      const result = await apiPost<ApplicationResponse>('/api/v1/applications', {});
      return result.application;
    },
    onSuccess: (application) => {
      refreshApplication(queryClient, application.id, { queueChanged: false });
    },
  });
}

export type InformationPatch = Partial<InformationValues>;

/** Save what changed. The model above guarantees a patch is never empty. */
export function useSaveInformation(applicationId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (patch: InformationPatch) => {
      if (!applicationId) throw new Error('There is no open application to save.');
      const result = await apiPatch<ApplicationResponse>(
        `/api/v1/applications/${applicationId}`,
        patch,
      );
      return result.application;
    },
    onSuccess: () => {
      refreshApplication(queryClient, applicationId ?? '', { queueChanged: true });
    },
  });
}

export type UploadVariables = {
  readonly kind: UploadableDocumentType;
  readonly file: File;
  /** Fractions from 0 to 1, as the bytes leave the browser. */
  readonly onProgress?: (fraction: number) => void;
};

/**
 * Send one photograph or signature.
 *
 * The `FormData` field names are the contract: `DOCUMENT_UPLOAD_FIELD` from the shared
 * package, and `type` from the upload schema. A superseded version is a new row with a new
 * id, so the preview query that displays it gets a new key and never shows a stale image.
 */
export function useUploadDocument(applicationId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ kind, file, onProgress }: UploadVariables) => {
      if (!applicationId) throw new Error('There is no open application to upload to.');

      const form = new FormData();
      // The third argument is the name the browser reports; it is never stored, and the server
      // decides what the file is from its bytes rather than from it.
      form.set(DOCUMENT_UPLOAD_FIELD, file, file.name);
      form.set('type', kind);

      const result = await apiPostForm<DocumentResponse>(
        `/api/v1/applications/${applicationId}/documents`,
        form,
        onProgress,
      );
      return result.document;
    },
    onSuccess: (document) => {
      refreshApplication(queryClient, document.applicationId, { queueChanged: false });
    },
  });
}

/**
 * Submit, once.
 *
 * The response carries the new status, and invalidating the detail query is what brings the
 * history entry with it. A second press while this is in flight is answered by
 * `useMutation.isPending` in the page, and a second request that arrives anyway - from a
 * double tab, or a stale screen - is refused by the guarded update, not by this hook.
 */
export function useSubmitApplication(applicationId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      if (!applicationId) throw new Error('There is no open application to submit.');
      const result = await apiPost<ApplicationResponse>(
        `/api/v1/applications/${applicationId}/submit`,
      );
      return result.application;
    },
    onSuccess: () => {
      refreshApplication(queryClient, applicationId ?? '', { queueChanged: true });
    },
  });
}
