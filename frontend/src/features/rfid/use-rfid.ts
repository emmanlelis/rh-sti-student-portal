import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiGet, apiPost } from '../../lib/api';
import { idRecordKeys } from '../id-records/use-id-records';
import {
  buildRfidAssignmentQuery,
  buildRfidCardQuery,
  type RfidAssignmentFilter,
  type RfidCardFilter,
} from './rfid-actions';
import type {
  WireRfidAssignmentList,
  WireRfidAssignmentResult,
  WireRfidCardList,
  WireRfidCardPurgeResult,
  WireRfidCardResult,
  WireRetiredRfidCardList,
  WireRfidReplaceResult,
} from './types';

/**
 * The office's read of the RFID register, and the writes it is allowed to make.
 *
 * Every write invalidates both lists, because almost every one of them moves a row in each: an
 * assignment takes a card out of stock, an ending puts a card into a terminal status, and a
 * replacement touches three rows at once. The rules themselves - who is eligible, which UID may
 * go out, which endings are legal - are decided by the API under locks, so these hooks only keep
 * the client's copy of the answer honest.
 */

export const rfidKeys = {
  cards: ['rfid-cards'] as const,
  assignments: ['rfid-assignments'] as const,
  /**
   * The retired register is its own key, not `cards`: the shelf and the endings are ordered by
   * different clocks (registered first vs retired last) and only one of them names the administrator.
   */
  retired: ['rfid-cards-retired'] as const,
};

/**
 * The plastic that left service, newest retirement first, each row naming who took it out.
 *
 * Not `useRfidCardInventory({ stockStatus: 'retired' })`: that list is ordered for the desk handing
 * cards out, and it has no idea who retired anything. The read is the office asking about an act.
 */
export function useRetiredRfidCards(page: number) {
  const params = new URLSearchParams({ page: String(page), perPage: '20' });

  return useQuery({
    queryKey: [...rfidKeys.retired, page],
    queryFn: () => apiGet<WireRetiredRfidCardList>(`/api/v1/rfid-cards/retired?${params}`),
    refetchInterval: 20_000,
  });
}

export function useRfidCardInventory(filter: RfidCardFilter) {
  const uid = filter.uid?.trim() ?? '';
  const stockStatus = filter.stockStatus ?? '';

  return useQuery({
    queryKey: [...rfidKeys.cards, filter.page, uid, stockStatus],
    queryFn: () => apiGet<WireRfidCardList>(`/api/v1/rfid-cards?${buildRfidCardQuery(filter)}`),
    refetchInterval: 20_000,
  });
}

export function useRfidAssignments(filter: RfidAssignmentFilter) {
  const status = filter.status ?? '';
  const search = filter.search?.trim() ?? '';

  return useQuery({
    queryKey: [...rfidKeys.assignments, filter.page, status, search],
    queryFn: () =>
      apiGet<WireRfidAssignmentList>(
        `/api/v1/rfid-assignments?${buildRfidAssignmentQuery(filter)}`,
      ),
    refetchInterval: 20_000,
  });
}

function useRfidMutation<TVariables, TResult>(
  mutationFn: (variables: TVariables) => Promise<TResult>,
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: rfidKeys.cards });
      void queryClient.invalidateQueries({ queryKey: rfidKeys.assignments });
      // Retiring is a write on the shelf and an entry in the register of endings at the same moment,
      // and since 2026-11-24 both screens stand behind one rail section - a card that disappeared
      // from stock without appearing under Recently Deleted would look like a card that vanished.
      void queryClient.invalidateQueries({ queryKey: rfidKeys.retired });
      // The card queue reads the register: the release shelf labels a tagged holder, and the
      // register's own tagging list hides one. Since the tag stopped writing the card's status,
      // the register is the only place that knows, so it has to knock on the other door.
      void queryClient.invalidateQueries({ queryKey: idRecordKeys.list });
    },
  });
}

export function useRegisterRfidCard() {
  return useRfidMutation(
    ({ uid, visitorPass }: { readonly uid: string; readonly visitorPass: boolean }) =>
      apiPost<WireRfidCardResult>('/api/v1/rfid-cards', { uid, visitorPass }),
  );
}

