import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiGet, apiPost } from '../../lib/api';
import { dashboardKeys } from '../dashboard/use-dashboard';
import { idRecordKeys } from '../id-records/use-id-records';
import type { WireDeletionResult, WireDeletedList, WirePurgeResult } from './types';
import { applicationKeys } from './use-application';

export const deletedRequestKeys = { list: ['deleted-requests'] as const };

/**
 * The three requests the office works from, refreshed after a request moves.
 *
 * Delete and restore change one column on one row, and the routes that re-read it are the review
 * queue, the print desk's view of that student's applications, the student's own list and the
 * dashboard's counts. Naming the prefixes rather than the exact pages is deliberate: the page that
 * was open when the button was pressed is not the only one now showing a request that is not there.
 *
 * `idRecordKeys.list` is on the list because the print desk offers the action too, and a card row
 * names the request it was cut from. The card itself is untouched by a soft delete, but the desk
 * that just deleted the request must re-read which requests it still holds rather than keep offering
 * one that moved.
 */
function refreshAroundMove(queryClient: ReturnType<typeof useQueryClient>, id: string): void {
  void queryClient.invalidateQueries({ queryKey: ['review-queue'] });
  void queryClient.invalidateQueries({ queryKey: ['my-applications'] });
  void queryClient.invalidateQueries({ queryKey: ['applications-of-student'] });
  void queryClient.invalidateQueries({ queryKey: idRecordKeys.list });
  void queryClient.invalidateQueries({ queryKey: dashboardKeys.statistics });
  void queryClient.invalidateQueries({ queryKey: applicationKeys.detail(id) });
  void queryClient.invalidateQueries({ queryKey: deletedRequestKeys.list });
}

/**
 * Recently Deleted, newest put-away first.
 *
 * No polling interval: this folder only changes when the person looking at it presses a button, and
 * a list that refreshes under a half-open confirmation panel is how a second click lands on a row
 * that has already moved.
 */
export function useDeletedRequests(page: number) {
  const params = new URLSearchParams({ page: String(page), perPage: '20' });

  return useQuery({
    queryKey: [...deletedRequestKeys.list, page],
    queryFn: () => apiGet<WireDeletedList>(`/api/v1/applications/deleted?${params.toString()}`),
  });
}

/** Put a live request away. */
export function useDeleteRequest() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (applicationId: string) =>
      apiDelete<WireDeletionResult>(`/api/v1/applications/${applicationId}`),
    onSuccess: (result) => refreshAroundMove(queryClient, result.applicationId),
  });
}

/** Take a request back out of the folder - the whole of what Restore does. */
export function useRestoreRequest() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (applicationId: string) =>
      apiPost<WireDeletionResult>(`/api/v1/applications/${applicationId}/restore`),
    onSuccess: (result) => refreshAroundMove(queryClient, result.applicationId),
  });
}

/**
 * Destroy the request, its documents' rows and its decisions.
 *
 * Refused 409 when a card or a replacement was filed from it, and the row stays in the folder for
 * however long the card is on file, so the caller shows the server's sentence rather than
 * pre-computing a second one.
 */
export function usePurgeRequest() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (applicationId: string) =>
      apiDelete<WirePurgeResult>(`/api/v1/applications/${applicationId}/purge`),
    onSuccess: (_result, applicationId) => refreshAroundMove(queryClient, applicationId),
  });
}
