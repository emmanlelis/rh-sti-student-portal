import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { EMPTY_CARD_BACK_DEFAULTS } from '@rh-sti/shared';
import { apiGet, apiPost } from '../../lib/api';
import type { WireOpenReplacementRequest, WireOpenReplacementResult, WireStudentMe } from './types';

/**
 * The student's own cards, and the one write a replacement form makes against them.
 *
 * `GET /me` takes no id in its path or its query, so there is nothing here that could name another
 * student - the token decides whose cards come back. The write is the office's own precondition
 * stated once: a refusal arrives as an ordinary `ApiRequestError` and the screen shows the server's
 * sentence instead of guessing at it, which is why this hook is thin.
 */

export const myCardKeys = {
  me: ['my-card'] as const,
};

/** The prefix both application reads share: the form's single row and the requests list. */
const MY_APPLICATIONS_KEY_PREFIX = ['my-applications'];

export function useMyCard() {
  const query = useQuery({
    queryKey: myCardKeys.me,
    queryFn: () => apiGet<WireStudentMe>('/api/v1/me'),
    // A card is released while the student is looking at the page that asks for it.
    refetchInterval: 20_000,
  });

  return {
    isLoading: query.isLoading,
    error: query.error,
    idRecords: query.data?.idRecords ?? [],
    // The roster row the read is scoped to. A card of a student who has since been re-named prints
    // the application's snapshot; this is the fallback for a card whose application cannot be read.
    student: query.data?.student ?? null,
    // The school's ink, which a card with none of its own prints. Empty rather than missing before the
    // read lands, because an unsigned face is a worse guess than a face that has not arrived yet.
    standingBack: query.data?.cardBackDefaults ?? EMPTY_CARD_BACK_DEFAULTS,
  };
}

/**
 * File the request.
 *
 * A second press is not a second request: the route answers with the one that already exists, so
 * this mutation needs no idempotency key of its own. The applications are re-read on success because
 * filing one opens a draft replacement application, and that draft is what the other form of this
 * page shows a moment later.
 */
export function useOpenReplacement() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (body: WireOpenReplacementRequest) =>
      apiPost<WireOpenReplacementResult>('/api/v1/replacement-requests', body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: myCardKeys.me });
      void queryClient.invalidateQueries({ queryKey: MY_APPLICATIONS_KEY_PREFIX });
    },
  });
}
