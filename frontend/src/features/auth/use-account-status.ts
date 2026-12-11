import { useQuery } from '@tanstack/react-query';

import type { StudentAccountStatus } from '@rh-sti/shared';

import { apiGet } from '../../lib/api';
import type { PublicStudent } from './session';

/**
 * The account verdict, kept as fresh as the office that changes it.
 *
 * The session's `student.accountStatus` is a snapshot taken at sign-in, and the verification is
 * made later at another desk, so a page opened while the account was pending would refuse Submit
 * for as long as it stayed open. This asks `/auth/me` - the same endpoint the silent sign-in
 * bootstrap already reads - on the beat the review queue and the roster use, and stops asking once
 * the answer is the one the student can act on.
 *
 * It is a query of its own rather than a rewrite of the session because the session owns the token
 * and the caches; this owns one status on one screen.
 */

type CurrentUserResponse = { readonly student: PublicStudent | null };

/** The same interval the administrator's two worklists run on. */
const POLL_INTERVAL_MS = 20_000;

/**
 * Whether this answer still has to be asked for.
 *
 * `verified` opens the submit gate, and no route moves an account back to pending or off a
 * decision without the student's own next request failing loudly, so a verified account has
 * nothing left to poll. `pending`, `rejected` and `disabled` are each a state a colleague's next
 * decision can change, so they stay on the clock.
 */
export function accountStatusPollIntervalMs(
  status: StudentAccountStatus | null | undefined,
): number | false {
  return status === 'verified' ? false : POLL_INTERVAL_MS;
}

export function useAccountStatus(enabled: boolean) {
  return useQuery({
    queryKey: ['account-status'],
    queryFn: async () => (await apiGet<CurrentUserResponse>('/api/v1/auth/me')).student,
    enabled,
    refetchInterval: (query) => accountStatusPollIntervalMs(query.state.data?.accountStatus),
  });
}
