import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiGet, apiPatch, apiPost } from '../../lib/api';
import { buildAccountQuery, type AccountDecisionStatus, type AccountFilter } from './account-list';
import type {
  WireAccountList,
  WireAccountRecord,
  WireAccountPurgeResult,
  WireDeletedAccountList,
  WirePasswordResetResult,
  WireStudentRecord,
} from './types';

/**
 * The administrator's read of the roster, and the writes it is allowed to make.
 *
 * All of them are deliberately thin: who may be listed, what a search reaches, what a decision
 * costs and what may be destroyed are decided by the API, so this file's job is to keep the
 * client's copy of the answer honest rather than to re-describe the rules.
 */

export const accountKeys = {
  list: ['accounts'] as const,
  /**
   * The deletion ledger sits outside `list` on purpose: it is a different table, read by a different
   * route, and a roster search that re-runs must not be paid for by a screen that only lists endings.
   */
  deleted: ['account-deletions'] as const,
};

export function useAccountList(filter: AccountFilter) {
  const search = filter.search?.trim() ?? '';
  const status = filter.accountStatus ?? '';
  const card = filter.card ?? '';

  return useQuery({
    // The filter is part of the key, so paged results never overwrite the set they belong to -
    // including the card toggle, whose rows differ from the same section's unfiltered list.
    queryKey: [...accountKeys.list, filter.page, search, status, card],
    queryFn: () => apiGet<WireAccountList>(`/api/v1/students?${buildAccountQuery(filter)}`),
    // A verification made by a colleague should not stay invisible on this screen for minutes.
    refetchInterval: 20_000,
  });
}

/**
 * What one sign-up actually said, for the row the office has opened.
 *
 * `GET /students/:studentId` is the read the print desk already uses for the same question, and the
 * roster list deliberately does not carry those columns, so the detail is asked for when a row is
 * opened rather than for every row on the page. The key sits under `accountKeys.list`, which means the
 * invalidation a decision or a deletion already fires drops this copy too - a record read before a
 * delete cannot outlive it in the cache.
 */
export function useAccountRecord(studentId: string | null) {
  return useQuery({
    queryKey: [...accountKeys.list, 'record', studentId ?? 'none'],
    queryFn: () => apiGet<WireStudentRecord>(`/api/v1/students/${studentId}`),
    enabled: studentId !== null,
  });
}

/**
 * Record one account decision: verify, reject, or disable.
 *
 * The response is the record as the backend now holds it, including who verified it and when,
 * but the list is re-read rather than patched from that response: `total`, the page boundaries
 * and the queue filter all change when a row leaves `pending`, and only the query knows them.
 * A disable also flips `is_active`, which the list shows but this mutation never sends - the
 * lock comes from the status, and the backend is the one that derives it.
 */
export function useAccountDecision() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      studentId,
      status,
    }: {
      readonly studentId: string;
      readonly status: AccountDecisionStatus;
    }) =>
      apiPatch<WireAccountRecord>(`/api/v1/students/${studentId}/account`, {
        status,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: accountKeys.list });
    },
  });
}

/**
 * Hand a student a new secret, and find out how many sign-ins that ended.
 *
 * The password travels in the request body and nowhere else - not in the path, not in a query
 * string, and not in anything the cache keeps. So the mutation's data is the only thing the screen
 * holds afterwards, and it is a count: nothing here can print the secret back, and nothing here
 * needs to.
 *
 * Unlike a decision, a reset leaves no visible mark on the roster row - the badge, the lock and the
 * email are all unchanged - so the list is not invalidated. The one refresh this call needs is the
 * notice it returns.
 */
export function usePasswordReset() {
  return useMutation({
    mutationFn: ({
      studentId,
      password,
    }: {
      readonly studentId: string;
      readonly password: string;
    }) =>
      apiPost<WirePasswordResetResult>(`/api/v1/students/${studentId}/reset-password`, {
        password,
      }),
  });
}