export function useRetireRfidCard() {
  return useRfidMutation(({ cardId }: { readonly cardId: string }) =>
    apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/retire`),
  );
}

/**
 * Take one retired card out of the record entirely.
 *
 * The write is the shelf's own: a card that is still in stock, or merely lost or voided, is refused with
 * the sentence that says so, and a card a newer credential chains back through is refused until that
 * newer one is erased. Neither judgement is duplicated here - the route reads the locked row, and a
 * client-side guess would be a button that lies in both directions.
 *
 * It rides the same invalidation as every other register write, which is what removes the row from this
 * very list: an erasure that left the shelf showing the card it destroyed would read as one that failed.
 */
export function usePurgeRfidCard() {
  return useRfidMutation(({ cardId }: { readonly cardId: string }) =>
    apiDelete<WireRfidCardPurgeResult>(`/api/v1/rfid-cards/${cardId}/purge`),
  );
}

export function useVoidRfidCard() {
  return useRfidMutation(({ cardId }: { readonly cardId: string }) =>
    apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/void`),
  );
}

/**
 * The four writes that move plastic with a future out of service, and the two ways back onto the
 * shelf. Each names the row by its id and nothing else: the server reads the locked row to decide
 * whether the move is one this card has left, so the client cannot state a status even by accident.
 *
 * Three of the four also close a live credential, as a retirement (owner's ruling of 2026-11-24).
 * Neither way back restores one: a card that comes off the shelf's wrong side goes to the drawer, not
 * to the pocket it came from.
 */
export function useDisableRfidCard() {
  return useRfidMutation(({ cardId }: { readonly cardId: string }) =>
    apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/disable`),
  );
}

export function useMarkRfidCardLost() {
  return useRfidMutation(({ cardId }: { readonly cardId: string }) =>
    apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/lost`),
  );
}

export function useReinstateRfidCard() {
  return useRfidMutation(({ cardId }: { readonly cardId: string }) =>
    apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/reinstate`),
  );
}

/** The route keeps its old name: recovering a card is the same write the register has always had. */
export function useMarkRfidCardFound() {
  return useRfidMutation(({ cardId }: { readonly cardId: string }) =>
    apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/mark-found`),
  );
}

/**
 * The shelf hands a card over by its own id, to a holder named by the number printed on their roster
 * card (owner's ruling of 2026-11-23).
 *
 * Not by UID: the row is already in front of the officer, and its id names one card without a typing
 * step. The scanner path still exists on the route - `uid` is the other name the write accepts - and
 * since 2026-11-24 the number is readable on the row too, but the shelf's path stays the id. And not
 * by a student id picked out of a list: the number travels in the shared format, so a typo is the
 * same 422 the sign-up form gives rather than a 404 for a student who does exist.
 */
export function useAssignRfid() {
  return useRfidMutation(
    ({ studentNumber, cardId }: { readonly studentNumber: string; readonly cardId: string }) =>
      apiPost<WireRfidAssignmentResult>('/api/v1/rfid-assignments', { studentNumber, cardId }),
  );
}

export function useReplaceRfidAssignment() {
  return useRfidMutation(
    ({
      assignmentId,
      studentId,
      uid,
    }: {
      readonly assignmentId: string;
      readonly studentId: string;
      readonly uid: string;
    }) =>
      apiPost<WireRfidReplaceResult>(`/api/v1/rfid-assignments/${assignmentId}/replace`, {
        studentId,
        uid,
      }),
  );
}

export function useRetireRfidAssignment() {
  return useRfidMutation(({ assignmentId }: { readonly assignmentId: string }) =>
    apiPost<WireRfidAssignmentResult>(`/api/v1/rfid-assignments/${assignmentId}/retire`),
  );
}

export function useReportRfidLost() {
  return useRfidMutation(({ assignmentId }: { readonly assignmentId: string }) =>
    apiPost<WireRfidAssignmentResult>(`/api/v1/rfid-assignments/${assignmentId}/report-lost`),
  );
}
