import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiGet, apiPost } from '../../lib/api';
import type { WireApplicationDetail } from '../applications/types';
import { applicationKeys } from '../applications/use-application';
import type { DecisionRequest, WireQueue } from './types';

export type QueueFilter = {
  readonly page: number;
  /** Which door the request came through. Omitted means the reviewer asked for both. */
  readonly source?: string;
};

export function useReviewQueue(filter: QueueFilter) {
  const params = new URLSearchParams({ page: String(filter.page), perPage: '20' });
  if (filter.source) params.set('source', filter.source);

  return useQuery({
    queryKey: ['review-queue', filter.page, filter.source ?? 'any'],
    queryFn: () => apiGet<WireQueue>(`/api/v1/review/queue?${params.toString()}`),
    // A queue is a shared worklist. Two administrators looking at it should not each stare at
    // their own stale copy of the same row for half a minute.
    refetchInterval: 20_000,
  });
}

/**
 * Post one decision about one application.
 *
 * The response is the application exactly as the student will now see it, so the detail cache
 * is written with it rather than asked again, and the queue is re-read because the item has
 * just left it. A refusal - already decided, or decided by a colleague in the last second -
 * arrives as an error and is shown, not retried.
 */
export function useDecision(applicationId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (body: DecisionRequest) => {
      const result = await apiPost<{ application: WireApplicationDetail }>(
        `/api/v1/applications/${applicationId}/decision`,
        body,
      );
      return result.application;
    },
    onSuccess: (application) => {
      queryClient.setQueryData(applicationKeys.detail(application.id), { application });
      void queryClient.invalidateQueries({ queryKey: ['review-queue'] });
    },
  });
}