/**
 * The accounts the office withdrew, newest deletion first.
 *
 * Read from the ledger rather than from the roster: the roster hides a withdrawn student, which is the
 * fact that puts a row here. Since 2026-11-30 the shelf is also the only place a withdrawal can be
 * undone, so the list is read as a queue with an action on it rather than a record nobody returns to;
 * it is still polled at the slower rate because the office comes to it to look, not to work.
 */
export function useDeletedAccounts(page: number) {
  const params = new URLSearchParams({ page: String(page), perPage: '20' });

  return useQuery({
    queryKey: [...accountKeys.deleted, page],
    queryFn: () => apiGet<WireDeletedAccountList>(`/api/v1/account-deletions?${params.toString()}`),
    refetchInterval: 20_000,
  });
}

/**
 * Withdraw an account, or learn it was already withdrawn.
 *
 * There is no response to read. The route answers 204 with nothing because what changed is the row's
 * visibility, so the screen's only confirmation that the order landed is the list it re-reads: the row
 * is gone from the roster and one entry longer on the shelf.
 *
 * Since 2026-11-30 this hides rather than destroys: the file stays, the login closes, and the student's
 * number and email stay reserved. The failure worth naming is 409 on an account already on the shelf -
 * the same row deleted from two screens - which the server decides under a lock on the roster row.
 */
export function useAccountDeletion() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ studentId }: { readonly studentId: string }) =>
      apiDelete(`/api/v1/students/${studentId}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: accountKeys.list });
      // The row the office just deleted is the row the ledger screen lists, and the two screens sit
      // behind one rail section: a deletion that did not appear in the ledger list would read as a
      // delete that quietly did not happen.
      void queryClient.invalidateQueries({ queryKey: accountKeys.deleted });
    },
  });
}

/**
 * Put a withdrawn account back on the roster.
 *
 * The route answers `{ restored: true }` and nothing else, because the account the office wants to see
 * is the roster row - which the next read of the list hands back, with its status and its lock derived
 * by the server rather than guessed here. No new sign-in is issued: closing the sessions was the point
 * of the withdrawal, and a student whose login came back with a working session would be a second
 * answer to the question the delete asked.
 *
 * Both invalidations fire for the restore's own sake. The roster gains the row back and the shelf loses
 * it, and the shelf is where the button was pressed - a list that kept the row after a green notice
 * would read as a restore that did not take.
 */
export function useAccountRestore() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ studentId }: { readonly studentId: string }) =>
      apiPost<{ restored: true }>(`/api/v1/students/${studentId}/restore`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: accountKeys.list });
      void queryClient.invalidateQueries({ queryKey: accountKeys.deleted });
    },
  });
}

/**
 * Erase an account and everything it owns, and take the counts as the receipt.
 *
 * Where a withdrawal answers 204 and proves itself by the row missing from a list, an erasure answers
 * with numbers precisely because there is no list left to check: applications, cards, credentials,
 * visits and gate taps all disappear together, and the only account that can still be read afterwards
 * is the ledger row the erasure deliberately keeps. So the response is what the office is shown.
 *
 * Since 2026-11-30 the only way to reach it is the Recently Deleted Accounts shelf, on a row that is
 * still withdrawn: erasing an account the office restored would be an erasure nobody can see the
 * consequence of beforehand. Two failures come back as 409 and both name the plastic that has to go
 * first - a replacement card worn by somebody else, or an assignment chained to a newer assignment.
 * Neither is fixed here: the server decides under one lock, and a client-side prediction would be a
 * button that lies.
 */
export function useAccountPurge() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ studentId }: { readonly studentId: string }) =>
      apiDelete<WireAccountPurgeResult>(`/api/v1/students/${studentId}/purge`),
    onSuccess: () => {
      // The roster row and the cached detail both describe rows that no longer exist, and the
      // ledger gained an entry, so every read this screen can be sitting on is stale.
      void queryClient.invalidateQueries({ queryKey: accountKeys.list });
      void queryClient.invalidateQueries({ queryKey: accountKeys.deleted });
    },
  });
}
