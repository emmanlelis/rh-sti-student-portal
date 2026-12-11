import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiGet, apiPost } from '../../lib/api';
import { applicationKeys } from '../applications/use-application';
import type { WireApplicationList } from '../applications/types';
import type { WireStudentRecord } from '../accounts/types';
import { dashboardKeys } from '../dashboard/use-dashboard';
import { idRecordKeys } from '../id-records/use-id-records';
import type { WireIdRecord, WireIdRecordList, WireWaitingToPrintList } from '../id-records/types';

/**
 * The card the desk is holding a print of, read straight from the queue endpoint.
 *
 * `GET /id-records` already filters by student, so this is the queue's own read with one more
 * parameter rather than a second read of the same table. The newest card comes
 * first, which is what the desk wants: a student whose card was replaced is reprinting the one
 * that supersedes it, not the one that was superseded.
 *
 * A print here invalidates `idRecordKeys.list`, and that prefix covers this key, so the two
 * screens cannot disagree about which card is `printed` after a pass at the machine.
 */
export const printIdKeys = {
  studentCards: (studentId: string | undefined) =>
    [...idRecordKeys.list, 'student', studentId ?? 'none'] as const,
  studentApplications: (studentId: string | undefined) =>
    ['applications-of-student', studentId ?? 'none'] as const,
  // Under `idRecordKeys.list` on purpose: `useIssueCard` invalidates that prefix, so the work list
  // loses the row it just turned into a card without this hook naming the mutation. The trimmed
  // search is part of the key so a filtered page never overwrites the unfiltered set it came from.
  waitingToPrint: (page: number, search: string) =>
    [...idRecordKeys.list, 'waiting-to-print', page, search] as const,
};

export function useStudentCards(studentId: string | undefined) {
  const params = studentId
    ? `?${new URLSearchParams({ studentId, perPage: '20' }).toString()}`
    : '';

  return useQuery({
    queryKey: printIdKeys.studentCards(studentId),
    queryFn: () => apiGet<WireIdRecordList>(`/api/v1/id-records${params}`),
    enabled: studentId !== undefined,
    // A colleague who marked this card ready for release, or released it, closes the window this
    // screen prints from - so the refusal should arrive here on its own.
    refetchInterval: 20_000,
  });
}

/**
 * Everything the school holds about one student, including a student who never registered.
 *
 * The roster list already carries the name, the course and the account status; this is the read
 * that adds the rest of the academic record, and it is the one that proves the print desk is
 * showing official information rather than the snapshot on an application.
 */
export function useStudentRecord(studentId: string | undefined) {
  return useQuery({
    queryKey: ['student-record', studentId ?? 'none'],
    queryFn: () => apiGet<WireStudentRecord>(`/api/v1/students/${studentId}`),
    enabled: studentId !== undefined,
  });
}

/**
 * The student's own applications, which is what decides whether a card may be cut for them.
 *
 * `GET /applications?studentId=` is the administrator's scoped read of the same list a student
 * sees of themselves, and its rows carry the status, the type and the two current pictures - so
 * the desk needs no second endpoint to know that an application is approved, or to draw the card
 * before it is cut.
 */
export function useStudentApplications(studentId: string | undefined) {
  const params = studentId
    ? `?${new URLSearchParams({ studentId, perPage: '100' }).toString()}`
    : '';

  return useQuery({
    queryKey: printIdKeys.studentApplications(studentId),
    queryFn: () => apiGet<WireApplicationList>(`/api/v1/applications${params}`),
    enabled: studentId !== undefined,
  });
}

/**
 * The requests the office approved and has not yet cut a card from - the desk's work list.
 *
 * `GET /id-records/waiting-to-print` is the read that closes the hand-off: Review says yes, and this
 * is where Print ID learns which yeses are still sitting there with no plastic behind them. It is
 * polled like the queue because a colleague who cut the card at another desk empties a row here, and
 * the row is keyed under `idRecordKeys.list`, so the office's *own* cut (via `useIssueCard`) drops
 * it the moment the card exists rather than after the interval.
 *
 * `search` narrows that list on the server rather than on the page, because the list is a page: a
 * filter applied after the fetch would hide the request it was asked to find whenever that request
 * sits on another page. An empty box sends nothing, which is the whole list.
 */
export function useWaitingToPrint(page: number, search: string) {
  const trimmed = search.trim();
  const params = new URLSearchParams({ page: String(page), perPage: '20' });
  if (trimmed) params.set('search', trimmed);

  return useQuery({
    queryKey: printIdKeys.waitingToPrint(page, trimmed),
    queryFn: () => apiGet<WireWaitingToPrintList>(`/api/v1/id-records/waiting-to-print?${params}`),
    refetchInterval: 20_000,
  });
}

/**
 * Cut the card from the approved application - the office's own issuance call, unchanged.
 *
 * The route is idempotent by application (`id_records_application_unique` plus a get-or-settle
 * read), so a double click returns the card that exists rather than creating a second one, and the
 * account and eligibility rules are the server's to enforce. This hook adds nothing to that; it
 * only refreshes the three reads the print desk draws from.
 */
export function useIssueCard() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ applicationId }: { readonly applicationId: string }) =>
      apiPost<{ record: WireIdRecord }>('/api/v1/id-records', { applicationId }),
    onSuccess: (result, variables) => {
      // `idRecordKeys.list` is the prefix `useStudentCards` also sits under; both are named
      // because a desk that just cut a card should not wait for the other key's staleness.
      void queryClient.invalidateQueries({ queryKey: idRecordKeys.list });
      void queryClient.invalidateQueries({
        queryKey: printIdKeys.studentApplications(result.record.studentId),
      });
      void queryClient.invalidateQueries({
        queryKey: applicationKeys.detail(variables.applicationId),
      });
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.statistics });
    },
  });
}
