import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type { VisitorIdType } from '@rh-sti/shared';

import { apiGet, apiPost } from '../../lib/api';
import { buildVisitorQuery, type VisitorFilter } from './book-model';
import type { WireVisitorDetailResult, WireVisitorList, WireVisitorPassResult } from './types';

/**
 * The desk's read of the visitor book, and the five writes it is allowed to make.
 *
 * Every write invalidates the list, and nothing else: booking names a piece of plastic in the book
 * without moving it in the register, and ending a visit changes the same two columns. So the RFID screen
 * needs no knock from here - the card it lists is exactly as tagged as it was - and the gate needs none
 * either, because it reads the book on every tap rather than caching it.
 *
 * No hook here decides whether a pass may still be ended, or whose document is still in the drawer.
 * `canClose` and `canRecordIdReturn` are the rows' own opinions, and each route re-reads the pass under a
 * lock: two desks that both press Return get one ending and one restatement of it, which is the server's
 * answer and not something a screen can pre-empt without being wrong.
 */

export const visitorKeys = {
  list: ['visitors'] as const,
};

/** Where one visit's whole document number is allowed to sit: under the list, beside its id. */
export const visitorRecordKey = (visitorId: string | null) =>
  [...visitorKeys.list, 'record', visitorId ?? 'none'] as const;

/** Twenty seconds, the same interval every other list in the office re-reads on. */
export const VISITOR_POLL_INTERVAL_MS = 20_000;

export function useVisitorBook(filter: VisitorFilter) {
  const status = filter.status ?? '';
  const windowFilter = filter.window ?? '';
  const search = filter.search?.trim() ?? '';
  const idNumber = filter.idNumber?.trim() ?? '';

  return useQuery({
    // The document number is part of the key for the same reason the search is: a query that found one
    // visit by its passport must not be painted over the page that was listing every visit. The window
    // joins them because it changes the rows and not the page - a book filtered to `lapsed` under a key
    // that says otherwise is served the cached page it replaced until the next poll re-reads it.
    queryKey: [...visitorKeys.list, filter.page, status, windowFilter, search, idNumber],
    queryFn: () => apiGet<WireVisitorList>(`/api/v1/visitors?${buildVisitorQuery(filter)}`),
    refetchInterval: VISITOR_POLL_INTERVAL_MS,
  });
}

/**
 * One visit, read whole - which is to say, with the number on the document.
 *
 * The list rows carry the mask, because the book is a screen a lobby stands in front of. This is the one
 * request that answers with the number itself, and it is made when an administrator opens one row, not
 * for every row on the page. Its key sits under `visitorKeys.list`, so the invalidation the endings and
 * the recovery already fire drops this copy too - a number read before a write cannot outlive it in the
 * cache.
 */
export function useVisitorDetail(visitorId: string | null) {
  return useQuery({
    queryKey: visitorRecordKey(visitorId),
    queryFn: () => apiGet<WireVisitorDetailResult>(`/api/v1/visitors/${visitorId}`),
    enabled: visitorId !== null,
  });
}

function useVisitorMutation<TVariables, TResult>(
  mutationFn: (variables: TVariables) => Promise<TResult>,
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: TVariables) => {
      const result = await mutationFn(variables);
      void queryClient.invalidateQueries({ queryKey: visitorKeys.list });
      return result;
    },
  });
}

/**
 * What the booking route takes: three names, the document the desk took across the counter, the plastic's
 * UID, and the window as two instants.
 *
 * The pair travels together or not at all - the schema asks for both and the table's guard refuses a
 * row that holds one - and the number is sent as copied, punctuation and all, because the drawer's own
 * search folds it the same way.
 */
export type IssuePassRequest = {
  readonly fullName: string;
  readonly host: string;
  readonly purpose: string;
  readonly presentedIdType: VisitorIdType;
  readonly presentedIdNumber: string;
  readonly uid: string;
  readonly validFrom: string;
  readonly validUntil: string;
};

/**
 * A visit written into the book.
 *
 * The card travels as its UID because that is what the desk holds in one hand: the scanner answers the
 * question "which piece of plastic", and the book refuses - 409 - if that plastic is a student's card or is
 * already lent out. Issuing is never a replay, so a second press of the button is a second visit the office
 * has to explain rather than the same one restated.
 */
export function useIssueVisitorPass() {
  return useVisitorMutation((body: IssuePassRequest) =>
    apiPost<WireVisitorPassResult>('/api/v1/visitors', body),
  );
}

/** The plastic came back to the drawer: the visit is over and the card is ready for the next visitor. */
export function useReturnVisitorPass() {
  return useVisitorMutation(({ visitorId }: { readonly visitorId: string }) =>
    apiPost<WireVisitorPassResult>(`/api/v1/visitors/${visitorId}/return`),
  );
}

/** The plastic walked out: the pass is ended and the register has a card to account for afterwards. */
export function useRevokeVisitorPass() {
  return useVisitorMutation(({ visitorId }: { readonly visitorId: string }) =>
    apiPost<WireVisitorPassResult>(`/api/v1/visitors/${visitorId}/revoke`),
  );
}

/**
 * The document came back on its own: the visit stays ended, and only the drawer's record of the hand-back
 * changes.
 *
 * This is the one write the book allows against a visit that has already closed, and it exists because a
 * revoked visit ends with the school still holding somebody's passport - the visitor left without their
 * ID, so the release cannot ride on the ending. The row decides whether the write is legal
 * (`canRecordIdReturn`), the route re-reads the pass under a lock, and a replay of a hand-back already
 * stamped answers as a restatement of the first one.
 */
export function useRecordIdReturn() {
  return useVisitorMutation(({ visitorId }: { readonly visitorId: string }) =>
    apiPost<WireVisitorPassResult>(`/api/v1/visitors/${visitorId}/id-returned`),
  );
}
